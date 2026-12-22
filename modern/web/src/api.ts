import type { CommandRequest as ServerCommandRequest, InvitationDetails, Role, Snapshot } from '../../server/model.js'

export type {
  Attendance, AttendanceStatus, BatchInviteRequest, ControlSnapshot, InvitationDetails, InvitationRequest,
  MeetingFile, MeetingFileKind, PublishedFile, Role, Seat, Snapshot,
  SpeakerList, SpeechClock, SpeechTimers, StandaloneTimer, Timer, VoterSnapshot,
} from '../../server/model.js'
export type { Ballot, SeatBallot, VoteFrame, VoteMethod, VoteRoundSummary, VoteSummary } from '../../server/votes.js'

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

let cachedCapabilities: ServerCapabilities | null = null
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
  if (cachedCapabilities) {
    cachedCapabilities = { ...cachedCapabilities, realtime: header }
  } else {
    cachedCapabilities = { ...defaultCapabilities, realtime: header }
  }
}

export function getCachedCapabilities(): ServerCapabilities {
  return cachedCapabilities ?? defaultCapabilities
}

/**
 * 探测云端后端的实时协议（ws / sse）、旧版导入模式（client / server）与数据保留策略，结果在当前页面生命周期内缓存。
 */
export async function loadCapabilities(): Promise<ServerCapabilities> {
  if (cachedCapabilities) return cachedCapabilities
  if (capabilitiesInFlight) return capabilitiesInFlight
  capabilitiesInFlight = (async () => {
    try {
      const response = await fetch('/api/health', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) return getCachedCapabilities()
      const headerMode = response.headers.get('X-Console-Realtime')?.trim().toLowerCase()
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null
      const realtime = payload?.realtime === 'ws' || headerMode === 'ws' ? 'ws' : 'sse'
      const legacyImport = payload?.legacyImport === 'client' ? 'client' : 'server'
      const retention = parseRetention(payload?.retention)
      cachedCapabilities = { realtime, legacyImport, ...(retention ? { retention } : {}) }
      return cachedCapabilities
    } catch {
      return getCachedCapabilities()
    } finally {
      capabilitiesInFlight = null
    }
  })()
  return capabilitiesInFlight
}

export async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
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
}
