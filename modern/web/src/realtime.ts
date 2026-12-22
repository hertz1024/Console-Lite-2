import { ApiError, getCachedCapabilities, loadCapabilities, meetingPath, request, type ServerCapabilities, type Snapshot } from './api'

export interface RealtimeHandle {
  close(): void
}

export interface RealtimeOptions {
  meetingId: string
  mode: 'ws' | 'sse'
  onSnapshot: (snapshot: Snapshot) => void
  onRevoked: () => void
  onConnectedChange: (online: boolean) => void
  onCapabilitiesUpdated?: (caps: ServerCapabilities) => void
  onUpgrade?: (mode: 'ws') => void
}

const SSE_PROBE_DELAYS_MS = [1_200, 3_000, 6_000, 8_000]
const WS_HEARTBEAT_INTERVAL_MS = 45_000
const WS_HEARTBEAT_TIMEOUT_MS = 10_000
const WS_RECONNECT_BASE_MS = 1_000
const WS_RECONNECT_MAX_MS = 8_000

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

/**
 * 按服务端宣告的传输模式建立实时订阅连接（Cloudflare 端走休眠 WebSocket，Node/PG 端走 SSE）。
 * 若首连短暂降级为 SSE 并在探活响应头观测到服务端支持 WebSocket，自动无感热切换为 WebSocket。
 */
export function openRealtimeStream(options: RealtimeOptions): RealtimeHandle {
  let closed = false
  let activeHandle: RealtimeHandle | null = null

  const startTransport = (mode: 'ws' | 'sse') => {
    if (closed) return
    activeHandle?.close()
    activeHandle = mode === 'ws'
      ? createWebSocketTransport(options, () => closed, () => { closed = true })
      : createSseTransport(options, () => closed, () => { closed = true }, (nextMode) => {
        if (closed) return
        // 同步通知调用方热升级，避免竞态下晚于 capabilitiesInFlight 的回调导致冗余重连。
        options.onUpgrade?.(nextMode)
        if (closed) return
        void loadCapabilities().then((caps) => options.onCapabilitiesUpdated?.(caps))
        startTransport(nextMode)
      })
  }

  startTransport(options.mode)
  return {
    close() {
      if (closed) return
      closed = true
      activeHandle?.close()
      activeHandle = null
    },
  }
}

function createSseTransport(
  options: RealtimeOptions,
  isOuterClosed: () => boolean,
  markOuterClosed: () => void,
  onUpgradeMode: (mode: 'ws') => void,
): RealtimeHandle {
  let closed = false
  let connected = false
  let probing = false
  let probeAttempt = 0
  let reachabilityTimer: number | undefined
  let source: EventSource | null = null

  const clearProbe = () => {
    if (reachabilityTimer !== undefined) {
      window.clearTimeout(reachabilityTimer)
      reachabilityTimer = undefined
    }
  }

  const nextProbeDelay = () => {
    const base = SSE_PROBE_DELAYS_MS[Math.min(probeAttempt, SSE_PROBE_DELAYS_MS.length - 1)]!
    return Math.round(base * (0.75 + Math.random() * 0.5))
  }

  const scheduleProbe = (activeSource: EventSource) => {
    if (
      closed
      || isOuterClosed()
      || activeSource !== source
      || connected
      || probing
      || isBrowserOffline()
      || isDocumentHidden()
    ) return
    clearProbe()
    reachabilityTimer = window.setTimeout(() => {
      reachabilityTimer = undefined
      void probeAccess(activeSource)
    }, nextProbeDelay())
  }

  const probeAccess = async (activeSource: EventSource) => {
    if (
      closed
      || isOuterClosed()
      || activeSource !== source
      || connected
      || probing
      || isBrowserOffline()
      || isDocumentHidden()
    ) return
    probing = true
    try {
      const fresh = await request<Snapshot>(meetingPath(options.meetingId))
      if (closed || isOuterClosed() || activeSource !== source || connected) return
      options.onSnapshot(fresh)
      // 若在普通 API 响应头中探测到服务端实际为 WebSocket 模式，立即升级热切换
      if (getCachedCapabilities().realtime === 'ws') {
        close()
        onUpgradeMode('ws')
        return
      }
      if (activeSource.readyState === EventSource.CLOSED) {
        probing = false
        start()
        return
      }
    } catch (error) {
      if (closed || isOuterClosed() || activeSource !== source || connected) return
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        close()
        markOuterClosed()
        options.onRevoked()
        return
      }
    } finally {
      probing = false
    }
    probeAttempt = Math.min(probeAttempt + 1, SSE_PROBE_DELAYS_MS.length - 1)
    scheduleProbe(activeSource)
  }

  const onVisibilityChange = () => {
    if (closed || isOuterClosed()) return
    if (isDocumentHidden()) {
      clearProbe()
      return
    }
    if (source && !connected && !probing && !isBrowserOffline()) {
      clearProbe()
      void probeAccess(source)
    }
  }

  const start = () => {
    if (closed || isOuterClosed() || isBrowserOffline()) return
    clearProbe()
    probeAttempt = 0
    source?.close()
    connected = false
    const current = new EventSource(`${meetingPath(options.meetingId)}/events`)
    source = current
    current.addEventListener('snapshot', (event) => {
      if (closed || isOuterClosed() || current !== source) return
      let incoming: Snapshot
      try {
        incoming = JSON.parse((event as MessageEvent<string>).data) as Snapshot
      } catch {
        return
      }
      connected = true
      probeAttempt = 0
      clearProbe()
      options.onSnapshot(incoming)
      options.onConnectedChange(true)
    })
    current.addEventListener('revoked', () => {
      if (closed || isOuterClosed() || current !== source) return
      close()
      markOuterClosed()
      options.onRevoked()
    })
    current.addEventListener('error', () => {
      if (closed || isOuterClosed() || current !== source) return
      connected = false
      options.onConnectedChange(false)
      if (reachabilityTimer === undefined && !probing) {
        scheduleProbe(current)
      }
    })
  }

  const close = () => {
    if (closed) return
    closed = true
    clearProbe()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    source?.close()
    source = null
    connected = false
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  start()
  return { close }
}

