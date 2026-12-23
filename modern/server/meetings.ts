import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Pool, PoolClient } from 'pg';
import { estimatePdfPageCount, readLegacyTarBytesAsync } from '../common/legacy-import/index.js';
import { isPresentStatus } from '../common/voting.js';
import { transaction } from './database.js';
import { maxMeetingFileBytes, maxMeetingFileCount, maxPdfPages, normalizeUploadMimeType, validateUpload } from './files.js';
import { createLargeObjectReadStream, streamUploadToLargeObject, unlinkLargeObjectBestEffort, writeLargeObjectFromBuffer } from './large-objects.js';
import {
  accessRequired, AppError, applyCommand, defaultTimer, formatScopedInviteToken, getAttendance, normalizeSeats, normalizeTimers,
  pauseAllSpeakerLists, pauseAllTimers, pauseSpeech, pauseTimer,
  type BatchInviteRequest, type CommandRequest, type InvitationDetails, type InvitationRequest, type MeetingFile, type PublishedFile,
  type Role, type Seat, type Snapshot, type SpeakerList, type StandaloneTimer, type Timer,
} from './model.js';
import {
  castVote, getSeatBallot, getVote, getVoteFrame, summarizeVotes,
  type Ballot, type SeatBallot, type Vote, type VoteFrame,
} from './votes.js';
import { recordedRound, sealedRounds, type MeetingRecord } from './records.js';

type MeetingRow = {
  id: string;
  title: string;
  recovery_hash: string;
  recovery_retry_expires_at: Date | null;
  revision: number;
  publication_revision: number;
  archived_at: Date | null;
  draft: Timer;
  timers: StandaloneTimer[];
  published: Timer | null;
  seats: Seat[];
  roster_revision: number;
  speaker_lists: SpeakerList[];
  published_speaker_list: SpeakerList | null;
  votes: Vote[];
  published_vote: VoteFrame | null;
  files: MeetingFile[];
  published_file: PublishedFile | null;
};

type StateRow = Omit<MeetingRow, 'recovery_hash' | 'recovery_retry_expires_at'>;
type Grant = { id: string; role: Role; seat_id: string | null; seat_name: string | null };
type InviteRow = { id: string; role: InvitationRequest['role']; seat_id: string | null; seat_name: string | null; expires_at: Date };
type ClockRow = { server_now: number };

type LockedMeetingWithGrant = {
  meeting: MeetingRow;
  grant: Grant;
  serverNow: number;
};

function buildSeatNameMap(seats: Seat[] | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!seats) return map;
  for (const seat of seats) {
    if (seat.id) map.set(seat.id, seat.name ?? '');
  }
  return map;
}

function sameTimer(a: Timer | null, b: Timer | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id
    && a.label === b.label
    && a.durationMs === b.durationMs
    && a.remainingMs === b.remainingMs
    && a.deadlineMs === b.deadlineMs;
}

function sameTimers(a: StandaloneTimer[], b: StandaloneTimer[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!sameTimer(a[index]!, b[index]!)) return false;
  }
  return true;
}

function resolveSeatName(seats: Seat[], seatId: string | null, fallbackName: string | null): string {
  if (seatId) {
    const matched = seats.find((seat) => seat.id === seatId);
    if (matched) return matched.name;
  }
  return fallbackName ?? '';
}

function findSeat(seats: Seat[], input: { seatId?: string; seat?: string }): Seat | undefined {
  if (input.seatId) return seats.find((seat) => seat.id === input.seatId);
  if (input.seat !== undefined) return seats.find((seat) => seat.name === input.seat);
  return undefined;
}

const newSecret = () => randomBytes(32).toString('base64url');
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const clock = 'floor(extract(epoch from clock_timestamp()) * 1000)::float8';

async function databaseTime(database: Pool | PoolClient): Promise<number> {
  const { rows: [row] } = await database.query<ClockRow>(`select ${clock} as server_now`);
  return row!.server_now;
}

function state(meeting: StateRow, grant: Grant, now: number): Snapshot {
  const archive = meeting.archived_at ? { archivedAt: meeting.archived_at.getTime() } : {};
  const seats = normalizeSeats(meeting.seats);
  if (grant.role === 'voter') {
    const seat = resolveSeatName(seats, grant.seat_id, grant.seat_name);
    return {
      meetingId: meeting.id, title: meeting.title, serverNow: now, revision: meeting.revision,
      role: 'voter', grantId: grant.id, seat, ...(grant.seat_id ? { seatId: grant.seat_id } : {}),
      activeBallot: getSeatBallot(meeting.votes, grant.seat_id, seat), ...archive,
    };
  }
  const attendance = getAttendance(seats);
  const base = {
    meetingId: meeting.id,
    title: meeting.title,
    serverNow: now,
    published: meeting.published,
    ...(meeting.published_speaker_list ? { publishedSpeakerList: meeting.published_speaker_list } : {}),
    ...(meeting.published_vote ? { publishedVote: meeting.published_vote } : {}),
    ...(meeting.published_file ? { publishedFile: meeting.published_file } : {}),
    ...(attendance ? { attendance } : {}),
  };
  if (grant.role === 'projector') {
    return { ...base, role: grant.role, revision: meeting.publication_revision };
  }
  return {
    ...base, ...archive, role: grant.role, grantId: grant.id, revision: meeting.revision, draft: meeting.draft,
    timers: normalizeTimers(meeting.timers, meeting.draft),
    seats, rosterRevision: meeting.roster_revision,
    speakerLists: meeting.speaker_lists, votes: summarizeVotes(meeting.votes), files: meeting.files ?? [],
  };
}

async function lockMeeting(client: PoolClient, meetingId: string): Promise<MeetingRow | undefined> {
  const { rows: [meeting] } = await client.query<MeetingRow>('select * from meetings where id = $1 for update', [meetingId]);
  return meeting;
}

async function lockMeetingWithGrant(
  client: PoolClient,
  meetingId: string,
  token: string,
): Promise<LockedMeetingWithGrant | undefined> {
  type Row = MeetingRow & ClockRow & {
    grant_id: string;
    grant_role: Role;
    grant_seat_id: string | null;
    grant_seat_name: string | null;
  };
  // 按 meetings -> grants 固定锁序执行 FOR UPDATE / FOR SHARE，兼顾单 RTT 鉴权与并发吊销时的 EPQ 重校验。
  const { rows: [row] } = await client.query<Row>(
    `select m.*, ${clock} as server_now,
       g.id as grant_id, g.role as grant_role, g.seat_id as grant_seat_id, g.seat_name as grant_seat_name
     from meetings m
     join grants g on g.meeting_id = m.id and g.token_hash = $2 and g.revoked_at is null
     where m.id = $1
     for update of m for share of g`,
    [meetingId, digest(token)],
  );
  if (!row) return undefined;
  const { server_now, grant_id, grant_role, grant_seat_id, grant_seat_name, ...meeting } = row;
  return {
    meeting,
    grant: { id: grant_id, role: grant_role, seat_id: grant_seat_id, seat_name: grant_seat_name },
    serverNow: server_now,
  };
}

async function findGrant(database: Pool | PoolClient, meetingId: string, token: string): Promise<Grant | undefined> {
  const { rows: [grant] } = await database.query<Grant>(
    'select id, role, seat_id, seat_name from grants where meeting_id = $1 and token_hash = $2 and revoked_at is null',
    [meetingId, digest(token)],
  );
  return grant;
}

async function newGrant(
  client: PoolClient,
  meetingId: string,
  role: Role,
  seatId: string | null = null,
  seatName: string | null = null,
  token = newSecret(),
) {
  const grant = { id: randomUUID(), role, seat_id: seatId, seat_name: seatName };
  await client.query(
    'insert into grants (id, meeting_id, role, token_hash, seat_id, seat_name) values ($1, $2, $3, $4, $5, $6)',
    [grant.id, meetingId, role, digest(token), seatId, seatName],
  );
  return { grant, token };
}

export async function createMeeting(pool: Pool, title: string) {
  const meetingId = randomUUID();
  const recoveryKey = newSecret();
  return transaction(pool, async (client) => {
    const { rows: [row] } = await client.query<MeetingRow & ClockRow>(
      `insert into meetings (id, title, recovery_hash, draft, timers) values ($1, $2, $3, $4, $5)
       returning *, ${clock} as server_now`,
      [meetingId, title, digest(recoveryKey), defaultTimer, JSON.stringify([defaultTimer])],
    );
    const { server_now, ...meeting } = row!;
    const { grant, token } = await newGrant(client, meetingId, 'owner');
    return { meetingId, token, recoveryKey, snapshot: state(meeting, grant, server_now) };
  });
}

