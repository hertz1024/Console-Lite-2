import { createHash } from 'node:crypto';
import { z } from 'zod';
import { computeAttendanceCounts, isPresentStatus, type UnifiedAttendanceStatus } from '../common/voting.js';
import { AppError } from './errors.js';
import { applyVoteCommand, ballots, getVote, getVoteFrame, renameVoteParticipant, voteMethods, votingMajorities, type SeatBallot, type Vote, type VoteFrame, type VoteSummary } from './votes.js';
import {
  applySpeakerCommand, findSpeakerList, pauseAllSpeakerLists, pauseSpeech, settleSpeech,
  type SpeakerCommand, type SpeakerList, type SpeechClock, type SpeechTimers,
} from './speakers.js';
import {
  applyTimerCommand, defaultTimer, findTimer, legacyTimerId, matchesPublishedTimer, normalizeTimers, pauseAllTimers, pauseTimer,
  type StandaloneTimer, type Timer, type TimerCommand,
} from './timers.js';
import {
  maxPdfPages, publishFileFrame,
  type MeetingFile, type MeetingFileKind, type PublishedFile,
} from './files.js';
export type { MeetingFile, MeetingFileKind, PublishedFile, SpeakerCommand, SpeakerList, SpeechClock, SpeechTimers, StandaloneTimer, Timer, TimerCommand };
export { accessRequired, AppError } from './errors.js';
export { defaultTimer, normalizeTimers, pauseAllSpeakerLists, pauseAllTimers, pauseSpeech, pauseTimer };