function createWebSocketTransport(
  options: RealtimeOptions,
  isOuterClosed: () => boolean,
  markOuterClosed: () => void,
): RealtimeHandle {
  let closed = false
  let socket: WebSocket | null = null
  let reconnectTimer: number | undefined
  let heartbeatTimer: number | undefined
  let pongTimer: number | undefined
  let retryDelay = WS_RECONNECT_BASE_MS

  const clearTimers = () => {
    if (reconnectTimer !== undefined) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    if (heartbeatTimer !== undefined) {
      window.clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
    if (pongTimer !== undefined) {
      window.clearTimeout(pongTimer)
      pongTimer = undefined
    }
  }

  const clearPongTimer = () => {
    if (pongTimer !== undefined) {
      window.clearTimeout(pongTimer)
      pongTimer = undefined
    }
  }

  const scheduleReconnect = () => {
    if (closed || isOuterClosed() || isBrowserOffline()) return
    if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
    const baseDelay = retryDelay
    retryDelay = Math.min(WS_RECONNECT_MAX_MS, retryDelay * 2)
    const delay = Math.round(baseDelay * (0.7 + Math.random() * 0.6))
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined
      void probeAndReconnect()
    }, delay)
  }

  const handleDrop = (dropped: WebSocket | null) => {
    if (closed || isOuterClosed()) return
    if (dropped && dropped !== socket) return
    clearTimers()
    socket = null
    if (dropped) {
      try { dropped.close() } catch {}
    }
    options.onConnectedChange(false)
    scheduleReconnect()
  }

  const probeAndReconnect = async () => {
    if (closed || isOuterClosed() || isBrowserOffline()) return
    try {
      const fresh = await request<Snapshot>(meetingPath(options.meetingId))
      if (closed || isOuterClosed()) return
      options.onSnapshot(fresh)
    } catch (error) {
      if (closed || isOuterClosed()) return
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        close()
        markOuterClosed()
        options.onRevoked()
        return
      }
      scheduleReconnect()
      return
    }
    start()
  }

  const start = () => {
    if (closed || isOuterClosed() || isBrowserOffline()) return
    clearTimers()
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${protocol}//${location.host}${meetingPath(options.meetingId)}/ws`
    let current: WebSocket
    try {
      current = new WebSocket(url)
    } catch {
      options.onConnectedChange(false)
      scheduleReconnect()
      return
    }
    socket = current

    current.addEventListener('open', () => {
      if (closed || isOuterClosed() || current !== socket) return
      heartbeatTimer = window.setInterval(() => {
        if (closed || isOuterClosed() || current !== socket || current.readyState !== WebSocket.OPEN) return
        clearPongTimer()
        try {
          // 发送纯文本 ping，由 Cloudflare Durable Objects 自动响应而不唤醒休眠实例
          current.send('ping')
        } catch {
          handleDrop(current)
          return
        }
        pongTimer = window.setTimeout(() => {
          handleDrop(current)
        }, WS_HEARTBEAT_TIMEOUT_MS)
      }, WS_HEARTBEAT_INTERVAL_MS)
    })

    current.addEventListener('message', (event) => {
      if (closed || isOuterClosed() || current !== socket) return
      clearPongTimer()
      if (typeof event.data !== 'string') return
      if (event.data === 'pong') return
      let payload: { type?: string; snapshot?: Snapshot }
      try {
        payload = JSON.parse(event.data) as { type?: string; snapshot?: Snapshot }
      } catch {
        return
      }
      if (payload.type === 'revoked') {
        close()
        markOuterClosed()
        options.onRevoked()
        return
      }
      if (payload.type === 'snapshot' && payload.snapshot) {
        retryDelay = WS_RECONNECT_BASE_MS
        options.onSnapshot(payload.snapshot)
        options.onConnectedChange(true)
      }
    })

    current.addEventListener('close', (event) => {
      if (closed || isOuterClosed() || current !== socket) return
      clearTimers()
      socket = null
      if (event.code === 4001 || event.code === 4003) {
        close()
        markOuterClosed()
        options.onRevoked()
        return
      }
      options.onConnectedChange(false)
      scheduleReconnect()
    })

    current.addEventListener('error', () => {
      if (closed || isOuterClosed() || current !== socket) return
      options.onConnectedChange(false)
    })
  }

  const close = () => {
    if (closed) return
    closed = true
    clearTimers()
    const current = socket
    socket = null
    try {
      current?.close(1000, 'closed')
    } catch {
      // 忽略关闭瞬间的状态异常
    }
  }

  start()
  return { close }
}