export async function recoverMeeting(pool: Pool, meetingId: string, recoveryKey: string, attempt?: string) {
  // A retry reconstructs both credentials from the original key and the same device attempt.
  const issueSecret = (purpose: 'key' | 'grant') => attempt
    ? createHmac('sha256', recoveryKey).update(`console-lite:recover:${purpose}:${meetingId}:${attempt}`).digest('base64url')
    : newSecret();
  const replacementKey = issueSecret('key');
  const replacementHash = digest(replacementKey);
  const token = issueSecret('grant');
  const suppliedHash = Buffer.from(digest(recoveryKey));
  const invalidRecovery = new AppError(401, 'RECOVERY_INVALID', '恢复密钥无效或已更换。');
  return transaction(pool, async (client) => {
    const { rows: [row] } = await client.query<MeetingRow & ClockRow>(
      `select *, ${clock} as server_now from meetings where id = $1 for update`,
      [meetingId],
    );
    if (!row) throw invalidRecovery;
    const { server_now: now, ...meeting } = row;
    const storedHash = Buffer.from(meeting.recovery_hash);
    if (!timingSafeEqual(storedHash, suppliedHash)) {
      if (!attempt || !meeting.recovery_retry_expires_at || meeting.recovery_retry_expires_at.getTime() <= now
          || !timingSafeEqual(storedHash, Buffer.from(replacementHash))) throw invalidRecovery;
      const grant = await findGrant(client, meetingId, token);
      if (grant?.role !== 'owner') throw invalidRecovery;
      return { meetingId, token, recoveryKey: replacementKey, snapshot: state(meeting, grant, now) };
    }
    await client.query(
      `update meetings set recovery_hash = $2,
       recovery_retry_expires_at = case when $3::boolean then clock_timestamp() + interval '5 minutes' end,
       updated_at = clock_timestamp() where id = $1`,
      [meetingId, replacementHash, Boolean(attempt)],
    );
    await client.query('update grants set revoked_at = clock_timestamp() where meeting_id = $1 and revoked_at is null', [meetingId]);
    await client.query(
      'update invitations set revoked_at = clock_timestamp() where meeting_id = $1 and used_at is null and revoked_at is null',
      [meetingId],
    );
    const { grant } = await newGrant(client, meetingId, 'owner', null, null, token);
    return { meetingId, token, recoveryKey: replacementKey, snapshot: state(meeting, grant, now) };
  });
}

export async function readSnapshot(pool: Pool, meetingId: string, token: string): Promise<Snapshot> {
  const snapshot = (await readSnapshots(pool, meetingId, [token])).get(token);
  if (!snapshot) throw accessRequired();
  return snapshot;
}

export async function readSnapshots(pool: Pool, meetingId: string, tokens: string[]): Promise<Map<string, Snapshot>> {
  if (!tokens.length) return new Map();
  type OpenVoteProjection = {
    id: string;
    title: string;
    roundNumber: number;
    participants: string[];
    participantIds?: string[] | null;
    latestRound: Vote['rounds'][number];
  };
  type SnapshotRow = Omit<StateRow, 'draft' | 'timers' | 'published' | 'published_speaker_list' | 'published_vote' | 'published_file' | 'speaker_lists' | 'files'> & {
    draft: Timer | null;
    timers: StandaloneTimer[] | null;
    published: Timer | null;
    published_speaker_list: SpeakerList | null;
    published_vote: VoteFrame | null;
    published_file: PublishedFile | null;
    speaker_lists: SpeakerList[] | null;
    files: MeetingFile[] | null;
    open_vote: OpenVoteProjection | null;
    grants: (Grant & { token_hash: string })[];
  } & ClockRow;
  const requested = new Map(tokens.map((token) => [digest(token), token]));
  // 按订阅者角色条件投影列；仅存在 voter 且无控台订阅时用 LATERAL 提取未封存电子表决当前轮，避免拉取历史 votes。
  const { rows: [row] } = await pool.query<SnapshotRow>(
    `select m.id, m.title, m.revision, m.publication_revision, m.archived_at,
       case when authorized.needs_control then m.draft end as draft,
       case when authorized.needs_control then m.timers end as timers,
       case when authorized.needs_control then m.roster_revision else 0 end as roster_revision,
       case when authorized.needs_control then m.speaker_lists end as speaker_lists,
       case when authorized.needs_control then m.files end as files,
       case when authorized.needs_control then m.votes else '[]'::jsonb end as votes,
       case when authorized.needs_stage then m.published end as published,
       case when authorized.needs_stage then m.published_speaker_list end as published_speaker_list,
       case when authorized.needs_stage then m.published_vote end as published_vote,
       case when authorized.needs_stage then m.published_file end as published_file,
       case when authorized.needs_seats then m.seats else '[]'::jsonb end as seats,
       open_vote.open_vote,
       authorized.grants, ${clock} as server_now
     from meetings m
     cross join lateral (
       select json_agg(g) as grants,
         coalesce(bool_or(g.role in ('owner', 'editor')), false) as needs_control,
         coalesce(bool_or(g.role <> 'voter'), false) as needs_stage,
         coalesce(bool_or(g.role <> 'voter' or g.seat_id is not null), false) as needs_seats,
         coalesce(bool_or(g.role = 'voter'), false)
           and not coalesce(bool_or(g.role in ('owner', 'editor')), false) as needs_open_vote
       from (
         select id, role, seat_id, seat_name, token_hash from grants
         where meeting_id = m.id and token_hash = any($2::text[]) and revoked_at is null
       ) g
     ) authorized
     left join lateral (
       select jsonb_build_object(
         'id', candidate.vote->'id',
         'title', candidate.vote->'title',
         'roundNumber', jsonb_array_length(candidate.vote->'rounds'),
         'participants', candidate.vote->'participants',
         'participantIds', candidate.vote->'participantIds',
         'latestRound', candidate.vote->'rounds'->-1
       ) as open_vote
       from jsonb_array_elements(
         case when authorized.needs_open_vote and jsonb_typeof(m.votes) = 'array' then m.votes else '[]'::jsonb end
       ) with ordinality as candidate(vote, ord)
       where candidate.vote->>'method' = 'electronic'
         and jsonb_typeof(candidate.vote->'rounds') = 'array'
         and jsonb_array_length(candidate.vote->'rounds') > 0
         and candidate.vote->'rounds'->-1->'closed' = 'false'::jsonb
       order by candidate.ord
       limit 1
     ) open_vote on true
     where m.id = $1 and authorized.grants is not null`,
    [meetingId, [...requested.keys()]],
  );
  if (!row) return new Map();
  // 预计算会议级公共视图与电子表决索引，避免对 N 个订阅者重复执行 O(N^2) 席位与选票查找。
  const needsControl = row.grants.some((grant) => grant.role === 'owner' || grant.role === 'editor');
  const needsStage = row.grants.some((grant) => grant.role !== 'voter');
  const hasVoter = row.grants.some((grant) => grant.role === 'voter');
  const needsSeatById = row.grants.some((grant) => grant.role === 'voter' && grant.seat_id);
  const seats = row.seats.length ? normalizeSeats(row.seats) : [];
  const seatById = needsSeatById
    ? new Map(seats.filter((seat) => seat.id).map((seat) => [seat.id, seat]))
    : null;
  const archive = row.archived_at ? { archivedAt: row.archived_at.getTime() } : {};
  const attendance = needsStage ? getAttendance(seats) : undefined;
  const voteSummaries = needsControl ? summarizeVotes(row.votes) : undefined;
  let openVote: OpenVoteProjection | undefined;
  if (hasVoter) {
    if (needsControl) {
      const matched = row.votes.find((vote) => vote.method === 'electronic' && vote.rounds.at(-1)?.closed === false);
      const latestRound = matched?.rounds.at(-1);
      if (matched && latestRound) {
        openVote = {
          id: matched.id,
          title: matched.title,
          roundNumber: matched.rounds.length,
          participants: matched.participants,
          participantIds: matched.participantIds,
          latestRound,
        };
      }
    } else if (row.open_vote) {
      openVote = row.open_vote;
    }
  }
  const openRound = openVote?.latestRound;
  const bySeatId = new Map<string, number>();
  const bySeatName = new Map<string, number>();
  if (openVote && openRound) {
    const participants = openRound.participants ?? openVote.participants ?? [];
    const participantIds = openRound.participants ? openRound.participantIds : openVote.participantIds;
    if (participantIds?.length === participants.length) {
      participantIds.forEach((seatId, index) => bySeatId.set(seatId, index));
    }
    participants.forEach((name, index) => bySeatName.set(name, index));
  }

  const normalizedTimers = needsControl ? normalizeTimers(row.timers, row.draft!) : undefined;
  return new Map<string, Snapshot>(row.grants.map((grant) => {
    const token = requested.get(grant.token_hash)!;
    if (grant.role === 'voter') {
      const seat = (grant.seat_id ? seatById?.get(grant.seat_id)?.name : undefined) ?? grant.seat_name ?? '';
      let activeBallot: SeatBallot | null = null;
      if (openVote && openRound) {
        const index = grant.seat_id && bySeatId.size > 0
          ? bySeatId.get(grant.seat_id)
          : bySeatName.get(seat);
        if (index !== undefined) {
          activeBallot = {
            voteId: openVote.id,
            title: openVote.title,
            round: openVote.roundNumber,
            ballot: openRound.ballots[index] ?? null,
            version: openRound.versions?.[index] ?? 0,
            ...(openRound.participantStatuses?.[index] === 'voting' ? { canAbstain: false as const } : {}),
          };
        }
      }
      return [token, {
        meetingId: row.id, title: row.title, serverNow: row.server_now, revision: row.revision,
        role: 'voter', grantId: grant.id, seat, ...(grant.seat_id ? { seatId: grant.seat_id } : {}),
        activeBallot, ...archive,
      }];
    }
    const base = {
      meetingId: row.id,
      title: row.title,
      serverNow: row.server_now,
      published: row.published,
      ...(row.published_speaker_list ? { publishedSpeakerList: row.published_speaker_list } : {}),
      ...(row.published_vote ? { publishedVote: row.published_vote } : {}),
      ...(row.published_file ? { publishedFile: row.published_file } : {}),
      ...(attendance ? { attendance } : {}),
    };
    if (grant.role === 'projector') {
      return [token, { ...base, role: 'projector', revision: row.publication_revision }];
    }
    return [token, {
      ...base, ...archive, role: grant.role, grantId: grant.id, revision: row.revision, draft: row.draft!,
      timers: normalizedTimers!,
      seats, rosterRevision: row.roster_revision,
      speakerLists: row.speaker_lists!, votes: voteSummaries!, files: row.files ?? [],
    }];
  }));
}