const label = z.string().trim().min(1).max(120).refine((value) => !/[\u0000-\u001F\u007F\uD800-\uDFFF]/u.test(value));
export const attendanceStatuses = ['unmarked', 'present', 'voting', 'absent'] as const;
export type AttendanceStatus = typeof attendanceStatuses[number];
const _verifyAttendanceStatuses: readonly UnifiedAttendanceStatus[] = attendanceStatuses;
void _verifyAttendanceStatuses;
export const id = z.uuid().transform((value) => value.toLowerCase());
const listLimit = 200;
export const createMeetingBody = z.strictObject({ title: label });
export const createInviteBody = z.union([
  z.strictObject({ role: z.enum(['editor', 'projector']) }),
  z.strictObject({ role: z.literal('voter'), seatId: id }),
  z.strictObject({ role: z.literal('voter'), seat: label }),
]);
export const createBatchInvitesBody = z.strictObject({
  scope: z.enum(['present', 'all', 'selected']),
  seatIds: z.array(id).max(listLimit).optional(),
  skipJoined: z.boolean().optional(),
}).refine((value) => value.scope !== 'selected' || (value.seatIds !== undefined && value.seatIds.length > 0));
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const INVITE_TOKEN_RE = /^(?:[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\.)?[A-Za-z0-9_-]{43}$/i;
const inviteToken = z.string().regex(INVITE_TOKEN_RE).transform((value) => {
  const dot = value.indexOf('.');
  return dot > 0 ? `${value.slice(0, dot).toLowerCase()}${value.slice(dot)}` : value;
});

/**
 * 生成携带会议 ID 前缀的一次性邀请令牌，支持边缘无全局表路由并向后兼容旧 43 位令牌。
 */
export function formatScopedInviteToken(meetingId: string, tokenSecret: string): string {
  return `${meetingId.toLowerCase()}.${tokenSecret}`;
}

/**
 * 从自包含邀请令牌中解析目标会议 UUID；若为旧版无前缀令牌则返回 null。
 */
export function parseInviteMeetingId(token: string): string | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const candidate = token.slice(0, dot).toLowerCase();
  const parsed = id.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export const redeemInviteBody = z.strictObject({ token: inviteToken, attempt: secret.optional() });
export const recoverMeetingBody = z.strictObject({ recoveryKey: secret, attempt: secret.optional() });
export const uploadFileQuery = z.strictObject({
  name: label,
  pageCount: z.coerce.number().int().min(1).max(maxPdfPages).optional(),
});
export const replaceFileQuery = z.strictObject({
  pageCount: z.coerce.number().int().min(1).max(maxPdfPages).optional(),
});

const seatNames = z.array(label).max(listLimit).refine((names) => new Set(names).size === names.length);
const revision = z.number().int().min(0).max(2_147_483_647);
const positiveDurationMs = z.number().int().min(1_000).max(86_400_000);
const totalDurationMs = z.number().int().min(0).max(86_400_000).refine((value) => value === 0 || value >= 1_000);
export const voteRoundNumber = z.number().int().positive();

export const structuredImportBody = z.strictObject({
  title: label,
  seats: z.array(z.strictObject({
    name: label,
    present: z.boolean(),
  })).max(listLimit).refine((items) => new Set(items.map((item) => item.name)).size === items.length),
  timers: z.array(z.strictObject({
    label,
    durationMs: positiveDurationMs,
    remainingMs: z.number().int().min(0).max(86_400_000),
  })).max(100),
  speakerLists: z.array(z.strictObject({
    name: label,
    entries: z.array(label).max(listLimit),
    currentIndex: z.number().int().min(0).max(listLimit),
    eachDurationMs: positiveDurationMs,
    eachRemainingMs: z.number().int().min(0).max(86_400_000),
    totalDurationMs,
    totalRemainingMs: z.number().int().min(0).max(86_400_000),
  })).max(50),
  votes: z.array(z.strictObject({
    title: label,
    target: z.number().int().min(-1).max(listLimit),
    roundLimit: z.number().int().min(0).max(100),
    hasActivity: z.boolean(),
    running: z.boolean(),
    matrix: z.array(z.strictObject({
      name: label,
      ballot: z.enum(ballots).nullable(),
    })).max(listLimit).refine((items) => new Set(items.map((item) => item.name)).size === items.length),
  })).max(100),
  warnings: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
});
export type StructuredImportRequest = z.infer<typeof structuredImportBody>;

export const commandBody = z.strictObject({
  commandId: id,
  expectedRevision: revision,
  expectedBallotVersion: revision.optional(),
  command: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('timer.configure'),
      label,
      durationMs: positiveDurationMs,
    }),
    z.strictObject({ type: z.literal('timer.start') }),
    z.strictObject({ type: z.literal('timer.pause') }),
    z.strictObject({ type: z.literal('timer.reset') }),
    z.strictObject({ type: z.literal('timers.create'), label, durationMs: positiveDurationMs }),
    z.strictObject({ type: z.literal('timers.update'), timerId: id, label, durationMs: positiveDurationMs }),
    z.strictObject({ type: z.literal('timers.delete'), timerId: id }),
    z.strictObject({ type: z.literal('timers.start'), timerId: id }),
    z.strictObject({ type: z.literal('timers.pause'), timerId: id }),
    z.strictObject({ type: z.literal('timers.reset'), timerId: id }),
    // Older requests can still reach the command journal for replay.
    z.strictObject({ type: z.literal('seats.replace'), names: seatNames, rosterRevision: revision.optional() }),
    z.strictObject({
      type: z.literal('seats.set'),
      seatId: id.optional(),
      name: label.optional(),
      status: z.enum(attendanceStatuses).optional(),
      present: z.boolean().optional(),
    }).refine((value) => Boolean(value.seatId || value.name) && (value.status !== undefined || value.present !== undefined)),
    z.strictObject({ type: z.literal('seats.rename'), seatId: id, name: label }),
    z.strictObject({
      type: z.literal('speakers.create'),
      name: label,
      eachDurationMs: positiveDurationMs.optional(),
      totalDurationMs: totalDurationMs.optional(),
    }),
    z.strictObject({
      type: z.literal('speakers.configure'),
      listId: id,
      name: label.optional(),
      eachDurationMs: positiveDurationMs,
      totalDurationMs,
    }),
    z.strictObject({ type: z.literal('speakers.delete'), listId: id }),
    z.strictObject({ type: z.literal('speakers.add'), listId: id.optional(), name: label }),
    z.strictObject({ type: z.literal('speakers.edit'), listId: id, index: z.number().int().min(0).max(listLimit - 1), name: label }),
    z.strictObject({
      type: z.literal('speakers.reorder'),
      listId: id,
      fromIndex: z.number().int().min(0).max(listLimit - 1),
      toIndex: z.number().int().min(0).max(listLimit - 1),
    }),
    z.strictObject({ type: z.literal('speakers.remove'), listId: id.optional(), index: z.number().int().min(0).max(listLimit - 1) }),
    z.strictObject({ type: z.literal('speakers.start'), listId: id }),
    z.strictObject({ type: z.literal('speakers.pause'), listId: id }),
    z.strictObject({ type: z.literal('speakers.reset-current'), listId: id }),
    z.strictObject({ type: z.literal('speakers.advance'), listId: id.optional(), startTimer: z.boolean().optional() }),
    z.strictObject({ type: z.literal('speakers.reset'), listId: id.optional() }),
    z.strictObject({
      type: z.literal('votes.create'), title: label, roundLimit: z.number().int().min(0).max(100),
      target: z.number().int().min(-1).max(listLimit), method: z.enum(voteMethods).optional(),
      majority: z.enum(votingMajorities).optional(),
    }).refine(({ majority, method, target }) => (!majority || target === 0) && (method !== 'electronic' || target !== -1)),
    z.strictObject({ type: z.literal('votes.start'), voteId: id, allowExceed: z.boolean().optional() }),
    z.strictObject({ type: z.literal('votes.record'), voteId: id, round: voteRoundNumber, seat: label, ballot: z.enum(ballots).nullable() }),
    z.strictObject({ type: z.literal('votes.close'), voteId: id, round: voteRoundNumber }),
    z.strictObject({ type: z.literal('votes.cast'), voteId: id, round: voteRoundNumber, ballot: z.enum(ballots) }),
    z.strictObject({ type: z.literal('files.delete'), fileId: id }),
    z.strictObject({ type: z.literal('projection.publish'), mode: z.enum(['timer', 'speakers']).optional(), listId: id.optional(), timerId: id.optional() }),
    z.strictObject({ type: z.literal('projection.publish-vote'), voteId: id, round: voteRoundNumber }),
    z.strictObject({
      type: z.literal('projection.publish-file'),
      fileId: id,
      page: z.number().int().min(1).max(maxPdfPages).optional(),
      scrollRatio: z.number().min(0).max(1).optional(),
    }),
    z.strictObject({ type: z.literal('projection.file-page'), fileId: id, page: z.number().int().min(1).max(maxPdfPages) }),
    z.strictObject({ type: z.literal('projection.file-scroll'), fileId: id, scrollRatio: z.number().min(0).max(1) }),
    z.strictObject({ type: z.literal('projection.clear') }),
    z.strictObject({ type: z.literal('meeting.archive') }),
    z.strictObject({ type: z.literal('meeting.reopen') }),
  ]),
});

