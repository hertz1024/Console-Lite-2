import type { CommandRequest as ServerCommandRequest, InvitationDetails, Role, Snapshot } from '../../server/model.js'

export type {
  Attendance, AttendanceStatus, BatchInviteRequest, ControlSnapshot, InvitationDetails, InvitationRequest,
  MeetingFile, MeetingFileKind, PublishedFile, Role, Seat, Snapshot,
  SpeakerList, SpeechClock, SpeechTimers, StandaloneTimer, Timer, VoterSnapshot,
} from '../../server/model.js'
export type { Ballot, SeatBallot, VoteFrame, VoteMethod, VoteRoundSummary, VoteSummary, VotingMajority } from '../../server/votes.js'

export type Command =
  | Exclude<ServerCommandRequest['command'], { type: 'votes.start' }>
  | (Extract<ServerCommandRequest['command'], { type: 'votes.start' }> & { allowExceed?: boolean })

export type CommandRequest = Omit<ServerCommandRequest, 'command'> & {
  expectedBallotVersion?: number
  command: Command
}

export interface RetentionPolicy {
  inactiveDays?: number
  archivedDays?: number
}

export interface ServerCapabilities {
  realtime: 'ws' | 'sse'
  legacyImport: 'client' | 'server'
  retention?: RetentionPolicy
}

export interface MeetingAccess {
  meetingId: string
  snapshot: Snapshot
}

export interface OwnerAccess extends MeetingAccess {
  recoveryKey: string
}

export type Invitation = InvitationDetails & { token: string }
export interface BatchInviteResult {
  invitations: Invitation[]
  skippedJoined: number
}

export interface Device {
  id: string
  role: Role
  seat?: string
  seatId?: string
  createdAt: number
  current: boolean
}

export interface RequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code ?? `HTTP ${status}`)
  }
}

export function meetingPath(meetingId: string) {
  return `/api/meetings/${encodeURIComponent(meetingId)}`
}

const defaultCapabilities: ServerCapabilities = {
  realtime: 'sse',
  legacyImport: 'server',
}

// 分离“完整 /api/health 能力”与“从普通响应头观测到的实时通道”，防止未拉到 /api/health 前被半残缓存永久锁死。
let healthCapabilities: ServerCapabilities | null = null
let observedRealtime: 'ws' | 'sse' | null = null
let capabilitiesInFlight: Promise<ServerCapabilities> | null = null

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function parseRetention(raw: unknown): RetentionPolicy | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const inactiveDays = parsePositiveInt(record.inactiveDays)
  const archivedDays = parsePositiveInt(record.archivedDays)
  if (!inactiveDays && !archivedDays) return undefined
  return {
    ...(inactiveDays ? { inactiveDays } : {}),
    ...(archivedDays ? { archivedDays } : {}),
  }
}

function observeRealtimeHeader(response: Response) {
  const header = response.headers.get('X-Console-Realtime')?.trim().toLowerCase()
  if (header !== 'ws' && header !== 'sse') return
  observedRealtime = header
  if (healthCapabilities) {
    healthCapabilities = { ...healthCapabilities, realtime: header }
  }
}

export function hasKnownRealtimeMode(): boolean {
  return healthCapabilities !== null || observedRealtime !== null
}

export function getCachedCapabilities(): ServerCapabilities {
  if (healthCapabilities) return healthCapabilities
  return observedRealtime
    ? { ...defaultCapabilities, realtime: observedRealtime }
    : defaultCapabilities
}

/**
 * 探测云端后端的实时协议（ws / sse）、旧版导入模式（client / server）与数据保留策略。
 * 仅在 /api/health 返回 200 且 status === 'ok' 时锁定完整缓存；失败或非 JSON 响应时允许后续重试。
 */
export async function loadCapabilities(): Promise<ServerCapabilities> {
  if (healthCapabilities) return healthCapabilities
  if (capabilitiesInFlight) return capabilitiesInFlight
  capabilitiesInFlight = (async () => {
    try {
      const response = await fetch('/api/health', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      })
      observeRealtimeHeader(response)
      if (!response.ok) return getCachedCapabilities()
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null
      if (!payload || payload.status !== 'ok') return getCachedCapabilities()
      const headerMode = response.headers.get('X-Console-Realtime')?.trim().toLowerCase()
      const realtime = payload.realtime === 'ws' || headerMode === 'ws' ? 'ws' : 'sse'
      const legacyImport = payload.legacyImport === 'client' ? 'client' : 'server'
      const retention = parseRetention(payload.retention)
      healthCapabilities = { realtime, legacyImport, ...(retention ? { retention } : {}) }
      observedRealtime = realtime
      return healthCapabilities
    } catch {
      return getCachedCapabilities()
    } finally {
      capabilitiesInFlight = null
    }
  })()
  return capabilitiesInFlight
}

/**
 * 组合外部取消信号与单请求超时信号，兼容无 AbortSignal.any 的环境。
 */
export function combineRequestSignal(signal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  cleanup: () => void
} {
  if (!signal) {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} }
  }
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), cleanup: () => {} }
  }
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal.reason)
  if (signal.aborted) {
    controller.abort(signal.reason)
    return { signal: controller.signal, cleanup: () => {} }
  }
  signal.addEventListener('abort', onAbort, { once: true })
  const timer = window.setTimeout(() => {
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
  }, timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    },
  }
}

export async function request<T>(path: string, method = 'GET', body?: object, options?: RequestOptions): Promise<T> {
  const { signal, cleanup } = combineRequestSignal(options?.signal, options?.timeoutMs ?? 8000)
  try {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    observeRealtimeHeader(response)
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      throw new ApiError(response.status, payload?.error?.code)
    }
    if (response.status === 204) return undefined as T
    return await response.json() as T
  } finally {
    cleanup()
  }
}