async function readVote(pool: Pool, meetingId: string, token: string, voteId: string) {
  const { rows: [row] } = await pool.query<{ role: Role; title: string; vote: Vote | null }>(
    `select g.role, m.title, matching.vote
     from meetings m
     join grants g on g.meeting_id = m.id
     left join lateral (
       select candidate.vote from jsonb_array_elements(m.votes) as candidate(vote)
       where g.role in ('owner', 'editor') and candidate.vote->>'id' = $3
     ) matching on true
     where m.id = $1 and g.token_hash = $2 and g.revoked_at is null`,
    [meetingId, digest(token), voteId],
  );
  if (!row) throw accessRequired();
  if (row.role !== 'owner' && row.role !== 'editor') throw new AppError(403, 'FORBIDDEN', '此设备没有查看逐席记录的权限。');
  if (!row.vote) throw new AppError(404, 'VOTE_NOT_FOUND', '未找到此表决。');
  return { title: row.title, vote: row.vote };
}

export async function readVoteRound(pool: Pool, meetingId: string, token: string, voteId: string, round: number) {
  const { vote } = await readVote(pool, meetingId, token, voteId);
  return getVoteFrame(vote, round);
}

export async function readRoundRecord(pool: Pool, meetingId: string, token: string, voteId: string, round: number) {
  const { title, vote } = await readVote(pool, meetingId, token, voteId);
  return { title, round: recordedRound(vote, round) };
}

