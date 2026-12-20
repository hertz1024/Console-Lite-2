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

export async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new ApiError(response.status, payload?.error?.code)
  }
  if (response.status === 204) return undefined as T
  return await response.json() as T
}
