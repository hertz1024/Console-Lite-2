import { ApiError, meetingPath, request, type Snapshot } from './api'

export interface RealtimeHandle {
  close(): void
}

export interface RealtimeOptions {
  meetingId: string
  mode: 'ws' | 'sse'
  onSnapshot: (snapshot: Snapshot) => void
  onRevoked: () => void
  onConnectedChange: (online: boolean) => void
}

const WS_HEARTBEAT_INTERVAL_MS = 45_000
const WS_HEARTBEAT_TIMEOUT_MS = 10_000
const WS_RECONNECT_BASE_MS = 1_000
const WS_RECONNECT_MAX_MS = 8_000

function openSseStream(options: RealtimeOptions): RealtimeHandle {
  let closed = false
  let connected = false
  let reachabilityTimer: number | undefined
  let source: EventSource | null = null

  const clearProbe = () => {
    if (reachabilityTimer !== undefined) {
      window.clearTimeout(reachabilityTimer)
      reachabilityTimer = undefined
    }
  }

  const probeAccess = async (activeSource: EventSource) => {
    if (closed || activeSource !== source || connected) return
    try {
      const fresh = await request<Snapshot>(meetingPath(options.meetingId))
      if (closed || activeSource !== source || connected) return
      options.onSnapshot(fresh)
      if (activeSource.readyState === EventSource.CLOSED) {
        start()
        return
      }
    } catch (error) {
      if (closed || activeSource !== source || connected) return
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        close()
        options.onRevoked()
        return
      }
    }
    if (!closed && activeSource === source && !connected) {
      reachabilityTimer = window.setTimeout(() => void probeAccess(activeSource), 3000)
    }
  }

  const start = () => {
    clearProbe()
    source?.close()
    connected = false
    const current = new EventSource(`${meetingPath(options.meetingId)}/events`)
    source = current
    current.addEventListener('snapshot', (event) => {
      if (closed || current !== source) return
      let incoming: Snapshot
      try {
        incoming = JSON.parse((event as MessageEvent<string>).data) as Snapshot
      } catch {
        return
      }
      connected = true
      clearProbe()
      options.onSnapshot(incoming)
      options.onConnectedChange(true)
    })
    current.addEventListener('revoked', () => {
      if (closed || current !== source) return
      close()
      options.onRevoked()
    })
    current.addEventListener('error', () => {
      if (closed || current !== source) return
      connected = false
      options.onConnectedChange(false)
      clearProbe()
      reachabilityTimer = window.setTimeout(() => void probeAccess(current), 1200)
    })
  }

  const close = () => {
    if (closed) return
    closed = true
    clearProbe()
    source?.close()
    source = null
    connected = false
  }

  start()
  return { close }
}

function openWebSocketStream(options: RealtimeOptions): RealtimeHandle {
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
    if (closed) return
    const delay = retryDelay
    retryDelay = Math.min(WS_RECONNECT_MAX_MS, retryDelay * 2)
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined
      void probeAndReconnect()
    }, delay)
  }

  const probeAndReconnect = async () => {
    if (closed) return
    try {
      const fresh = await request<Snapshot>(meetingPath(options.meetingId))
      if (closed) return
      options.onSnapshot(fresh)
    } catch (error) {
      if (closed) return
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        close()
        options.onRevoked()
        return
      }
      scheduleReconnect()
      return
    }
    start()
  }

  const start = () => {
    if (closed) return
    clearTimers()
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${protocol}//${location.host}${meetingPath(options.meetingId)}/ws`
    const current = new WebSocket(url)
    socket = current

    current.addEventListener('open', () => {
      if (closed || current !== socket) return
      retryDelay = WS_RECONNECT_BASE_MS
      heartbeatTimer = window.setInterval(() => {
        if (closed || current !== socket || current.readyState !== WebSocket.OPEN) return
        clearPongTimer()
        try {
          // 发送纯文本 ping，由 Cloudflare Durable Objects 自动响应而不唤醒休眠实例
          current.send('ping')
        } catch {
          current.close()
          return
        }
        pongTimer = window.setTimeout(() => {
          if (!closed && current === socket) current.close()
        }, WS_HEARTBEAT_TIMEOUT_MS)
      }, WS_HEARTBEAT_INTERVAL_MS)
    })

    current.addEventListener('message', (event) => {
      if (closed || current !== socket) return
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
      if (closed || current !== socket) return
      clearTimers()
      socket = null
      if (event.code === 4001 || event.code === 4003) {
        close()
        options.onRevoked()
        return
      }
      options.onConnectedChange(false)
      scheduleReconnect()
    })

    current.addEventListener('error', () => {
      if (closed || current !== socket) return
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

/**
 * 按服务端宣告的传输模式建立实时订阅连接（Cloudflare 端走休眠 WebSocket，Node/PG 端走 SSE）。
 */
export function openRealtimeStream(options: RealtimeOptions): RealtimeHandle {
  return options.mode === 'ws' ? openWebSocketStream(options) : openSseStream(options)
}