export async function readMeetingRecord(pool: Pool, meetingId: string, token: string): Promise<MeetingRecord> {
  type RecordRow = Pick<MeetingRow, 'title' | 'archived_at' | 'revision' | 'seats' | 'speaker_lists' | 'votes' | 'files'>
    & ClockRow & { role: Role };
  const { rows: [row] } = await pool.query<RecordRow>(
    `select g.role, m.title, m.archived_at, m.revision, ${clock} as server_now,
       case when g.role = 'owner' then m.seats end as seats,
       case when g.role = 'owner' then m.speaker_lists end as speaker_lists,
       case when g.role = 'owner' then m.votes end as votes,
       case when g.role = 'owner' then m.files end as files
     from meetings m join grants g on g.meeting_id = m.id
     where m.id = $1 and g.token_hash = $2 and g.revoked_at is null`,
    [meetingId, digest(token)],
  );
  if (!row) throw accessRequired();
  if (row.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以导出完整会议记录。');
  return {
    title: row.title, revision: row.revision, exportedAt: row.server_now, archivedAt: row.archived_at?.getTime(),
    seats: normalizeSeats(row.seats), speakerLists: row.speaker_lists, rounds: sealedRounds(row.votes), files: row.files ?? [],
  };
}

function inviteDetails(row: InviteRow, seats: Seat[]): InvitationDetails {
  const details = { id: row.id, expiresAt: row.expires_at.getTime() };
  if (row.role === 'voter') {
    return {
      ...details,
      role: row.role,
      seat: resolveSeatName(seats, row.seat_id, row.seat_name),
      ...(row.seat_id ? { seatId: row.seat_id } : {}),
    };
  }
  return { ...details, role: row.role };
}

async function issueInvite(client: PoolClient, meeting: MeetingRow, invitation: InvitationRequest) {
  if (meeting.archived_at) throw archivedMeeting();
  const seats = normalizeSeats(meeting.seats);
  const token = formatScopedInviteToken(meeting.id, newSecret());
  let seatId: string | null = null;
  let seatName: string | null = null;
  if (invitation.role === 'voter') {
    const seat = findSeat(seats, invitation);
    if (!seat) throw new AppError(404, 'SEAT_NOT_FOUND', '未找到此席位。');
    seatId = seat.id;
    seatName = seat.name;
    await client.query(
      `update invitations set revoked_at = clock_timestamp()
       where meeting_id = $1 and role = 'voter'
         and (seat_id = $2 or (seat_id is null and seat_name = $3))
         and used_at is null and revoked_at is null`,
      [meeting.id, seatId, seatName],
    );
  }
  const { rows: [row] } = await client.query<InviteRow>(
    `insert into invitations (token_hash, meeting_id, role, expires_at, seat_id, seat_name)
     values ($1, $2, $3, clock_timestamp() + interval '1 hour', $4, $5)
     returning id, role, seat_id, seat_name, expires_at`,
    [digest(token), meeting.id, invitation.role, seatId, seatName],
  );
  await client.query('update meetings set updated_at = clock_timestamp() where id = $1', [meeting.id]);
  return { ...inviteDetails(row!, seats), token };
}

export async function createInvite(pool: Pool, meetingId: string, grantToken: string, invitation: InvitationRequest) {
  return transaction(pool, async (client) => {
    const locked = await lockMeetingWithGrant(client, meetingId, grantToken);
    if (!locked) throw accessRequired();
    if (locked.grant.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
    return issueInvite(client, locked.meeting, invitation);
  });
}

export async function createBatchInvites(pool: Pool, meetingId: string, grantToken: string, input: BatchInviteRequest) {
  return transaction(pool, async (client) => {
    const locked = await lockMeetingWithGrant(client, meetingId, grantToken);
    if (!locked) throw accessRequired();
    if (locked.grant.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
    const { meeting } = locked;
    if (meeting.archived_at) throw archivedMeeting();
    const seats = normalizeSeats(meeting.seats);
    let targets: Seat[];
    if (input.scope === 'present') {
      targets = seats.filter((seat) => isPresentStatus(seat.status));
    } else if (input.scope === 'all') {
      targets = seats;
    } else {
      const selected = new Set(input.seatIds ?? []);
      targets = seats.filter((seat) => selected.has(seat.id));
    }
    let skippedJoined = 0;
    if (input.skipJoined !== false && targets.length > 0) {
      const { rows: joined } = await client.query<{ seat_id: string | null; seat_name: string | null }>(
        `select seat_id, seat_name from grants
         where meeting_id = $1 and role = 'voter' and revoked_at is null`,
        [meetingId],
      );
      const joinedIds = new Set(joined.map((item) => item.seat_id).filter((value): value is string => Boolean(value)));
      const joinedNames = new Set(joined.filter((item) => !item.seat_id && item.seat_name).map((item) => item.seat_name!));
      const filtered: Seat[] = [];
      for (const seat of targets) {
        if (joinedIds.has(seat.id) || joinedNames.has(seat.name)) skippedJoined += 1;
        else filtered.push(seat);
      }
      targets = filtered;
    }
    if (targets.length === 0) {
      return { invitations: [], skippedJoined };
    }

    const seatIds = targets.map((seat) => seat.id);
    const seatNames = targets.map((seat) => seat.name);
    const tokens = targets.map(() => formatScopedInviteToken(meetingId, newSecret()));
    const tokenHashes = tokens.map((token) => digest(token));
    const tokenBySeatId = new Map(targets.map((seat, index) => [seat.id, tokens[index]!]));

    await client.query(
      `update invitations set revoked_at = clock_timestamp()
       where meeting_id = $1 and role = 'voter'
         and used_at is null and revoked_at is null
         and (seat_id = any($2::uuid[]) or (seat_id is null and seat_name = any($3::text[])))`,
      [meetingId, seatIds, seatNames],
    );
    const { rows } = await client.query<InviteRow>(
      `insert into invitations (token_hash, meeting_id, role, expires_at, seat_id, seat_name)
       select item.token_hash, $1, 'voter', clock_timestamp() + interval '1 hour', item.seat_id, item.seat_name
       from unnest($2::text[], $3::uuid[], $4::text[]) as item(token_hash, seat_id, seat_name)
       returning id, role, seat_id, seat_name, expires_at`,
      [meetingId, tokenHashes, seatIds, seatNames],
    );
    await client.query('update meetings set updated_at = clock_timestamp() where id = $1', [meetingId]);

    const rowBySeatId = new Map(rows.map((row) => [row.seat_id!, row]));
    const invitations = targets.map((seat) => ({
      ...inviteDetails(rowBySeatId.get(seat.id)!, seats),
      token: tokenBySeatId.get(seat.id)!,
    }));
    return { invitations, skippedJoined };
  });
}

export async function listInvites(pool: Pool, meetingId: string, grantToken: string) {
  type InviteJson = { id: string; role: InvitationRequest['role']; seat_id: string | null; seat_name: string | null; expires_at: string };
  type Row = { role: Role; seats: Seat[] | null; invites: InviteJson[] };
  const { rows: [row] } = await pool.query<Row>(
    `select g.role,
       case when g.role = 'owner' then m.seats end as seats,
       coalesce(inv.items, '[]'::json) as invites
     from meetings m
     join grants g on g.meeting_id = m.id
     left join lateral (
       select json_agg(sub order by sub.expires_at desc, sub.id) as items
       from (
         select i.id, i.role, i.seat_id, i.seat_name, i.expires_at
         from invitations i
         where g.role = 'owner'
           and i.meeting_id = m.id
           and i.used_at is null
           and i.revoked_at is null
           and i.expires_at > clock_timestamp()
       ) sub
     ) inv on true
     where m.id = $1 and g.token_hash = $2 and g.revoked_at is null`,
    [meetingId, digest(grantToken)],
  );
  if (!row) throw accessRequired();
  if (row.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
  const seatNameById = buildSeatNameMap(row.seats);
  return row.invites.map((invite): InvitationDetails => {
    const details = { id: invite.id, expiresAt: new Date(invite.expires_at).getTime() };
    if (invite.role === 'voter') {
      return {
        ...details,
        role: invite.role,
        seat: (invite.seat_id ? seatNameById.get(invite.seat_id) : undefined) ?? invite.seat_name ?? '',
        ...(invite.seat_id ? { seatId: invite.seat_id } : {}),
      };
    }
    return { ...details, role: invite.role };
  });
}

export async function changeInvite(pool: Pool, meetingId: string, grantToken: string, inviteId: string, reissue: boolean) {
  return transaction(pool, async (client) => {
    const locked = await lockMeetingWithGrant(client, meetingId, grantToken);
    if (!locked) throw accessRequired();
    if (locked.grant.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
    const { meeting } = locked;
    const { rows: [row] } = await client.query<InviteRow>(
      `update invitations set revoked_at = clock_timestamp()
       where meeting_id = $1 and id = $2 and used_at is null and revoked_at is null and expires_at > clock_timestamp()
       returning id, role, seat_id, seat_name, expires_at`,
      [meetingId, inviteId],
    );
    if (!row) throw new AppError(409, 'INVITE_UNAVAILABLE', '此邀请已使用、已过期或已撤销。');
    if (reissue) {
      const request: InvitationRequest = row.role === 'voter'
        ? (row.seat_id ? { role: 'voter', seatId: row.seat_id } : { role: 'voter', seat: row.seat_name! })
        : { role: row.role };
      return issueInvite(client, meeting, request);
    }
    await client.query('update meetings set updated_at = clock_timestamp() where id = $1', [meetingId]);
  });
}

export async function redeemInvite(pool: Pool, token: string, attempt?: string) {
  const hash = digest(token);
  const attemptHash = attempt ? digest(attempt) : null;
  // The same link and browser attempt can reconstruct the grant without storing either secret.
  const grantToken = attempt ? createHmac('sha256', token).update(`console-lite:invite-grant:${attempt}`).digest('base64url') : undefined;
  const invalidInvite = new AppError(404, 'INVITE_INVALID', '邀请已过期、已使用或已撤销。');
  return transaction(pool, async (client) => {
    const { rows: [locator] } = await client.query<{ meeting_id: string }>(
      'select meeting_id from invitations where token_hash = $1',
      [hash],
    );
    if (!locator) throw invalidInvite;
    const meetingId = locator.meeting_id;
    const meeting = await lockMeeting(client, meetingId);
    if (!meeting) throw invalidInvite;
    const seats = normalizeSeats(meeting.seats);
    const { rows: [invitation] } = await client.query<{ role: Role; seat_id: string | null; seat_name: string | null }>(
      `update invitations set used_at = clock_timestamp(), redemption_hash = $2 where token_hash = $1
       and used_at is null and revoked_at is null and expires_at > clock_timestamp()
       returning role, seat_id, seat_name`,
      [hash, attemptHash],
    );
    if (!invitation) {
      if (!grantToken) throw invalidInvite;
      const { rows: [grantRow] } = await client.query<Grant & ClockRow>(
        `select g.id, g.role, g.seat_id, g.seat_name, ${clock} as server_now
         from grants g join invitations i on i.meeting_id = g.meeting_id
         where i.token_hash = $1 and i.redemption_hash = $2 and i.revoked_at is null
           and i.used_at > clock_timestamp() - interval '5 minutes'
           and g.token_hash = $3 and g.revoked_at is null`,
        [hash, attemptHash, digest(grantToken)],
      );
      if (!grantRow) throw invalidInvite;
      const { server_now, ...grant } = grantRow;
      return { meetingId, token: grantToken, snapshot: state(meeting, grant, server_now) };
    }
    let seatId: string | null = null;
    let seatName: string | null = null;
    if (invitation.role === 'voter') {
      const seat = findSeat(seats, { seatId: invitation.seat_id ?? undefined, seat: invitation.seat_name ?? undefined });
      if (!seat) throw invalidInvite;
      seatId = seat.id;
      seatName = seat.name;
      await client.query(
        `update grants set revoked_at = clock_timestamp()
         where meeting_id = $1 and role = 'voter'
           and (seat_id = $2 or (seat_id is null and seat_name = $3))
           and revoked_at is null`,
        [meetingId, seatId, seatName],
      );
    }
    const issued = await newGrant(client, meetingId, invitation.role, seatId, seatName, grantToken);
    const { rows: [updated] } = await client.query<ClockRow>(
      `update meetings set updated_at = clock_timestamp() where id = $1 returning ${clock} as server_now`,
      [meetingId],
    );
    return { meetingId, token: issued.token, snapshot: state(meeting, issued.grant, updated!.server_now) };
  });
}

export async function listDevices(pool: Pool, meetingId: string, token: string) {
  type DeviceJson = { id: string; role: Role; seat_id: string | null; seat_name: string | null; created_at: string };
  type Row = { own_id: string; role: Role; seats: Seat[] | null; devices: DeviceJson[] };
  const { rows: [row] } = await pool.query<Row>(
    `select g.id as own_id, g.role,
       case when g.role = 'owner' then m.seats end as seats,
       coalesce(dev.items, '[]'::json) as devices
     from meetings m
     join grants g on g.meeting_id = m.id
     left join lateral (
       select json_agg(sub order by sub.created_at, sub.id) as items
       from (
         select d.id, d.role, d.seat_id, d.seat_name, d.created_at
         from grants d
         where g.role = 'owner'
           and d.meeting_id = m.id
           and d.revoked_at is null
       ) sub
     ) dev on true
     where m.id = $1 and g.token_hash = $2 and g.revoked_at is null`,
    [meetingId, digest(token)],
  );
  if (!row) throw accessRequired();
  if (row.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
  const seatNameById = buildSeatNameMap(row.seats);
  return row.devices.map(({ id, role, seat_id, seat_name, created_at }) => {
    const resolved = role === 'voter'
      ? ((seat_id ? seatNameById.get(seat_id) : undefined) ?? seat_name ?? '')
      : null;
    return {
      id,
      role,
      ...(resolved ? { seat: resolved } : {}),
      ...(seat_id ? { seatId: seat_id } : {}),
      createdAt: new Date(created_at).getTime(),
      current: id === row.own_id,
    };
  });
}

export async function revokeDevice(pool: Pool, meetingId: string, token: string, grantId: string) {
  await transaction(pool, async (client) => {
    const locked = await lockMeetingWithGrant(client, meetingId, token);
    if (!locked) throw accessRequired();
    if (locked.grant.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
    const result = await client.query(
      'update grants set revoked_at = coalesce(revoked_at, clock_timestamp()) where meeting_id = $1 and id = $2',
      [meetingId, grantId],
    );
    if (!result.rowCount) throw new AppError(404, 'DEVICE_NOT_FOUND', '未找到此设备。');
    await client.query('update meetings set updated_at = clock_timestamp() where id = $1', [meetingId]);
  });
}

export async function executeCommand(pool: Pool, meetingId: string, token: string, request: CommandRequest) {
  return transaction(pool, async (client) => {
    const locked = await lockMeetingWithGrant(client, meetingId, token);
    if (!locked) throw accessRequired();
    const { meeting, grant, serverNow: now } = locked;
    if (grant.role === 'projector') throw new AppError(403, 'FORBIDDEN', '投影设备只能读取已发布的内容。');
    const { command } = request;
    if ((grant.role === 'voter') !== (command.type === 'votes.cast')) {
      throw new AppError(403, 'FORBIDDEN', '仅对应席位的终端可以提交电子选票。');
    }
    const changesLifecycle = command.type === 'meeting.archive' || command.type === 'meeting.reopen';
    if (changesLifecycle && grant.role !== 'owner') {
      throw new AppError(403, 'FORBIDDEN', '只有管理设备可以封存或重新开放会议。');
    }

    const storedRequest = request.expectedBallotVersion === undefined
      ? request.command
      : { ...request.command, expectedBallotVersion: request.expectedBallotVersion };
    const { rows: [previous] } = await client.query<{ same_request: boolean; result: Snapshot; server_now: number }>(
      `select grant_id = $3 and expected_revision = $4 and request = $5::jsonb as same_request, result, ${clock} as server_now
       from commands where meeting_id = $1 and id = $2`,
      [meetingId, request.commandId, grant.id, request.expectedRevision, storedRequest],
    );
    if (previous) {
      if (!previous.same_request) throw new AppError(409, 'COMMAND_ID_REUSED', '此指令编号已被使用。');
      const result = previous.result;
      const serverNow = previous.server_now;
      if (result.role !== 'owner' && result.role !== 'editor') return { ...result, serverNow };
      return {
        ...result,
        timers: normalizeTimers(result.timers, result.draft),
        seats: result.seats ?? [], rosterRevision: result.rosterRevision ?? 0,
        speakerLists: result.speakerLists ?? [], votes: result.votes ?? [], files: result.files ?? [], serverNow,
      };
    }
    if (meeting.archived_at && command.type !== 'meeting.reopen') throw archivedMeeting();
    const editsRoster = command.type === 'seats.replace';
    if (editsRoster && command.rosterRevision !== meeting.roster_revision) {
      throw new AppError(409, 'STALE_ROSTER', '席位名单已更新，请载入最新名单后再保存。');
    }
    const closesElectronic = command.type === 'votes.close'
      && meeting.votes.some((vote) =>
        vote.id === command.voteId
        && vote.method === 'electronic'
        && vote.rounds.length === command.round
        && vote.rounds.at(-1)?.closed === false);
    if (command.type !== 'votes.cast' && !editsRoster && meeting.revision !== request.expectedRevision
        && (!closesElectronic || request.expectedRevision > meeting.revision)) {
      throw new AppError(409, 'STALE_REVISION', '会议已更新，请同步后重试。');
    }

    let snapshot;
    if (changesLifecycle) snapshot = await recordLifecycle(client, meeting, grant, command.type === 'meeting.archive', now);
    else if (command.type === 'votes.cast') {
      const expectedBallotVersion = request.expectedBallotVersion ?? request.expectedRevision;
      snapshot = await recordSeatBallot(client, meeting, grant, command, expectedBallotVersion, now);
    } else snapshot = await recordControlCommand(client, meeting, grant, request, now);
    await client.query(
      `insert into commands (meeting_id, id, grant_id, expected_revision, request, result)
       values ($1, $2, $3, $4, $5, $6)`,
      [meetingId, request.commandId, grant.id, request.expectedRevision, storedRequest, snapshot],
    );
    return snapshot;
  });
}

function archivedMeeting() {
  return new AppError(409, 'MEETING_ARCHIVED', '会议已封存，只有管理员可以重新开放。');
}

async function recordLifecycle(client: PoolClient, meeting: MeetingRow, grant: Grant, archive: boolean, now: number) {
  if (archive && meeting.votes.some((vote) => vote.rounds.at(-1)?.closed === false)) {
    throw new AppError(409, 'MEETING_VOTE_OPEN', '还有未结束的表决，请先结束本轮。');
  }
  if (!archive && !meeting.archived_at) throw new AppError(409, 'MEETING_ALREADY_OPEN', '会议已经开放。');
  const draft = archive ? pauseTimer(meeting.draft, now) : meeting.draft;
  const timers = archive ? pauseAllTimers(normalizeTimers(meeting.timers, meeting.draft), now) : normalizeTimers(meeting.timers, meeting.draft);
  const published = archive && meeting.published ? pauseTimer(meeting.published, now) : meeting.published;
  const speakerLists = archive ? pauseAllSpeakerLists(meeting.speaker_lists, now) : meeting.speaker_lists;
  let publishedSpeakerList = meeting.published_speaker_list;
  if (archive && publishedSpeakerList) {
    const speech = pauseSpeech(publishedSpeakerList.speech, now);
    if (speech !== publishedSpeakerList.speech) publishedSpeakerList = { ...publishedSpeakerList, speech };
  }
  const publicationChanged = published !== meeting.published || publishedSpeakerList !== meeting.published_speaker_list;
  const next = {
    ...meeting, draft, timers, published, speaker_lists: speakerLists, published_speaker_list: publishedSpeakerList,
    archived_at: archive ? new Date(now) : null,
    revision: meeting.revision + 1, publication_revision: meeting.publication_revision + Number(publicationChanged),
  };
  await client.query(
    `update meetings set archived_at = $2, draft = $3, timers = $4, published = $5, revision = $6, publication_revision = $7,
      speaker_lists = $8, published_speaker_list = $9, updated_at = clock_timestamp() where id = $1`,
    [meeting.id, next.archived_at, draft, JSON.stringify(timers), published, next.revision, next.publication_revision,
      JSON.stringify(speakerLists), publishedSpeakerList],
  );
  if (archive) {
    await client.query(
      'update invitations set revoked_at = $2 where meeting_id = $1 and used_at is null and revoked_at is null',
      [meeting.id, next.archived_at],
    );
  }
  return state(next, grant, now);
}

async function recordSeatBallot(
  client: PoolClient, meeting: MeetingRow, grant: Grant,
  command: Extract<CommandRequest['command'], { type: 'votes.cast' }>, expectedVersion: number, now: number,
) {
  const seatName = resolveSeatName(normalizeSeats(meeting.seats), grant.seat_id, grant.seat_name);
  const votes = castVote(meeting.votes, command, grant.seat_id, seatName, expectedVersion);
  if (votes === meeting.votes) return state(meeting, grant, now);
  const shown = meeting.published_vote;
  const publishedVote = shown?.voteId === command.voteId && shown.round === command.round
    ? getVoteFrame(getVote(votes, command.voteId), command.round) : shown;
  await client.query(
    `update meetings set revision = revision + 1, votes = $2, published_vote = $3,
     publication_revision = publication_revision + $4, updated_at = clock_timestamp() where id = $1`,
    [meeting.id, JSON.stringify(votes), publishedVote, Number(publishedVote !== shown)],
  );
  return state({ ...meeting, revision: meeting.revision + 1, votes, published_vote: publishedVote }, grant, now);
}

async function recordControlCommand(client: PoolClient, meeting: MeetingRow, grant: Grant, request: CommandRequest, now: number) {
  const current = state(meeting, grant, now);
  if (current.role !== 'owner' && current.role !== 'editor') throw new Error('Only control devices can run this command.');
  const { votes, ...next } = applyCommand({ ...current, votes: meeting.votes }, request, now);
  const seatsUnchanged = next.seats === current.seats;
  const attendanceChanged = !seatsUnchanged && (
    current.attendance?.seatCount !== next.attendance?.seatCount
    || current.attendance?.presentCount !== next.attendance?.presentCount
    || current.attendance?.votingCount !== next.attendance?.votingCount
  );
  const publishedChanged = current.published !== next.published;
  const publishedSpeakerListChanged = current.publishedSpeakerList !== next.publishedSpeakerList;
  const publishedVoteChanged = current.publishedVote !== next.publishedVote;
  const publishedFileChanged = current.publishedFile !== next.publishedFile;
  const publishes = attendanceChanged || publishedChanged
    || publishedSpeakerListChanged || publishedVoteChanged || publishedFileChanged
    || request.command.type === 'projection.publish' || request.command.type === 'projection.clear';
  const draftUnchanged = sameTimer(current.draft, next.draft);
  const timersUnchanged = Array.isArray(meeting.timers) && meeting.timers.length > 0 && sameTimers(current.timers, next.timers);
  const speakerListsUnchanged = next.speakerLists === current.speakerLists;
  const votesUnchanged = votes === meeting.votes;
  const filesUnchanged = next.files === current.files;
  // 跳过未变更列的序列化与 TOAST/WAL 覆写；可空发布列用布尔守卫避免误保留旧值。
  await client.query(
    `update meetings set
       revision = $2,
       draft = coalesce($3::jsonb, draft),
       timers = coalesce($4::jsonb, timers),
       published = case when $5::boolean then $6::jsonb else published end,
       publication_revision = publication_revision + $7,
       seats = coalesce($8::jsonb, seats),
       roster_revision = $9,
       speaker_lists = coalesce($10::jsonb, speaker_lists),
       published_speaker_list = case when $11::boolean then $12::jsonb else published_speaker_list end,
       votes = coalesce($13::jsonb, votes),
       published_vote = case when $14::boolean then $15::jsonb else published_vote end,
       files = coalesce($16::jsonb, files),
       published_file = case when $17::boolean then $18::jsonb else published_file end,
       updated_at = clock_timestamp()
     where id = $1`,
    [
      meeting.id,
      next.revision,
      draftUnchanged ? null : JSON.stringify(next.draft),
      timersUnchanged ? null : JSON.stringify(next.timers),
      publishedChanged,
      publishedChanged && next.published ? JSON.stringify(next.published) : null,
      Number(publishes),
      seatsUnchanged ? null : JSON.stringify(next.seats),
      next.rosterRevision,
      speakerListsUnchanged ? null : JSON.stringify(next.speakerLists),
      publishedSpeakerListChanged,
      publishedSpeakerListChanged && next.publishedSpeakerList ? JSON.stringify(next.publishedSpeakerList) : null,
      votesUnchanged ? null : JSON.stringify(votes),
      publishedVoteChanged,
      publishedVoteChanged && next.publishedVote ? JSON.stringify(next.publishedVote) : null,
      filesUnchanged ? null : JSON.stringify(next.files),
      publishedFileChanged,
      publishedFileChanged && next.publishedFile ? JSON.stringify(next.publishedFile) : null,
    ],
  );
  if (request.command.type === 'files.delete') {
    await client.query('delete from meeting_files where meeting_id = $1 and id = $2', [meeting.id, request.command.fileId]);
  }
  if (request.command.type === 'seats.replace') {
    const retainedIds = new Set(next.seats.map(({ id }) => id));
    const retainedNames = new Set(next.seats.map(({ name }) => name));
    const previousSeats = current.seats;
    const removedIds = previousSeats.filter((seat) => seat.id && !retainedIds.has(seat.id)).map((seat) => seat.id);
    const removedNames = previousSeats.filter((seat) => !retainedNames.has(seat.name)).map((seat) => seat.name);
    if (removedIds.length || removedNames.length) {
      await client.query(
        `update grants set revoked_at = clock_timestamp()
         where meeting_id = $1 and role = 'voter' and revoked_at is null
           and ((seat_id is not null and seat_id = any($2::uuid[])) or (seat_id is null and seat_name = any($3::text[])))`,
        [meeting.id, removedIds, removedNames],
      );
      await client.query(
        `update invitations set revoked_at = clock_timestamp()
         where meeting_id = $1 and role = 'voter' and used_at is null and revoked_at is null
           and ((seat_id is not null and seat_id = any($2::uuid[])) or (seat_id is null and seat_name = any($3::text[])))`,
        [meeting.id, removedIds, removedNames],
      );
    }
  }
  if (request.command.type === 'seats.rename' && next.seats !== current.seats) {
    await client.query(
      `update grants set seat_name = $3
       where meeting_id = $1 and role = 'voter' and seat_id = $2 and revoked_at is null`,
      [meeting.id, request.command.seatId, request.command.name],
    );
    await client.query(
      `update invitations set seat_name = $3
       where meeting_id = $1 and role = 'voter' and seat_id = $2 and used_at is null and revoked_at is null`,
      [meeting.id, request.command.seatId, request.command.name],
    );
  }
  return { ...next, votes: votes === meeting.votes ? current.votes : summarizeVotes(votes) };
}

export async function assertCanUpload(
  pool: Pool,
  meetingId: string,
  token: string,
  options?: { fileId?: string; contentType?: string; declaredSizeBytes?: number },
): Promise<void> {
  const { rows: [row] } = await pool.query<{
    role: Role;
    archived_at: Date | null;
    files: MeetingFile[] | null;
  }>(
    `select g.role, m.archived_at,
       case when g.role in ('owner', 'editor') then m.files end as files
     from meetings m
     join grants g on g.meeting_id = m.id
     where m.id = $1 and g.token_hash = $2 and g.revoked_at is null`,
    [meetingId, digest(token)],
  );
  if (!row) throw accessRequired();
  if (row.role !== 'owner' && row.role !== 'editor') {
    throw new AppError(403, 'FORBIDDEN', '此设备没有上传资料的权限。');
  }
  if (row.archived_at) throw archivedMeeting();
  if (!options) return;
  const check = options.contentType !== undefined ? normalizeUploadMimeType(options.contentType) : null;
  const existing = row.files ?? [];
  const added = typeof options.declaredSizeBytes === 'number' && Number.isFinite(options.declaredSizeBytes) && options.declaredSizeBytes > 0
    ? options.declaredSizeBytes
    : 0;
  if (check && options.declaredSizeBytes !== undefined && options.declaredSizeBytes > check.maxBytes) {
    throw new AppError(
      413,
      'FILE_TOO_LARGE',
      check.kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。',
    );
  }
  if (options.fileId) {
    const target = existing.find((item) => item.id === options.fileId);
    if (!target) throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
    if (check && target.kind !== check.kind) {
      throw new AppError(400, 'FILE_KIND_MISMATCH', '原地替换资料时必须上传相同类型的文件。');
    }
    const otherBytes = existing.reduce((sum, item) => sum + (item.id === options.fileId ? 0 : item.sizeBytes), 0);
    if (otherBytes + added > maxMeetingFileBytes) {
      throw new AppError(409, 'FILE_LIMIT', '会议资料总容量已达到上限。');
    }
  } else {
    const usedBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (existing.length >= maxMeetingFileCount || usedBytes + added > maxMeetingFileBytes) {
      throw new AppError(409, 'FILE_LIMIT', '会议资料数量或总容量已达到上限。');
    }
  }
}

export async function uploadMeetingFileStream(
  pool: Pool,
  meetingId: string,
  token: string,
  input: { name: string; contentType: string; pageCount?: number; declaredSizeBytes?: number; stream: AsyncIterable<Buffer | Uint8Array> },
) {
  // 先在不持有会议行锁的独立短事务内完成流式上传与校验，避免慢速客户端阻塞同场会议操作。
  const uploaded = await streamUploadToLargeObject(pool, input.stream, input.contentType, input.declaredSizeBytes);
  try {
    return await transaction(pool, async (client) => {
      const locked = await lockMeetingWithGrant(client, meetingId, token);
      if (!locked) throw accessRequired();
      const { meeting, grant, serverNow: now } = locked;
      if (grant.role !== 'owner' && grant.role !== 'editor') {
        throw new AppError(403, 'FORBIDDEN', '此设备没有上传资料的权限。');
      }
      if (meeting.archived_at) throw archivedMeeting();
      const existing = meeting.files ?? [];
      const usedBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);
      if (existing.length >= maxMeetingFileCount || usedBytes + uploaded.sizeBytes > maxMeetingFileBytes) {
        throw new AppError(409, 'FILE_LIMIT', '会议资料数量或总容量已达到上限。');
      }
      const file: MeetingFile = {
        id: randomUUID(),
        name: input.name,
        kind: uploaded.kind,
        mimeType: uploaded.mimeType,
        sizeBytes: uploaded.sizeBytes,
        pageCount: uploaded.kind === 'pdf' ? (input.pageCount ?? 1) : 1,
        version: 1,
        createdAt: now,
      };
      await client.query(
        `insert into meeting_files (id, meeting_id, name, kind, mime_type, size_bytes, page_count, version, content_oid)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9::oid)`,
        [file.id, meetingId, file.name, file.kind, file.mimeType, file.sizeBytes, file.pageCount, file.version, uploaded.oid],
      );
      const files = [...existing, file];
      const nextRevision = meeting.revision + 1;
      await client.query(
        'update meetings set files = $2, revision = $3, updated_at = clock_timestamp() where id = $1',
        [meetingId, JSON.stringify(files), nextRevision],
      );
      const snapshot = state({ ...meeting, files, revision: nextRevision }, grant, now);
      return { file, snapshot };
    });
  } catch (error) {
    await unlinkLargeObjectBestEffort(pool, uploaded.oid);
    throw error;
  }
}

export async function replaceMeetingFileStream(
  pool: Pool,
  meetingId: string,
  token: string,
  fileId: string,
  input: { contentType: string; pageCount?: number; declaredSizeBytes?: number; stream: AsyncIterable<Buffer | Uint8Array> },
) {
  const uploaded = await streamUploadToLargeObject(pool, input.stream, input.contentType, input.declaredSizeBytes);
  try {
    return await transaction(pool, async (client) => {
      const locked = await lockMeetingWithGrant(client, meetingId, token);
      if (!locked) throw accessRequired();
      const { meeting, grant, serverNow: now } = locked;
      if (grant.role !== 'owner' && grant.role !== 'editor') {
        throw new AppError(403, 'FORBIDDEN', '此设备没有更新资料的权限。');
      }
      if (meeting.archived_at) throw archivedMeeting();
      const existing = meeting.files ?? [];
      const targetIndex = existing.findIndex((item) => item.id === fileId);
      if (targetIndex < 0) throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
      const target = existing[targetIndex]!;
      if (uploaded.kind !== target.kind) {
        throw new AppError(400, 'FILE_KIND_MISMATCH', '原地替换资料时必须上传相同类型的文件。');
      }
      const otherBytes = existing.reduce((sum, item) => sum + (item.id === fileId ? 0 : item.sizeBytes), 0);
      if (otherBytes + uploaded.sizeBytes > maxMeetingFileBytes) {
        throw new AppError(409, 'FILE_LIMIT', '会议资料总容量已达到上限。');
      }
      const nextVersion = (target.version ?? 1) + 1;
      const nextPageCount = uploaded.kind === 'pdf' ? (input.pageCount ?? 1) : 1;
      const updatedFile: MeetingFile = {
        ...target,
        mimeType: uploaded.mimeType,
        sizeBytes: uploaded.sizeBytes,
        pageCount: nextPageCount,
        version: nextVersion,
      };
      // 更新 content_oid 并清空旧 bytea content；旧 content_oid 由数据库触发器自动 lo_unlink。
      await client.query(
        `update meeting_files set mime_type = $3, size_bytes = $4, page_count = $5, version = $6, content = null, content_oid = $7::oid
         where meeting_id = $1 and id = $2`,
        [meetingId, fileId, updatedFile.mimeType, updatedFile.sizeBytes, updatedFile.pageCount, nextVersion, uploaded.oid],
      );
      const files = existing.with(targetIndex, updatedFile);
      const nextRevision = meeting.revision + 1;
      let publishedFile = meeting.published_file;
      let publicationChanged = false;
      if (publishedFile?.fileId === fileId) {
        publishedFile = {
          ...publishedFile,
          mimeType: updatedFile.mimeType,
          pageCount: nextPageCount,
          page: uploaded.kind === 'pdf' ? Math.min(publishedFile.page, nextPageCount) : 1,
          version: nextVersion,
          ...(uploaded.kind === 'markdown' ? { scrollRatio: 0 } : {}),
        };
        publicationChanged = true;
      }
      const nextPubRevision = meeting.publication_revision + Number(publicationChanged);
      await client.query(
        `update meetings set files = $2, published_file = $3, revision = $4, publication_revision = $5,
         updated_at = clock_timestamp() where id = $1`,
        [meetingId, JSON.stringify(files), publishedFile, nextRevision, nextPubRevision],
      );
      const snapshot = state(
        { ...meeting, files, published_file: publishedFile, revision: nextRevision, publication_revision: nextPubRevision },
        grant,
        now,
      );
      return { file: updatedFile, snapshot };
    });
  } catch (error) {
    await unlinkLargeObjectBestEffort(pool, uploaded.oid);
    throw error;
  }
}

export async function uploadMeetingFile(
  pool: Pool,
  meetingId: string,
  token: string,
  input: { name: string; contentType: string; pageCount?: number; content: Buffer },
) {
  return uploadMeetingFileStream(pool, meetingId, token, {
    name: input.name,
    contentType: input.contentType,
    pageCount: input.pageCount,
    declaredSizeBytes: input.content.length,
    stream: (async function* () { yield input.content; })(),
  });
}

export async function replaceMeetingFile(
  pool: Pool,
  meetingId: string,
  token: string,
  fileId: string,
  input: { contentType: string; pageCount?: number; content: Buffer },
) {
  return replaceMeetingFileStream(pool, meetingId, token, fileId, {
    contentType: input.contentType,
    pageCount: input.pageCount,
    declaredSizeBytes: input.content.length,
    stream: (async function* () { yield input.content; })(),
  });
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((raw) => {
    const trimmed = raw.trim();
    const normalized = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
    return normalized === etag;
  });
}

export async function openMeetingFileContent(
  pool: Pool,
  meetingId: string,
  token: string,
  fileId: string,
  ifNoneMatch?: string,
  download = false,
): Promise<
  | { notModified: true; etag: string; name: string; mimeType: string }
  | { notModified: false; etag: string; name: string; mimeType: string; sizeBytes: number; stream: Readable }
  | { notModified: false; etag: string; name: string; mimeType: string; sizeBytes: number; content: Buffer }
> {
  const client = await pool.connect();
  let handedOffToStream = false;
  let releaseError: Error | undefined;
  try {
    await client.query('begin read only');
    const { rows: [row] } = await client.query<{
      role: Role;
      published_file: PublishedFile | null;
      name: string | null;
      mime_type: string | null;
      size_bytes: number | null;
      version: number | null;
      content_oid: string | null;
      content: Buffer | null;
    }>(
      `select g.role, m.published_file, f.name, f.mime_type, f.size_bytes, f.version, f.content_oid::text as content_oid,
         case when f.content_oid is null
                and (g.role in ('owner', 'editor')
                  or (g.role = 'projector' and not $4::boolean and m.published_file->>'fileId' = $5::text))
              then f.content end as content
       from meetings m
       join grants g on g.meeting_id = m.id
       left join meeting_files f on f.meeting_id = m.id and f.id = $3::uuid
       where m.id = $1 and g.token_hash = $2 and g.revoked_at is null`,
      [meetingId, digest(token), fileId, download, fileId],
    );
    if (!row) throw accessRequired();
    if (row.role === 'voter') throw new AppError(403, 'FORBIDDEN', '席位终端无权访问会议资料。');
    if (row.role === 'projector' && (download || row.published_file?.fileId !== fileId)) {
      throw new AppError(403, 'FORBIDDEN', '投影设备只能读取当前已发布的资料。');
    }
    if (!row.mime_type || !row.name || !row.size_bytes || (row.content_oid === null && row.content === null)) {
      throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
    }
    const version = row.version ?? 1;
    const etag = version > 1 ? `"${fileId}-v${version}"` : `"${fileId}"`;
    if (!download && matchesIfNoneMatch(ifNoneMatch, etag)) {
      return { notModified: true, etag, name: row.name, mimeType: row.mime_type };
    }
    if (row.content_oid !== null) {
      const stream = await createLargeObjectReadStream(client, row.content_oid);
      handedOffToStream = true;
      return { notModified: false, etag, name: row.name, mimeType: row.mime_type, sizeBytes: row.size_bytes, stream };
    }
    return { notModified: false, etag, name: row.name, mimeType: row.mime_type, sizeBytes: row.size_bytes, content: row.content! };
  } finally {
    if (!handedOffToStream) {
      try {
        await client.query('rollback');
      } catch {
        releaseError = new Error('PostgreSQL read transaction could not be rolled back.');
      }
      client.release(releaseError);
    }
  }
}

export async function readMeetingBackup(pool: Pool, meetingId: string, token: string) {
  type BackupRow = Omit<StateRow, 'publication_revision'> & ClockRow & {
    role: Role;
    created_at: Date;
    updated_at: Date;
  };
  const { rows: [row] } = await pool.query<BackupRow>(
    `select g.role, m.id, m.title, m.revision, m.created_at, m.updated_at, m.archived_at,
       ${clock} as server_now,
       case when g.role = 'owner' then m.draft end as draft,
       case when g.role = 'owner' then m.timers end as timers,
       case when g.role = 'owner' then m.published end as published,
       case when g.role = 'owner' then m.seats end as seats,
       case when g.role = 'owner' then m.roster_revision end as roster_revision,
       case when g.role = 'owner' then m.speaker_lists end as speaker_lists,
       case when g.role = 'owner' then m.published_speaker_list end as published_speaker_list,
       case when g.role = 'owner' then m.votes end as votes,
       case when g.role = 'owner' then m.published_vote end as published_vote,
       case when g.role = 'owner' then m.files end as files,
       case when g.role = 'owner' then m.published_file end as published_file
     from meetings m
     join grants g on g.meeting_id = m.id
     where m.id = $1 and g.token_hash = $2 and g.revoked_at is null`,
    [meetingId, digest(token)],
  );
  if (!row) throw accessRequired();
  if (row.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以导出整场备份。');
  return {
    format: 'console-lite-cloud-backup' as const,
    version: 1 as const,
    exportedAt: row.server_now,
    meeting: {
      id: row.id,
      title: row.title,
      revision: row.revision,
      createdAt: row.created_at.getTime(),
      updatedAt: row.updated_at.getTime(),
      ...(row.archived_at ? { archivedAt: row.archived_at.getTime() } : {}),
      draft: row.draft,
      timers: normalizeTimers(row.timers, row.draft),
      published: row.published,
      seats: normalizeSeats(row.seats),
      rosterRevision: row.roster_revision,
      speakerLists: row.speaker_lists,
      publishedSpeakerList: row.published_speaker_list,
      votes: row.votes,
      publishedVote: row.published_vote,
      files: row.files ?? [],
      publishedFile: row.published_file,
    },
  };
}

export async function deleteMeeting(pool: Pool, meetingId: string, token: string) {
  await transaction(pool, async (client) => {
    const locked = await lockMeetingWithGrant(client, meetingId, token);
    if (!locked) throw accessRequired();
    if (locked.grant.role !== 'owner') throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
    await client.query('delete from meetings where id = $1', [meetingId]);
  });
}

const legacyParseOptions = {
  maxBytes: maxMeetingFileBytes,
  maxEntries: 10_000,
  maxConferences: 100,
  maxFilesPerConference: maxMeetingFileCount * 2,
  maxDbDecompressedBytes: 32 * 1024 * 1024,
};

export async function inspectLegacyTar(tarBytes: Buffer) {
  let parsed;
  try {
    parsed = await readLegacyTarBytesAsync(
      new Uint8Array(tarBytes.buffer, tarBytes.byteOffset, tarBytes.byteLength),
      legacyParseOptions,
    );
  } catch (error) {
    throw new AppError(400, 'LEGACY_ARCHIVE_INVALID', error instanceof Error ? error.message : '无法解析旧版归档文件。');
  }
  if (!parsed.conferences.length) {
    throw new AppError(400, 'LEGACY_ARCHIVE_EMPTY', '归档中未找到可导入的旧版委员会数据。');
  }
  return {
    conferences: parsed.conferences.map((conf) => ({
      id: conf.id,
      name: conf.name,
      seatCount: conf.seats.length,
      timerCount: conf.timers.length,
      speakerListCount: conf.speakerLists.length,
      voteCount: conf.votes.length,
      fileCount: conf.files.length,
      warnings: conf.warnings,
    })),
  };
}

export async function importLegacyMeeting(pool: Pool, tarBytes: Buffer, conferenceId?: string) {
  let parsed;
  try {
    parsed = await readLegacyTarBytesAsync(
      new Uint8Array(tarBytes.buffer, tarBytes.byteOffset, tarBytes.byteLength),
      {
        ...legacyParseOptions,
        ...(conferenceId ? { targetConferenceId: conferenceId } : { maxConferences: 1 }),
      },
    );
  } catch (error) {
    throw new AppError(400, 'LEGACY_ARCHIVE_INVALID', error instanceof Error ? error.message : '无法解析旧版归档文件。');
  }
  const conf = conferenceId
    ? parsed.conferences.find((item) => item.id === conferenceId)
    : parsed.conferences[0];
  if (!conf) {
    throw new AppError(404, 'LEGACY_CONFERENCE_NOT_FOUND', '归档中未找到指定的委员会。');
  }

  const warnings = [...conf.warnings];
  const seats: Seat[] = conf.seats.slice(0, 200).map((seat) => ({
    id: randomUUID(),
    name: seat.name,
    status: seat.present ? 'present' : 'unmarked',
    present: seat.present,
  }));
  if (conf.seats.length > 200) warnings.push(`旧版共有 ${conf.seats.length} 个席位，云端版已导入前 200 个。`);
  const seatIdByName = new Map(seats.map((seat) => [seat.name, seat.id]));

  const timers: StandaloneTimer[] = conf.timers.length
    ? conf.timers.slice(0, 100).map((item) => ({
      id: randomUUID(),
      label: item.label,
      durationMs: item.duration * 1000,
      remainingMs: item.left * 1000,
      deadlineMs: null,
    }))
    : [defaultTimer];
  const draft: Timer = timers[0]!;

  const speakerLists: SpeakerList[] = conf.speakerLists.slice(0, 50).map((item) => {
    const entries = item.entries.slice(0, 200);
    return {
      id: randomUUID(),
      name: item.name,
      entries,
      currentIndex: Math.max(0, Math.min(item.currentIndex, entries.length)),
      speech: {
        current: {
          durationMs: item.eachSeconds * 1000,
          remainingMs: item.eachLeftSeconds * 1000,
          deadlineMs: null,
        },
        total: {
          durationMs: item.totalSeconds * 1000,
          remainingMs: item.totalLeftSeconds * 1000,
          deadlineMs: null,
        },
      },
    };
  });

  const votes: Vote[] = conf.votes.slice(0, 100).map((vote) => {
    const participants = vote.matrix.slice(0, 200).map((row) => row.name);
    const participantIds = participants.map((name) => seatIdByName.get(name) ?? '');
    const hasActivity = vote.iteration > 0 || vote.matrix.some((row) => row.status !== 'pending');
    const ballots: (Ballot | null)[] = vote.matrix.slice(0, 200).map((row) =>
      row.status === 'pending' ? null : row.status);
    const target = vote.target === -1 ? -1 : Math.min(Math.max(0, vote.target), 200);
    return {
      id: randomUUID(),
      title: vote.title,
      method: 'roll-call',
      roundLimit: vote.roundLimit,
      target,
      participants,
      participantIds: participantIds.every(Boolean) ? participantIds : undefined,
      rounds: hasActivity && participants.length
        ? [{
          closed: !vote.running,
          ballots,
          participants,
          ...(participantIds.every(Boolean) ? { participantIds } : {}),
        }]
        : [],
    };
  });

  // 在获取数据库事务连接前完成全部附件魔数/UTF-8 校验与 PDF 页数估算，避免长时间占用连接池。
  const preparedFiles: Array<{
    id: string;
    name: string;
    kind: MeetingFile['kind'];
    mimeType: string;
    sizeBytes: number;
    pageCount: number;
    buffer: Buffer;
  }> = [];
  let totalBytes = 0;

  for (const rawFile of conf.files) {
    if (preparedFiles.length >= maxMeetingFileCount) {
      warnings.push(`资料数量超过上限，已跳过「${rawFile.name}」。`);
      continue;
    }
    const buffer = Buffer.from(rawFile.bytes.buffer, rawFile.bytes.byteOffset, rawFile.bytes.byteLength);
    if (totalBytes + buffer.length > maxMeetingFileBytes) {
      warnings.push(`资料总容量超过上限，已跳过「${rawFile.name}」。`);
      continue;
    }
    try {
      const { kind, mimeType } = validateUpload(buffer, rawFile.mimeType);
      let pageCount = 1;
      if (kind === 'pdf') {
        const estimated = estimatePdfPageCount(rawFile.bytes, maxPdfPages + 1);
        if (estimated !== null) {
          if (estimated > maxPdfPages) {
            pageCount = maxPdfPages;
            warnings.push(`PDF 资料「${rawFile.name}」页数超过云端上限（${maxPdfPages} 页），翻页范围已限制在前 ${maxPdfPages} 页。`);
          } else {
            pageCount = estimated;
          }
        } else {
          warnings.push(`PDF 资料「${rawFile.name}」未能自动识别总页数，暂按 1 页导入；如需多页翻页请原地替换一次文件。`);
        }
      }
      preparedFiles.push({
        id: randomUUID(),
        name: rawFile.name,
        kind,
        mimeType,
        sizeBytes: buffer.length,
        pageCount,
        buffer,
      });
      totalBytes += buffer.length;
    } catch {
      warnings.push(`资料「${rawFile.name}」不符合云端放映要求（例如 BMP 或超出单文件限制），已跳过。`);
    }
  }

  const meetingId = randomUUID();
  const recoveryKey = newSecret();
  return transaction(pool, async (client) => {
    const now = await databaseTime(client);
    const files: MeetingFile[] = preparedFiles.map(({ buffer: _buffer, ...meta }) => ({
      ...meta,
      version: 1,
      createdAt: now,
    }));

    const { rows: [meeting] } = await client.query<MeetingRow>(
      `insert into meetings (id, title, recovery_hash, draft, timers, seats, speaker_lists, votes, files)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *`,
      [
        meetingId,
        conf.name,
        digest(recoveryKey),
        draft,
        JSON.stringify(timers),
        JSON.stringify(seats),
        JSON.stringify(speakerLists),
        JSON.stringify(votes),
        JSON.stringify(files),
      ],
    );
    // 逐文件分 64 KiB 块写入 PostgreSQL Large Object，避免 bytea[] 十六进制编码引发双倍瞬态内存。
    for (const item of preparedFiles) {
      const oid = await writeLargeObjectFromBuffer(client, item.buffer);
      await client.query(
        `insert into meeting_files (id, meeting_id, name, kind, mime_type, size_bytes, page_count, version, content_oid)
         values ($1, $2, $3, $4, $5, $6, $7, 1, $8::oid)`,
        [item.id, meetingId, item.name, item.kind, item.mimeType, item.sizeBytes, item.pageCount, oid],
      );
    }
    const { grant, token } = await newGrant(client, meetingId, 'owner');
    return {
      meetingId,
      token,
      recoveryKey,
      snapshot: state(meeting!, grant, now),
      warnings,
    };
  });
}
