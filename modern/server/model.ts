import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from './errors.js';
import { applyVoteCommand, ballots, getVote, getVoteFrame, renameVoteParticipant, voteMethods, votingMajorities, type SeatBallot, type Vote, type VoteFrame, type VoteSummary } from './votes.js';
import {
  applySpeakerCommand, findSpeakerList, pauseAllSpeakerLists, pauseSpeech, settleSpeech,
  type SpeakerCommand, type SpeakerList, type SpeechClock, type SpeechTimers,
} from './speakers.js';
import {
  maxPdfPages, publishFileFrame,
  type MeetingFile, type MeetingFileKind, type PublishedFile,
} from './files.js';
export type { MeetingFile, MeetingFileKind, PublishedFile, SpeakerCommand, SpeakerList, SpeechClock, SpeechTimers };
export { accessRequired, AppError } from './errors.js';

const label = z.string().trim().min(1).max(120).refine((value) => !/[\u0000-\u001F\u007F\uD800-\uDFFF]/u.test(value));
export const attendanceStatuses = ['unmarked', 'present', 'absent'] as const;
export type AttendanceStatus = typeof attendanceStatuses[number];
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
export const redeemInviteBody = z.strictObject({ token: secret, attempt: secret.optional() });
export const recoverMeetingBody = z.strictObject({ recoveryKey: secret, attempt: secret.optional() });
export const uploadFileQuery = z.strictObject({
  name: label,
  pageCount: z.coerce.number().int().min(1).max(maxPdfPages).optional(),
});

const seatNames = z.array(label).max(listLimit).refine((names) => new Set(names).size === names.length);
const revision = z.number().int().min(0).max(2_147_483_647);
const positiveDurationMs = z.number().int().min(1_000).max(86_400_000);
const totalDurationMs = z.number().int().min(0).max(86_400_000).refine((value) => value === 0 || value >= 1_000);
export const voteRoundNumber = z.number().int().positive();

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
    z.strictObject({ type: z.literal('projection.publish'), mode: z.enum(['timer', 'speakers']).optional(), listId: id.optional() }),
    z.strictObject({ type: z.literal('projection.publish-vote'), voteId: id, round: voteRoundNumber }),
    z.strictObject({ type: z.literal('projection.publish-file'), fileId: id, page: z.number().int().min(1).max(maxPdfPages).optional() }),
    z.strictObject({ type: z.literal('projection.file-page'), fileId: id, page: z.number().int().min(1).max(maxPdfPages) }),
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

export type Timer = {
  label: string;
  durationMs: number;
  remainingMs: number;
  deadlineMs: number | null;
};

export type Seat = { id: string; name: string; present: boolean; status: AttendanceStatus };
export type Attendance = {
  presentCount: number;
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
      present: status === 'present',
    };
  });
}

export function getAttendance(seats: Seat[]): Attendance | undefined {
  if (seats.length === 0) return undefined;
  const presentCount = seats.filter((seat) => seat.status === 'present').length;
  return {
    presentCount,
    seatCount: seats.length,
    simpleMajority: Math.floor(presentCount / 2) + 1,
    twoThirds: Math.ceil(2 * presentCount / 3),
    twentyPercent: Math.ceil(presentCount / 5),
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

export const defaultTimer: Timer = {
  label: 'Timer', durationMs: 60_000, remainingMs: 60_000, deadlineMs: null,
};

export function pauseTimer(timer: Timer, now: number): Timer {
  return timer.deadlineMs === null ? timer
    : { ...timer, remainingMs: Math.max(0, timer.deadlineMs - now), deadlineMs: null };
}

function updateTimer(timer: Timer, command: CommandRequest['command'], now: number): Timer {
  switch (command.type) {
    case 'timer.configure':
      if (timer.label === command.label && timer.durationMs === command.durationMs) return timer;
      return { label: command.label, durationMs: command.durationMs, remainingMs: command.durationMs, deadlineMs: null };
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
      if (current.status === status && current.present === (status === 'present')) return seats;
      return seats.with(targetIndex, { ...current, status, present: status === 'present' });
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
  const draft = updateTimer(snapshot.draft, command, now);
  const speakerResult = isSpeakerCommand(command)
    ? applySpeakerCommand(snapshot.speakerLists, command, commandId, now, snapshot.publishedSpeakerList?.id)
    : { lists: snapshot.speakerLists };
  let speakerLists = speakerResult.lists;
  const seats = applySeatCommand(snapshot.seats, command, commandId);
  const rosterChanged = (command.type === 'seats.replace' || command.type === 'seats.rename') && seats !== snapshot.seats;
  const next: MeetingState = {
    ...snapshot, draft, speakerLists, seats, rosterRevision: snapshot.rosterRevision + Number(rosterChanged),
    revision: snapshot.revision + 1, serverNow: now,
  };
  const attendance = getAttendance(seats);
  if (attendance) next.attendance = attendance;
  else delete next.attendance;

  const controlsTimer = command.type === 'timer.start' || command.type === 'timer.pause' || command.type === 'timer.reset';
  if (controlsTimer && snapshot.published?.label === draft.label && snapshot.published.durationMs === draft.durationMs) {
    next.published = draft;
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
    next.votes = applyVoteCommand(snapshot.votes, command, commandId, seats.filter((seat) => seat.status === 'present'));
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
    next.publishedFile = publishFileFrame(next.files, command.fileId, command.page ?? 1);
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
  if (command.type === 'projection.clear') {
    next.published = null;
    delete next.publishedSpeakerList;
    delete next.publishedVote;
    delete next.publishedFile;
  }
  return next;
}

export { pauseAllSpeakerLists, pauseSpeech };