export type Role = 'owner' | 'editor' | 'projector' | 'voter';
export type InvitationRole = Exclude<Role, 'owner'>;
export type InvitationRequest = z.infer<typeof createInviteBody>;
export type BatchInviteRequest = z.infer<typeof createBatchInvitesBody>;
export type InvitationDetails =
  | { id: string; expiresAt: number; role: 'editor' | 'projector' }
  | { id: string; expiresAt: number; role: 'voter'; seat: string; seatId?: string };
export type CommandRequest = z.infer<typeof commandBody>;

export type Seat = { id: string; name: string; present: boolean; status: AttendanceStatus };
export type Attendance = {
  presentCount: number;
  votingCount?: number;
  seatCount: number;
  simpleMajority: number;
  twoThirds: number;
  twentyPercent: number;
};

export function seatIdFromCommand(commandId: string, index: number): string {
  const hex = createHash('sha256').update(`console-lite:seat:${commandId}:${index}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeSeats(seats: Partial<Seat>[]): Seat[] {
  return seats.map((seat) => {
    const status: AttendanceStatus = seat.status ?? (seat.present ? 'present' : 'unmarked');
    return {
      id: seat.id ?? '',
      name: seat.name ?? '',
      status,
      present: isPresentStatus(status),
    };
  });
}

export function getAttendance(seats: Seat[]): Attendance | undefined {
  if (seats.length === 0) return undefined;
  const counts = computeAttendanceCounts(seats);
  return {
    presentCount: counts.presentCount,
    ...(counts.votingCount > 0 ? { votingCount: counts.votingCount } : {}),
    seatCount: counts.seatCount,
    simpleMajority: counts.simpleMajority,
    twoThirds: counts.twoThirds,
    twentyPercent: counts.twentyPercent,
  };
}

type SnapshotBase = {
  meetingId: string;
  title: string;
  revision: number;
  serverNow: number;
  published: Timer | null;
  publishedSpeakerList?: SpeakerList;
  publishedVote?: VoteFrame;
  publishedFile?: PublishedFile;
  attendance?: Attendance;
};

export type ControlSnapshot = SnapshotBase & {
  role: 'owner' | 'editor';
  grantId: string;
  archivedAt?: number;
  draft: Timer;
  timers: StandaloneTimer[];
  seats: Seat[];
  rosterRevision: number;
  speakerLists: SpeakerList[];
  votes: VoteSummary[];
  files: MeetingFile[];
};
export type MeetingState = Omit<ControlSnapshot, 'votes'> & { votes: Vote[] };

export type VoterSnapshot = Pick<SnapshotBase, 'meetingId' | 'title' | 'revision' | 'serverNow'> & {
  role: 'voter';
  grantId: string;
  archivedAt?: number;
  seat: string;
  seatId?: string;
  activeBallot: SeatBallot | null;
  published?: never;
  publishedSpeakerList?: never;
  publishedVote?: never;
  publishedFile?: never;
  attendance?: never;
};
export type Snapshot = ControlSnapshot | (SnapshotBase & { role: 'projector' }) | VoterSnapshot;

function updateLegacyTimer(timer: Timer, command: CommandRequest['command'], now: number): Timer {
  switch (command.type) {
    case 'timer.configure':
      if (timer.deadlineMs !== null && timer.deadlineMs > now) {
        throw new AppError(409, 'TIMER_RUNNING', '计时器正在运行，请先暂停再修改。');
      }
      if (timer.label === command.label && timer.durationMs === command.durationMs) return timer;
      return {
        ...(timer.id ? { id: timer.id } : {}),
        label: command.label,
        durationMs: command.durationMs,
        remainingMs: command.durationMs,
        deadlineMs: null,
      };
    case 'timer.start': {
      if (timer.deadlineMs !== null && timer.deadlineMs > now) return timer;
      const remainingMs = timer.deadlineMs === null && timer.remainingMs > 0 ? timer.remainingMs : timer.durationMs;
      return { ...timer, remainingMs, deadlineMs: now + remainingMs };
    }
    case 'timer.pause':
      return pauseTimer(timer, now);
    case 'timer.reset':
      return { ...timer, remainingMs: timer.durationMs, deadlineMs: null };
    default:
      return timer;
  }
}

function isSpeakerCommand(command: CommandRequest['command']): command is SpeakerCommand {
  return command.type.startsWith('speakers.');
}

function isTimerListCommand(command: CommandRequest['command']): command is TimerCommand {
  return command.type.startsWith('timers.');
}

function applySeatCommand(seats: Seat[], command: CommandRequest['command'], commandId: string): Seat[] {
  switch (command.type) {
    case 'seats.replace': {
      if (command.names.length === seats.length && command.names.every((name, index) => name === seats[index]?.name)) {
        return seats;
      }
      const existing = new Map(seats.map((seat) => [seat.name, seat]));
      return command.names.map((name, index) => {
        const previous = existing.get(name);
        if (previous) return previous;
        return { id: seatIdFromCommand(commandId, index), name, status: 'unmarked', present: false };
      });
    }
    case 'seats.set': {
      const targetIndex = command.seatId
        ? seats.findIndex((seat) => seat.id === command.seatId)
        : seats.findIndex((seat) => seat.name === command.name);
      if (targetIndex < 0) throw new AppError(404, 'SEAT_NOT_FOUND', '未找到此席位。');
      const status: AttendanceStatus = command.status ?? (command.present ? 'present' : 'unmarked');
      const current = seats[targetIndex]!;
      const present = isPresentStatus(status);
      if (current.status === status && current.present === present) return seats;
      return seats.with(targetIndex, { ...current, status, present });
    }
    case 'seats.rename': {
      const targetIndex = seats.findIndex((seat) => seat.id === command.seatId);
      if (targetIndex < 0) throw new AppError(404, 'SEAT_NOT_FOUND', '未找到此席位。');
      const current = seats[targetIndex]!;
      if (current.name === command.name) return seats;
      if (seats.some((seat, index) => index !== targetIndex && seat.name === command.name)) {
        throw new AppError(409, 'SEAT_NAME_TAKEN', '已存在同名席位。');
      }
      return seats.with(targetIndex, { ...current, name: command.name });
    }
    default:
      return seats;
  }
}

export function applyCommand(snapshot: MeetingState, { command, commandId }: CommandRequest, now: number): MeetingState {
  let timers = normalizeTimers(snapshot.timers, snapshot.draft);
  let draft = snapshot.draft;
  let timerResult: { timers: StandaloneTimer[]; updatedTimer?: StandaloneTimer; liveControl?: boolean } | null = null;

  let legacySyncedPrimary: StandaloneTimer | null = null;
  if (isTimerListCommand(command)) {
    timerResult = applyTimerCommand(timers, command, commandId, now, snapshot.published);
    timers = timerResult.timers;
    draft = timers[0] ?? defaultTimer;
  } else {
    const nextDraft = updateLegacyTimer(snapshot.draft, command, now);
    if (nextDraft !== snapshot.draft) {
      const primaryId = timers[0]?.id ?? nextDraft.id ?? legacyTimerId;
      const syncedPrimary: StandaloneTimer = {
        id: primaryId,
        label: nextDraft.label,
        durationMs: nextDraft.durationMs,
        remainingMs: nextDraft.remainingMs,
        deadlineMs: nextDraft.deadlineMs,
      };
      draft = syncedPrimary;
      legacySyncedPrimary = syncedPrimary;
      timers = timers.length ? timers.with(0, syncedPrimary) : [syncedPrimary];
    }
  }

  const speakerResult = isSpeakerCommand(command)
    ? applySpeakerCommand(snapshot.speakerLists, command, commandId, now, snapshot.publishedSpeakerList?.id)
    : { lists: snapshot.speakerLists };
  let speakerLists = speakerResult.lists;
  const seats = applySeatCommand(snapshot.seats, command, commandId);
  const rosterChanged = (command.type === 'seats.replace' || command.type === 'seats.rename') && seats !== snapshot.seats;
  const next: MeetingState = {
    ...snapshot, draft, timers, speakerLists, seats, rosterRevision: snapshot.rosterRevision + Number(rosterChanged),
    revision: snapshot.revision + 1, serverNow: now,
  };
  const attendance = seats.length === 0
    ? undefined
    : seats === snapshot.seats && snapshot.attendance !== undefined
      ? snapshot.attendance
      : getAttendance(seats);
  if (attendance) next.attendance = attendance;
  else delete next.attendance;

  const controlsLegacyTimer = command.type === 'timer.start' || command.type === 'timer.pause' || command.type === 'timer.reset';
  const primaryCandidate = legacySyncedPrimary ?? timers[0];
  if (controlsLegacyTimer && primaryCandidate && matchesPublishedTimer(snapshot.published, primaryCandidate)) {
    next.published = primaryCandidate;
  }
  if (timerResult?.liveControl && timerResult.updatedTimer && matchesPublishedTimer(snapshot.published, timerResult.updatedTimer)) {
    next.published = timerResult.updatedTimer;
  }

  if (snapshot.publishedSpeakerList && speakerResult.updatedList?.id === snapshot.publishedSpeakerList.id
      && command.type !== 'speakers.configure') {
    const draftList = snapshot.speakerLists.find((item) => item.id === snapshot.publishedSpeakerList?.id);
    if (draftList
        && draftList.name === snapshot.publishedSpeakerList.name
        && draftList.speech.current.durationMs === snapshot.publishedSpeakerList.speech.current.durationMs
        && draftList.speech.current.remainingMs === snapshot.publishedSpeakerList.speech.current.remainingMs
        && draftList.speech.current.deadlineMs === snapshot.publishedSpeakerList.speech.current.deadlineMs
        && draftList.speech.total.durationMs === snapshot.publishedSpeakerList.speech.total.durationMs
        && draftList.speech.total.remainingMs === snapshot.publishedSpeakerList.speech.total.remainingMs
        && draftList.speech.total.deadlineMs === snapshot.publishedSpeakerList.speech.total.deadlineMs) {
      next.publishedSpeakerList = speakerResult.updatedList;
    }
  }

  if (command.type === 'seats.rename' && seats !== snapshot.seats) {
    next.votes = renameVoteParticipant(snapshot.votes, command.seatId, command.name);
    if (next.votes !== snapshot.votes && snapshot.publishedVote) {
      const shownVote = getVote(next.votes, snapshot.publishedVote.voteId);
      if (shownVote.rounds.at(-1)?.closed === false && snapshot.publishedVote.round === shownVote.rounds.length) {
        next.publishedVote = getVoteFrame(shownVote, snapshot.publishedVote.round);
      }
    }
  }

  if (command.type === 'votes.create' || command.type === 'votes.start' || command.type === 'votes.record' || command.type === 'votes.close') {
    next.votes = applyVoteCommand(snapshot.votes, command, commandId, seats.filter((seat) => isPresentStatus(seat.status)), seats);
    if (next.votes !== snapshot.votes && (command.type === 'votes.record' || command.type === 'votes.close')
        && snapshot.publishedVote?.voteId === command.voteId && snapshot.publishedVote.round === command.round) {
      next.publishedVote = getVoteFrame(getVote(next.votes, command.voteId), command.round);
    }
  }
  if (command.type === 'files.delete') {
    if (!next.files.some((item) => item.id === command.fileId)) {
      throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
    }
    if (snapshot.publishedFile?.fileId === command.fileId) {
      throw new AppError(409, 'FILE_PUBLISHED', '此资料正在投影，请先切换或清空投影后再删除。');
    }
    next.files = next.files.filter((item) => item.id !== command.fileId);
  }
  if (command.type === 'projection.publish') {
    delete next.publishedVote;
    delete next.publishedFile;
    if (command.mode === 'speakers') {
      const target = findSpeakerList(speakerLists, command.listId);
      const speech = settleSpeech(target.speech, now);
      const settled = speech === target.speech ? target : { ...target, speech };
      if (settled !== target) {
        speakerLists = speakerLists.map((item) => item.id === settled.id ? settled : item);
        next.speakerLists = speakerLists;
      }
      next.published = null;
      next.publishedSpeakerList = settled;
    } else if (command.timerId) {
      next.published = findTimer(timers, command.timerId);
      delete next.publishedSpeakerList;
    } else {
      next.published = draft;
      delete next.publishedSpeakerList;
    }
  }
  if (command.type === 'projection.publish-vote') {
    next.published = null;
    delete next.publishedSpeakerList;
    delete next.publishedFile;
    next.publishedVote = getVoteFrame(getVote(next.votes, command.voteId), command.round);
  }
  if (command.type === 'projection.publish-file') {
    next.published = null;
    delete next.publishedSpeakerList;
    delete next.publishedVote;
    next.publishedFile = publishFileFrame(next.files, command.fileId, command.page ?? 1, command.scrollRatio);
  }
  if (command.type === 'projection.file-page') {
    if (!snapshot.publishedFile || snapshot.publishedFile.fileId !== command.fileId) {
      throw new AppError(409, 'FILE_NOT_PUBLISHED', '此资料当前未在投影。');
    }
    if (command.page > snapshot.publishedFile.pageCount) {
      throw new AppError(409, 'FILE_PAGE_OUT_OF_RANGE', '页码超出此文件范围。');
    }
    next.publishedFile = { ...snapshot.publishedFile, page: command.page };
  }
  if (command.type === 'projection.file-scroll') {
    if (!snapshot.publishedFile || snapshot.publishedFile.fileId !== command.fileId || snapshot.publishedFile.kind !== 'markdown') {
      throw new AppError(409, 'FILE_NOT_PUBLISHED', '此 Markdown 文档当前未在投影。');
    }
    if (!Number.isFinite(command.scrollRatio) || command.scrollRatio < 0 || command.scrollRatio > 1) {
      throw new AppError(400, 'INVALID_REQUEST', '滚动位置必须介于 0 与 1 之间。');
    }
    if (snapshot.publishedFile.scrollRatio !== command.scrollRatio) {
      next.publishedFile = { ...snapshot.publishedFile, scrollRatio: command.scrollRatio };
    }
  }
  if (command.type === 'projection.clear') {
    next.published = null;
    delete next.publishedSpeakerList;
    delete next.publishedVote;
    delete next.publishedFile;
  }
  return next;
}
