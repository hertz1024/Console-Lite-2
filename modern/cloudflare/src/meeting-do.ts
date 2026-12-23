import { DurableObject } from 'cloudflare:workers';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isPresentStatus } from '../../common/voting.js';
import { maxMeetingFileBytes, maxMeetingFileCount, type MeetingFile, type MeetingFileKind, type PublishedFile } from '../../server/files.js';
import {
  accessRequired, AppError, applyCommand, defaultTimer, formatScopedInviteToken, getAttendance, normalizeSeats, normalizeTimers,
  pauseAllSpeakerLists, pauseAllTimers, pauseSpeech, pauseTimer,
  type BatchInviteRequest, type CommandRequest, type ControlSnapshot, type InvitationDetails, type InvitationRequest,
  type Role, type Seat, type Snapshot, type SpeakerList, type StandaloneTimer, type StructuredImportRequest, type Timer,
} from '../../server/model.js';
import { ballotCsv, meetingRecordHtml, recordedRound, sealedRounds, type MeetingRecord } from '../../server/records.js';
import {
  castVote, getSeatBallot, getVote, getVoteFrame, roundParticipantIds, roundParticipants, summarizeVotes,
  type Ballot, type SeatBallot, type Vote, type VoteFrame,
} from '../../server/votes.js';
import { deleteR2Prefix, parseRetentionConfig, r2FileKey, r2MeetingPrefix, type Env, type WebSocketAttachment } from './types.js';

type SqlMeetingRow = {
  id: string;
  title: string;
  recovery_hash: string;
  recovery_retry_expires_at: number | null;
  revision: number;
  publication_revision: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  deleting_at: number | null;
  draft: string;
  timers: string;
  published: string | null;
  seats: string;
  roster_revision: number;
  speaker_lists: string;
  published_speaker_list: string | null;
  votes: string;
  published_vote: string | null;
  files: string;
  published_file: string | null;
};

type SqlFileReadMetaRow = {
  id: string;
  deleting_at: number | null;
  files: string;
  published_file: string | null;
  r2_key: string | null;
};

type MeetingRow = {
  id: string;
  title: string;
  recovery_hash: string;
  recovery_retry_expires_at: number | null;
  revision: number;
  publication_revision: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  deleting_at: number | null;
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

type GrantRow = {
  id: string;
  role: Role;
  token_hash: string;
  seat_id: string | null;
  seat_name: string | null;
  created_at: number;
  revoked_at: number | null;
};

type InviteRow = {
  token_hash: string;
  id: string;
  role: InvitationRequest['role'];
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
  redemption_hash: string | null;
  seat_id: string | null;
  seat_name: string | null;
};

type CommandRow = {
  id: string;
  grant_id: string;
  expected_revision: number;
  request: string;
  result: string;
};

const INVITE_TTL_MS = 60 * 60 * 1000;
const RETRY_WINDOW_MS = 5 * 60 * 1000;
const COMMAND_RETENTION_MS = 24 * 60 * 60 * 1000;
const ALARM_UPDATE_THRESHOLD_MS = 60 * 60 * 1000;
const DESTROY_RETRY_ALARM_MS = 60 * 1000;
const MAX_WS_PER_MEETING = 500;
const MAX_WS_PER_DEVICE = 8;
const REVOKED_PAYLOAD = JSON.stringify({ type: 'revoked' });

const newSecret = () => randomBytes(32).toString('base64url');
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');

function archivedMeeting(): AppError {
  return new AppError(409, 'MEETING_ARCHIVED', '会议已封存，只有管理员可以重新开放。');
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new AppError(400, 'INVALID_REQUEST', '请求路径参数编码无效。');
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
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

function parseMeetingRow(row: SqlMeetingRow): MeetingRow {
  return {
    id: row.id,
    title: row.title,
    recovery_hash: row.recovery_hash,
    recovery_retry_expires_at: row.recovery_retry_expires_at,
    revision: row.revision,
    publication_revision: row.publication_revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
    deleting_at: row.deleting_at ?? null,
    draft: JSON.parse(row.draft) as Timer,
    timers: JSON.parse(row.timers) as StandaloneTimer[],
    published: row.published ? JSON.parse(row.published) as Timer : null,
    seats: JSON.parse(row.seats) as Seat[],
    roster_revision: row.roster_revision,
    speaker_lists: JSON.parse(row.speaker_lists) as SpeakerList[],
    published_speaker_list: row.published_speaker_list ? JSON.parse(row.published_speaker_list) as SpeakerList : null,
    votes: JSON.parse(row.votes) as Vote[],
    published_vote: row.published_vote ? JSON.parse(row.published_vote) as VoteFrame : null,
    files: JSON.parse(row.files) as MeetingFile[],
    published_file: row.published_file ? JSON.parse(row.published_file) as PublishedFile : null,
  };
}

function buildSnapshot(meeting: MeetingRow, grant: Pick<GrantRow, 'id' | 'role' | 'seat_id' | 'seat_name'>, now: number): Snapshot {
  const archive = meeting.archived_at ? { archivedAt: meeting.archived_at } : {};
  const seats = normalizeSeats(meeting.seats);
  if (grant.role === 'voter') {
    const seat = resolveSeatName(seats, grant.seat_id, grant.seat_name);
    return {
      meetingId: meeting.id,
      title: meeting.title,
      serverNow: now,
      revision: meeting.revision,
      role: 'voter',
      grantId: grant.id,
      seat,
      ...(grant.seat_id ? { seatId: grant.seat_id } : {}),
      activeBallot: getSeatBallot(meeting.votes, grant.seat_id, seat),
      ...archive,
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
    return { ...base, role: 'projector', revision: meeting.publication_revision };
  }
  return {
    ...base,
    ...archive,
    role: grant.role,
    grantId: grant.id,
    revision: meeting.revision,
    draft: meeting.draft,
    timers: normalizeTimers(meeting.timers, meeting.draft),
    seats,
    rosterRevision: meeting.roster_revision,
    speakerLists: meeting.speaker_lists,
    votes: summarizeVotes(meeting.votes),
    files: meeting.files ?? [],
  };
}

function inviteDetails(row: Pick<InviteRow, 'id' | 'role' | 'expires_at' | 'seat_id' | 'seat_name'>, seats: Seat[]): InvitationDetails {
  const details = { id: row.id, expiresAt: row.expires_at };
  if (row.role === 'voter') {
    return {
      ...details,
      role: 'voter',
      seat: resolveSeatName(seats, row.seat_id, row.seat_name),
      ...(row.seat_id ? { seatId: row.seat_id } : {}),
    };
  }
  return { ...details, role: row.role };
}

/**
 * 计算代表席位视图的固定 43 字节摘要，确保 serializeAttachment 体积恒远低于 2,048 字节硬上限。
 */
function voterViewDigest(snapshot: Snapshot): string | undefined {
  if (snapshot.role !== 'voter') return undefined;
  return createHash('sha256')
    .update(JSON.stringify([snapshot.title, snapshot.seat, snapshot.archivedAt, snapshot.activeBallot]))
    .digest('base64url');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof AppError) {
    return jsonResponse({ error: { code: error.code, message: error.message } }, error.status);
  }
  console.error('MeetingDurableObject internal error', error instanceof Error ? error.message : 'UNKNOWN');
  return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: '服务暂时无法处理请求。' } }, 500);
}

/**
 * 单场会议权威状态与实时广播 Durable Object：
 * - 1 会议 = 1 隔离 SQLite 实例，仅在建会写入时初始化表结构，杜绝匿名随机 UUID 制造永久空 DO；
 * - 使用 WebSocket Hibernation + setWebSocketAutoResponse('ping', 'pong') 实现静默期零唤醒计费；
 * - 使用不可变唯一 R2 对象键 + file_blobs 映射与两阶段持久化销毁，彻底防止并发覆盖与 R2 泄露；
 * - 使用 DO Alarm 在未封存 30 天无操作或封存满 14 天后自动连带清理 R2 附件与本实例存储。
 */
export class MeetingDurableObject extends DurableObject<Env> {
  private schemaReady = false;
  private hasPendingDeletes: boolean | null = null;
  private lastScheduledAlarmMs: number | null = null;
  private lastAlarmArchivedAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 边缘直接响应纯文本 ping -> pong，无需唤醒休眠中的 Durable Object
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /**
   * 纯只读检测表结构是否已建立：对从未创建过会议的随机 UUID 不产生任何 SQLite 写入，避免持久化空 DO。
   */
  private hasSchema(): boolean {
    if (this.schemaReady) return true;
    const rows = this.ctx.storage.sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meeting' LIMIT 1",
    ).toArray();
    if (rows.length > 0) {
      this.schemaReady = true;
      return true;
    }
    return false;
  }

  /**
   * 仅在建会事务内调用，初始化全部核心表与安全约束索引。
   */
  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS meeting (
        pk INTEGER PRIMARY KEY CHECK (pk = 1),
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        recovery_hash TEXT NOT NULL,
        recovery_retry_expires_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 0,
        publication_revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER,
        deleting_at INTEGER,
        draft TEXT NOT NULL,
        timers TEXT NOT NULL,
        published TEXT,
        seats TEXT NOT NULL,
        roster_revision INTEGER NOT NULL DEFAULT 0,
        speaker_lists TEXT NOT NULL,
        published_speaker_list TEXT,
        votes TEXT NOT NULL,
        published_vote TEXT,
        files TEXT NOT NULL,
        published_file TEXT
      );
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (
          role IN ('owner', 'editor', 'projector', 'voter')
          AND ((role = 'voter') = (seat_id IS NOT NULL OR seat_name IS NOT NULL))
        ),
        token_hash TEXT NOT NULL UNIQUE,
        seat_id TEXT,
        seat_name TEXT,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS grants_current_voter_idx
        ON grants (COALESCE(seat_id, seat_name))
        WHERE role = 'voter' AND revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS grants_active_voter_idx
        ON grants (role, seat_id, seat_name)
        WHERE revoked_at IS NULL;
      CREATE TABLE IF NOT EXISTS invitations (
        token_hash TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (
          role IN ('editor', 'projector', 'voter')
          AND ((role = 'voter') = (seat_id IS NOT NULL OR seat_name IS NOT NULL))
        ),
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        revoked_at INTEGER,
        redemption_hash TEXT,
        seat_id TEXT,
        seat_name TEXT
      );
      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        expected_revision INTEGER NOT NULL,
        request TEXT NOT NULL,
        result TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS commands_created_at_idx ON commands (created_at);
      CREATE TABLE IF NOT EXISTS file_blobs (
        file_id TEXT PRIMARY KEY,
        r2_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_r2_deletes (
        r2_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  private getRawMeeting(): MeetingRow | null {
    if (!this.hasSchema()) return null;
    const rows = this.ctx.storage.sql.exec<SqlMeetingRow>('SELECT * FROM meeting WHERE pk = 1').toArray();
    return rows.length ? parseMeetingRow(rows[0]!) : null;
  }

  private getMeeting(): MeetingRow | null {
    const meeting = this.getRawMeeting();
    if (!meeting || meeting.deleting_at !== null) return null;
    return meeting;
  }

  private getFileReadMeta(fileId: string): SqlFileReadMetaRow | null {
    if (!this.hasSchema()) return null;
    const rows = this.ctx.storage.sql.exec<SqlFileReadMetaRow>(
      `SELECT m.id, m.deleting_at, m.files, m.published_file, b.r2_key
       FROM meeting m
       LEFT JOIN file_blobs b ON b.file_id = ?
       WHERE m.pk = 1`,
      fileId,
    ).toArray();
    const row = rows[0];
    if (!row || row.deleting_at !== null) return null;
    return row;
  }

  private findGrantByToken(token: string): GrantRow | null {
    return this.findGrantByHash(digest(token));
  }

  private findGrantByHash(tokenHash: string): GrantRow | null {
    if (!this.hasSchema()) return null;
    const rows = this.ctx.storage.sql.exec<GrantRow>(
      'SELECT id, role, token_hash, seat_id, seat_name, created_at, revoked_at FROM grants WHERE token_hash = ? AND revoked_at IS NULL',
      tokenHash,
    ).toArray();
    return rows[0] ?? null;
  }

  private requireGrant(token: string): { meeting: MeetingRow; grant: GrantRow } {
    const meeting = this.getMeeting();
    if (!meeting) throw accessRequired();
    const grant = this.findGrantByToken(token);
    if (!grant) throw accessRequired();
    return { meeting, grant };
  }

  private requireOwner(token: string): { meeting: MeetingRow; grant: GrantRow } {
    const result = this.requireGrant(token);
    if (result.grant.role !== 'owner') {
      throw new AppError(403, 'FORBIDDEN', '只有管理设备可以执行此操作。');
    }
    return result;
  }

  private insertGrant(
    role: Role,
    now: number,
    seatId: string | null = null,
    seatName: string | null = null,
    token = newSecret(),
  ): { grant: GrantRow; token: string } {
    const grant: GrantRow = {
      id: randomUUID(),
      role,
      token_hash: digest(token),
      seat_id: seatId,
      seat_name: seatName,
      created_at: now,
      revoked_at: null,
    };
    this.ctx.storage.sql.exec(
      'INSERT INTO grants (id, role, token_hash, seat_id, seat_name, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      grant.id, grant.role, grant.token_hash, grant.seat_id, grant.seat_name, grant.created_at,
    );
    return { grant, token };
  }

  private lookupFileBlobKey(meetingId: string, file: MeetingFile): string {
    const rows = this.ctx.storage.sql.exec<{ r2_key: string }>(
      'SELECT r2_key FROM file_blobs WHERE file_id = ?',
      file.id,
    ).toArray();
    return rows[0]?.r2_key ?? r2FileKey(meetingId, file.id, file.version ?? 1);
  }

  private enqueuePendingR2Deletes(keys: string[], now: number): void {
    if (!keys.length || !this.hasSchema()) return;
    for (const key of keys) {
      this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO pending_r2_deletes (r2_key, created_at) VALUES (?, ?)',
        key, now,
      );
    }
    this.hasPendingDeletes = true;
  }

  /**
   * 尝试清理 pending_r2_deletes 队列中已持久化的待删 R2 对象键，永不抛出导致已提交写事务返回 500。
   */
  private async deleteR2KeysBestEffort(): Promise<void> {
    if (this.hasPendingDeletes === false || !this.hasSchema()) return;

    const pending = this.ctx.storage.sql.exec<{ r2_key: string }>(
      'SELECT r2_key FROM pending_r2_deletes LIMIT 200',
    ).toArray();
    if (pending.length === 0) {
      this.hasPendingDeletes = false;
      return;
    }
    this.hasPendingDeletes = true;

    const list = pending.map((row) => row.r2_key);
    try {
      await this.env.FILES.delete(list);
      if (this.hasSchema()) {
        for (const key of list) {
          this.ctx.storage.sql.exec('DELETE FROM pending_r2_deletes WHERE r2_key = ?', key);
        }
        const remaining = this.ctx.storage.sql.exec<{ c: number }>(
          'SELECT 1 as c FROM pending_r2_deletes LIMIT 1',
        ).toArray();
        this.hasPendingDeletes = remaining.length > 0;
      }
    } catch {
      // 键已预先持久化至 pending_r2_deletes，留待后续写入或 Alarm 补偿回收
    }
  }

  private pruneOldCommands(now: number): void {
    this.ctx.storage.sql.exec('DELETE FROM commands WHERE created_at < ?', now - COMMAND_RETENTION_MS);
  }

  private computeExpirationMs(meeting: MeetingRow, retention = parseRetentionConfig(this.env)): number {
    const inactiveDeadline = meeting.updated_at + retention.inactiveMs;
    if (meeting.archived_at !== null) {
      return Math.min(inactiveDeadline, meeting.archived_at + retention.archivedMs);
    }
    return inactiveDeadline;
  }

  private async scheduleRetentionAlarm(meeting: MeetingRow, forceExact = false): Promise<void> {
    const retention = parseRetentionConfig(this.env);
    const deadline = this.computeExpirationMs(meeting, retention);
    if (
      !forceExact
      && !retention.testRetentionActive
      && this.lastScheduledAlarmMs !== null
      && this.lastAlarmArchivedAt === meeting.archived_at
      && Math.abs(deadline - this.lastScheduledAlarmMs) < ALARM_UPDATE_THRESHOLD_MS
    ) {
      return;
    }
    await this.ctx.storage.setAlarm(deadline);
    this.lastScheduledAlarmMs = deadline;
    this.lastAlarmArchivedAt = meeting.archived_at;
  }

  private broadcastUpdates(meetingOverride?: MeetingRow): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;

    const meeting = meetingOverride ?? this.getMeeting();
    if (!meeting) {
      for (const ws of sockets) {
        try {
          ws.send(REVOKED_PAYLOAD);
          ws.close(4001, 'revoked');
        } catch {
          // 忽略已断开连接
        }
      }
      return;
    }

    const now = Date.now();
    const activeGrants = new Map<string, GrantRow>();
    for (const row of this.ctx.storage.sql.exec<GrantRow>(
      'SELECT id, role, token_hash, seat_id, seat_name, created_at, revoked_at FROM grants WHERE revoked_at IS NULL',
    ).toArray()) {
      activeGrants.set(row.token_hash, row);
    }

    // 预计算会议级公共视图，避免百人大会场广播 O(N^2) 席位查找与重复序列化
    const seats = normalizeSeats(meeting.seats);
    const seatById = new Map(seats.filter((seat) => seat.id).map((seat) => [seat.id, seat]));
    const archive = meeting.archived_at ? { archivedAt: meeting.archived_at } : {};
    const attendance = getAttendance(seats);
    const normalizedTimers = normalizeTimers(meeting.timers, meeting.draft);
    let voteSummaries: ReturnType<typeof summarizeVotes> | undefined;
    let sharedBase: {
      meetingId: string;
      title: string;
      serverNow: number;
      published: Timer | null;
      publishedSpeakerList?: SpeakerList;
      publishedVote?: VoteFrame;
      publishedFile?: PublishedFile;
      attendance?: ReturnType<typeof getAttendance>;
    } | undefined;
    let projectorPayload: string | undefined;
    let controllerCommon: Omit<ControlSnapshot, 'role' | 'grantId'> | undefined;

    const getSharedBase = () => (sharedBase ??= {
      meetingId: meeting.id,
      title: meeting.title,
      serverNow: now,
      published: meeting.published,
      ...(meeting.published_speaker_list ? { publishedSpeakerList: meeting.published_speaker_list } : {}),
      ...(meeting.published_vote ? { publishedVote: meeting.published_vote } : {}),
      ...(meeting.published_file ? { publishedFile: meeting.published_file } : {}),
      ...(attendance ? { attendance } : {}),
    });

    const getControllerCommon = (): Omit<ControlSnapshot, 'role' | 'grantId'> => {
      if (!controllerCommon) {
        voteSummaries ??= summarizeVotes(meeting.votes);
        controllerCommon = {
          ...getSharedBase(),
          ...archive,
          revision: meeting.revision,
          draft: meeting.draft,
          timers: normalizedTimers,
          seats,
          rosterRevision: meeting.roster_revision,
          speakerLists: meeting.speaker_lists,
          votes: voteSummaries,
          files: meeting.files ?? [],
        };
      }
      return controllerCommon;
    };

    const openVote = meeting.votes.find((vote) => vote.method === 'electronic' && vote.rounds.at(-1)?.closed === false);
    const openRound = openVote?.rounds.at(-1);
    const bySeatId = new Map<string, number>();
    const bySeatName = new Map<string, number>();
    if (openVote && openRound) {
      const participants = roundParticipants(openVote, openRound);
      const participantIds = roundParticipantIds(openVote, openRound);
      if (participantIds?.length === participants.length) {
        participantIds.forEach((seatId, index) => bySeatId.set(seatId, index));
      }
      participants.forEach((name, index) => bySeatName.set(name, index));
    }

    for (const ws of sockets) {
      // 单连接异常严格隔离，绝不中断同场其他设备推送或导致已提交写事务返回 500
      try {
        const attachment = ws.deserializeAttachment() as WebSocketAttachment | null;
        if (!attachment) {
          ws.close(4001, 'revoked');
          continue;
        }
        const grant = activeGrants.get(attachment.tokenHash);
        if (!grant) {
          ws.send(REVOKED_PAYLOAD);
          ws.close(4001, 'revoked');
          continue;
        }

        const targetRevision = grant.role === 'projector' ? meeting.publication_revision : meeting.revision;
        if (targetRevision <= attachment.lastRevision) continue;

        if (grant.role === 'projector') {
          projectorPayload ??= JSON.stringify({
            type: 'snapshot',
            snapshot: { ...getSharedBase(), role: 'projector', revision: meeting.publication_revision },
          });
          ws.serializeAttachment({ ...attachment, lastRevision: targetRevision });
          ws.send(projectorPayload);
          continue;
        }

        let snapshot: Snapshot;
        let nextAttachment: WebSocketAttachment;
        if (grant.role === 'voter') {
          const seat = (grant.seat_id ? seatById.get(grant.seat_id)?.name : undefined) ?? grant.seat_name ?? '';
          let activeBallot: SeatBallot | null = null;
          if (openVote && openRound) {
            const index = grant.seat_id && bySeatId.size > 0
              ? bySeatId.get(grant.seat_id)
              : bySeatName.get(seat);
            if (index !== undefined) {
              activeBallot = {
                voteId: openVote.id,
                title: openVote.title,
                round: openVote.rounds.length,
                ballot: openRound.ballots[index] ?? null,
                version: openRound.versions?.[index] ?? 0,
                ...(openRound.participantStatuses?.[index] === 'voting' ? { canAbstain: false as const } : {}),
              };
            }
          }
          snapshot = {
            meetingId: meeting.id,
            title: meeting.title,
            serverNow: now,
            revision: meeting.revision,
            role: 'voter',
            grantId: grant.id,
            seat,
            ...(grant.seat_id ? { seatId: grant.seat_id } : {}),
            activeBallot,
            ...archive,
          };
          const nextHash = voterViewDigest(snapshot);
          if (nextHash === attachment.voterViewHash) {
            ws.serializeAttachment({ ...attachment, lastRevision: targetRevision });
            continue;
          }
          nextAttachment = { ...attachment, lastRevision: targetRevision, voterViewHash: nextHash };
        } else {
          snapshot = {
            ...getControllerCommon(),
            role: grant.role,
            grantId: grant.id,
          };
          nextAttachment = { ...attachment, lastRevision: targetRevision };
        }

        ws.serializeAttachment(nextAttachment);
        ws.send(JSON.stringify({ type: 'snapshot', snapshot }));
      } catch {
        try { ws.close(1011, 'broadcast_error'); } catch {}
      }
    }
  }

  private handleCreate(meetingId: string, title: string) {
    const now = Date.now();
    const recoveryKey = newSecret();
    const timers: StandaloneTimer[] = [defaultTimer];
    const recoveryHash = digest(recoveryKey);
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      if (this.getRawMeeting()) throw new AppError(409, 'MEETING_EXISTS', '会议编号已存在。');
      this.ctx.storage.sql.exec(
        `INSERT INTO meeting (
          pk, id, title, recovery_hash, recovery_retry_expires_at, revision, publication_revision,
          created_at, updated_at, archived_at, deleting_at, draft, timers, published, seats, roster_revision,
          speaker_lists, published_speaker_list, votes, published_vote, files, published_file
        ) VALUES (1, ?, ?, ?, NULL, 0, 0, ?, ?, NULL, NULL, ?, ?, NULL, '[]', 0, '[]', NULL, '[]', NULL, '[]', NULL)`,
        meetingId, title, recoveryHash, now, now, JSON.stringify(defaultTimer), JSON.stringify(timers),
      );
      const { grant, token } = this.insertGrant('owner', now);
      this.hasPendingDeletes = false;
      const meeting: MeetingRow = {
        id: meetingId,
        title,
        recovery_hash: recoveryHash,
        recovery_retry_expires_at: null,
        revision: 0,
        publication_revision: 0,
        created_at: now,
        updated_at: now,
        archived_at: null,
        deleting_at: null,
        draft: defaultTimer,
        timers,
        published: null,
        seats: [],
        roster_revision: 0,
        speaker_lists: [],
        published_speaker_list: null,
        votes: [],
        published_vote: null,
        files: [],
        published_file: null,
      };
      return { meeting, token, recoveryKey, snapshot: buildSnapshot(meeting, grant, now) };
    });
  }

  private handleStructuredImport(meetingId: string, payload: StructuredImportRequest) {
    const now = Date.now();
    const recoveryKey = newSecret();

    const seats: Seat[] = payload.seats.map((seat) => ({
      id: randomUUID(),
      name: seat.name,
      status: seat.present ? 'present' : 'unmarked',
      present: seat.present,
    }));
    const seatIdByName = new Map(seats.map((seat) => [seat.name, seat.id]));

    const timers: StandaloneTimer[] = payload.timers.length
      ? payload.timers.map((item) => ({
        id: randomUUID(),
        label: item.label,
        durationMs: item.durationMs,
        remainingMs: Math.min(item.remainingMs, item.durationMs),
        deadlineMs: null,
      }))
      : [defaultTimer];
    const draft: Timer = timers[0]!;

    const speakerLists: SpeakerList[] = payload.speakerLists.map((item) => ({
      id: randomUUID(),
      name: item.name,
      entries: item.entries,
      currentIndex: Math.max(0, Math.min(item.currentIndex, item.entries.length)),
      speech: {
        current: {
          durationMs: item.eachDurationMs,
          remainingMs: Math.min(item.eachRemainingMs, item.eachDurationMs),
          deadlineMs: null,
        },
        total: {
          durationMs: item.totalDurationMs,
          remainingMs: item.totalDurationMs > 0 ? Math.min(item.totalRemainingMs, item.totalDurationMs) : 0,
          deadlineMs: null,
        },
      },
    }));

    const votes: Vote[] = payload.votes.map((vote) => {
      const participants = vote.matrix.map((row) => row.name);
      const participantIds = participants.map((name) => seatIdByName.get(name) ?? '');
      const hasAllIds = participantIds.every(Boolean);
      const ballots: (Ballot | null)[] = vote.matrix.map((row) => row.ballot);
      return {
        id: randomUUID(),
        title: vote.title,
        method: 'roll-call',
        roundLimit: vote.roundLimit,
        target: vote.target,
        participants,
        ...(hasAllIds ? { participantIds } : {}),
        rounds: vote.hasActivity && participants.length
          ? [{
            closed: !vote.running,
            ballots,
            participants,
            ...(hasAllIds ? { participantIds } : {}),
          }]
          : [],
      };
    });

    const recoveryHash = digest(recoveryKey);
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      if (this.getRawMeeting()) throw new AppError(409, 'MEETING_EXISTS', '会议编号已存在。');
      this.ctx.storage.sql.exec(
        `INSERT INTO meeting (
          pk, id, title, recovery_hash, recovery_retry_expires_at, revision, publication_revision,
          created_at, updated_at, archived_at, deleting_at, draft, timers, published, seats, roster_revision,
          speaker_lists, published_speaker_list, votes, published_vote, files, published_file
        ) VALUES (1, ?, ?, ?, NULL, 0, 0, ?, ?, NULL, NULL, ?, ?, NULL, ?, 0, ?, NULL, ?, NULL, '[]', NULL)`,
        meetingId, payload.title, recoveryHash, now, now,
        JSON.stringify(draft), JSON.stringify(timers), JSON.stringify(seats),
        JSON.stringify(speakerLists), JSON.stringify(votes),
      );
      const { grant, token } = this.insertGrant('owner', now);
      this.hasPendingDeletes = false;
      const meeting: MeetingRow = {
        id: meetingId,
        title: payload.title,
        recovery_hash: recoveryHash,
        recovery_retry_expires_at: null,
        revision: 0,
        publication_revision: 0,
        created_at: now,
        updated_at: now,
        archived_at: null,
        deleting_at: null,
        draft,
        timers,
        published: null,
        seats,
        roster_revision: 0,
        speaker_lists: speakerLists,
        published_speaker_list: null,
        votes,
        published_vote: null,
        files: [],
        published_file: null,
      };
      return {
        meeting,
        token,
        recoveryKey,
        snapshot: buildSnapshot(meeting, grant, now),
        warnings: payload.warnings ?? [],
      };
    });
  }

  private handleRecover(meetingId: string, recoveryKey: string, attempt?: string) {
    const invalidRecovery = new AppError(401, 'RECOVERY_INVALID', '恢复密钥无效或已更换。');
    if (!this.hasSchema()) throw invalidRecovery;

    const issueSecret = (purpose: 'key' | 'grant') => attempt
      ? createHmac('sha256', recoveryKey).update(`console-lite:recover:${purpose}:${meetingId}:${attempt}`).digest('base64url')
      : newSecret();
    const replacementKey = issueSecret('key');
    const replacementHash = digest(replacementKey);
    const token = issueSecret('grant');
    const suppliedHash = Buffer.from(digest(recoveryKey));
    const now = Date.now();

    return this.ctx.storage.transactionSync(() => {
      const meeting = this.getMeeting();
      if (!meeting || meeting.id !== meetingId) throw invalidRecovery;
      const storedHash = Buffer.from(meeting.recovery_hash);
      if (storedHash.length !== suppliedHash.length || !timingSafeEqual(storedHash, suppliedHash)) {
        const repBuf = Buffer.from(replacementHash);
        if (!attempt || !meeting.recovery_retry_expires_at || meeting.recovery_retry_expires_at <= now
            || storedHash.length !== repBuf.length || !timingSafeEqual(storedHash, repBuf)) {
          throw invalidRecovery;
        }
        const grant = this.findGrantByToken(token);
        if (grant?.role !== 'owner') throw invalidRecovery;
        return { meeting, token, recoveryKey: replacementKey, snapshot: buildSnapshot(meeting, grant, now), rotated: false };
      }

      const retryUntil = attempt ? now + RETRY_WINDOW_MS : null;
      this.ctx.storage.sql.exec(
        'UPDATE meeting SET recovery_hash = ?, recovery_retry_expires_at = ?, updated_at = ? WHERE pk = 1',
        replacementHash, retryUntil, now,
      );
      this.ctx.storage.sql.exec('UPDATE grants SET revoked_at = ? WHERE revoked_at IS NULL', now);
      this.ctx.storage.sql.exec('UPDATE invitations SET revoked_at = ? WHERE used_at IS NULL AND revoked_at IS NULL', now);
      const { grant } = this.insertGrant('owner', now, null, null, token);
      const updated: MeetingRow = {
        ...meeting,
        recovery_hash: replacementHash,
        recovery_retry_expires_at: retryUntil,
        updated_at: now,
      };
      return { meeting: updated, token, recoveryKey: replacementKey, snapshot: buildSnapshot(updated, grant, now), rotated: true };
    });
  }

  private issueInviteInTx(
    meeting: MeetingRow,
    invitation: InvitationRequest,
    now: number,
    options?: { seats?: Seat[]; touchMeeting?: boolean },
  ) {
    if (meeting.archived_at) throw archivedMeeting();
    const seats = options?.seats ?? normalizeSeats(meeting.seats);
    const token = formatScopedInviteToken(meeting.id, newSecret());
    let seatId: string | null = null;
    let seatName: string | null = null;
    if (invitation.role === 'voter') {
      const seat = findSeat(seats, invitation);
      if (!seat) throw new AppError(404, 'SEAT_NOT_FOUND', '未找到此席位。');
      seatId = seat.id;
      seatName = seat.name;
      this.ctx.storage.sql.exec(
        `UPDATE invitations SET revoked_at = ?
         WHERE role = 'voter' AND used_at IS NULL AND revoked_at IS NULL
           AND (seat_id = ? OR (seat_id IS NULL AND seat_name = ?))`,
        now, seatId, seatName,
      );
    }
    const inviteId = randomUUID();
    const expiresAt = now + INVITE_TTL_MS;
    this.ctx.storage.sql.exec(
      `INSERT INTO invitations (token_hash, id, role, expires_at, used_at, revoked_at, redemption_hash, seat_id, seat_name)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      digest(token), inviteId, invitation.role, expiresAt, seatId, seatName,
    );
    if (options?.touchMeeting !== false) {
      this.ctx.storage.sql.exec('UPDATE meeting SET updated_at = ? WHERE pk = 1', now);
    }
    return {
      ...inviteDetails({ id: inviteId, role: invitation.role, expires_at: expiresAt, seat_id: seatId, seat_name: seatName }, seats),
      token,
    };
  }

  private handleCreateInvite(grantToken: string, invitation: InvitationRequest) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const { meeting } = this.requireOwner(grantToken);
      const issued = this.issueInviteInTx(meeting, invitation, now);
      return { issued, meeting: { ...meeting, updated_at: now } };
    });
  }

  private handleBatchInvites(grantToken: string, input: BatchInviteRequest) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const { meeting } = this.requireOwner(grantToken);
      if (meeting.archived_at) throw archivedMeeting();
      const seats = normalizeSeats(meeting.seats);
      let targets: Seat[];
      if (input.scope === 'present') targets = seats.filter((seat) => isPresentStatus(seat.status));
      else if (input.scope === 'all') targets = seats;
      else {
        const selected = new Set(input.seatIds ?? []);
        targets = seats.filter((seat) => selected.has(seat.id));
      }

      let skippedJoined = 0;
      if (input.skipJoined !== false && targets.length > 0) {
        const joined = this.ctx.storage.sql.exec<{ seat_id: string | null; seat_name: string | null }>(
          "SELECT seat_id, seat_name FROM grants WHERE role = 'voter' AND revoked_at IS NULL",
        ).toArray();
        const joinedIds = new Set(joined.map((item) => item.seat_id).filter((v): v is string => Boolean(v)));
        const joinedNames = new Set(joined.filter((item) => !item.seat_id && item.seat_name).map((item) => item.seat_name!));
        const filtered: Seat[] = [];
        for (const seat of targets) {
          if (joinedIds.has(seat.id) || joinedNames.has(seat.name)) skippedJoined += 1;
          else filtered.push(seat);
        }
        targets = filtered;
      }

      if (targets.length === 0) {
        return { result: { invitations: [], skippedJoined }, meeting };
      }

      const invitations = targets.map((seat) =>
        this.issueInviteInTx(meeting, { role: 'voter', seatId: seat.id }, now, { seats, touchMeeting: false }),
      );
      this.ctx.storage.sql.exec('UPDATE meeting SET updated_at = ? WHERE pk = 1', now);
      return { result: { invitations, skippedJoined }, meeting: { ...meeting, updated_at: now } };
    });
  }

  private handleListInvites(grantToken: string) {
    const now = Date.now();
    const { meeting } = this.requireOwner(grantToken);
    const seats = normalizeSeats(meeting.seats);
    const rows = this.ctx.storage.sql.exec<InviteRow>(
      `SELECT token_hash, id, role, expires_at, used_at, revoked_at, redemption_hash, seat_id, seat_name
       FROM invitations
       WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
       ORDER BY expires_at DESC, id`,
      now,
    ).toArray();
    return rows.map((row) => inviteDetails(row, seats));
  }

  private handleChangeInvite(grantToken: string, inviteId: string, reissue: boolean) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const { meeting } = this.requireOwner(grantToken);
      const rows = this.ctx.storage.sql.exec<InviteRow>(
        `SELECT token_hash, id, role, expires_at, used_at, revoked_at, redemption_hash, seat_id, seat_name
         FROM invitations
         WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
        inviteId, now,
      ).toArray();
      const row = rows[0];
      if (!row) throw new AppError(409, 'INVITE_UNAVAILABLE', '此邀请已使用、已过期或已撤销。');
      this.ctx.storage.sql.exec('UPDATE invitations SET revoked_at = ? WHERE id = ?', now, inviteId);
      if (reissue) {
        const request: InvitationRequest = row.role === 'voter'
          ? (row.seat_id ? { role: 'voter', seatId: row.seat_id } : { role: 'voter', seat: row.seat_name! })
          : { role: row.role };
        const issued = this.issueInviteInTx(meeting, request, now);
        return { issued, meeting: { ...meeting, updated_at: now } };
      }
      this.ctx.storage.sql.exec('UPDATE meeting SET updated_at = ? WHERE pk = 1', now);
      return { issued: undefined, meeting: { ...meeting, updated_at: now } };
    });
  }

  private handleRedeemInvite(token: string, attempt?: string) {
    const invalidInvite = new AppError(404, 'INVITE_INVALID', '邀请已过期、已使用或已撤销。');
    if (!this.hasSchema()) throw invalidInvite;

    const hash = digest(token);
    const attemptHash = attempt ? digest(attempt) : null;
    const grantToken = attempt
      ? createHmac('sha256', token).update(`console-lite:invite-grant:${attempt}`).digest('base64url')
      : undefined;
    const now = Date.now();

    return this.ctx.storage.transactionSync(() => {
      const meeting = this.getMeeting();
      if (!meeting) throw invalidInvite;
      const rows = this.ctx.storage.sql.exec<InviteRow>(
        'SELECT token_hash, id, role, expires_at, used_at, revoked_at, redemption_hash, seat_id, seat_name FROM invitations WHERE token_hash = ?',
        hash,
      ).toArray();
      const invite = rows[0];
      if (!invite) throw invalidInvite;

      const seats = normalizeSeats(meeting.seats);
      if (invite.used_at !== null || invite.revoked_at !== null || invite.expires_at <= now) {
        if (!grantToken || !attemptHash || invite.revoked_at !== null || invite.redemption_hash !== attemptHash
            || !invite.used_at || invite.used_at <= now - RETRY_WINDOW_MS) {
          throw invalidInvite;
        }
        const existingGrant = this.findGrantByToken(grantToken);
        if (!existingGrant) throw invalidInvite;
        return { meeting, token: grantToken, snapshot: buildSnapshot(meeting, existingGrant, now), replacedVoter: false };
      }

      let seatId: string | null = null;
      let seatName: string | null = null;
      let replacedVoter = false;
      if (invite.role === 'voter') {
        const seat = findSeat(seats, { seatId: invite.seat_id ?? undefined, seat: invite.seat_name ?? undefined });
        if (!seat) throw invalidInvite;
        seatId = seat.id;
        seatName = seat.name;
        const before = this.ctx.storage.sql.exec<{ c: number }>(
          "SELECT count(*) as c FROM grants WHERE role = 'voter' AND revoked_at IS NULL AND (seat_id = ? OR (seat_id IS NULL AND seat_name = ?))",
          seatId, seatName,
        ).one().c;
        if (before > 0) {
          replacedVoter = true;
          this.ctx.storage.sql.exec(
            `UPDATE grants SET revoked_at = ?
             WHERE role = 'voter' AND revoked_at IS NULL AND (seat_id = ? OR (seat_id IS NULL AND seat_name = ?))`,
            now, seatId, seatName,
          );
        }
      }

      this.ctx.storage.sql.exec(
        'UPDATE invitations SET used_at = ?, redemption_hash = ? WHERE token_hash = ?',
        now, attemptHash, hash,
      );
      const issued = this.insertGrant(invite.role, now, seatId, seatName, grantToken);
      this.ctx.storage.sql.exec('UPDATE meeting SET updated_at = ? WHERE pk = 1', now);
      const updated: MeetingRow = { ...meeting, updated_at: now };
      return { meeting: updated, token: issued.token, snapshot: buildSnapshot(updated, issued.grant, now), replacedVoter };
    });
  }

  private handleListDevices(token: string) {
    const { meeting, grant: own } = this.requireOwner(token);
    const seats = normalizeSeats(meeting.seats);
    const rows = this.ctx.storage.sql.exec<GrantRow>(
      'SELECT id, role, token_hash, seat_id, seat_name, created_at, revoked_at FROM grants WHERE revoked_at IS NULL ORDER BY created_at, id',
    ).toArray();
    return rows.map((row) => {
      const resolved = row.role === 'voter' ? resolveSeatName(seats, row.seat_id, row.seat_name) : null;
      return {
        id: row.id,
        role: row.role,
        ...(resolved ? { seat: resolved } : {}),
        ...(row.seat_id ? { seatId: row.seat_id } : {}),
        createdAt: row.created_at,
        current: row.id === own.id,
      };
    });
  }

  private handleRevokeDevice(token: string, grantId: string) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const { meeting } = this.requireOwner(token);
      const found = this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM grants WHERE id = ?', grantId).toArray();
      if (!found.length) throw new AppError(404, 'DEVICE_NOT_FOUND', '未找到此设备。');
      this.ctx.storage.sql.exec('UPDATE grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', now, grantId);
      this.ctx.storage.sql.exec('UPDATE meeting SET updated_at = ? WHERE pk = 1', now);
      return { ...meeting, updated_at: now };
    });
  }

  private handleCommand(token: string, request: CommandRequest) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const { meeting, grant } = this.requireGrant(token);
      if (grant.role === 'projector') throw new AppError(403, 'FORBIDDEN', '投影设备只能读取已发布的内容。');
      const { command } = request;
      if ((grant.role === 'voter') !== (command.type === 'votes.cast')) {
        throw new AppError(403, 'FORBIDDEN', '仅对应席位的终端可以提交电子选票。');
      }
      const changesLifecycle = command.type === 'meeting.archive' || command.type === 'meeting.reopen';
      if (changesLifecycle && grant.role !== 'owner') {
        throw new AppError(403, 'FORBIDDEN', '只有管理设备可以封存或重新开放会议。');
      }

      const storedRequestObj = request.expectedBallotVersion === undefined
        ? request.command
        : { ...request.command, expectedBallotVersion: request.expectedBallotVersion };
      const storedRequest = canonicalJson(storedRequestObj);

      const previousRows = this.ctx.storage.sql.exec<CommandRow>(
        'SELECT id, grant_id, expected_revision, request, result FROM commands WHERE id = ?',
        request.commandId,
      ).toArray();
      if (previousRows.length) {
        const prev = previousRows[0]!;
        if (prev.grant_id !== grant.id || prev.expected_revision !== request.expectedRevision || prev.request !== storedRequest) {
          throw new AppError(409, 'COMMAND_ID_REUSED', '此指令编号已被使用。');
        }
        const cached = JSON.parse(prev.result) as Snapshot;
        if (cached.role !== 'owner' && cached.role !== 'editor') {
          return { snapshot: { ...cached, serverNow: now }, meeting, changed: false, lifecycleChanged: false };
        }
        return {
          snapshot: {
            ...cached,
            timers: normalizeTimers(cached.timers, cached.draft),
            seats: cached.seats ?? [],
            rosterRevision: cached.rosterRevision ?? 0,
            speakerLists: cached.speakerLists ?? [],
            votes: cached.votes ?? [],
            files: cached.files ?? [],
            serverNow: now,
          },
          meeting,
          changed: false,
          lifecycleChanged: false,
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

      let snapshot: Snapshot;
      let updatedMeeting: MeetingRow = meeting;

      if (changesLifecycle) {
        const archive = command.type === 'meeting.archive';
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
        const pubChanged = published !== meeting.published || publishedSpeakerList !== meeting.published_speaker_list;
        const nextRev = meeting.revision + 1;
        const nextPubRev = meeting.publication_revision + Number(pubChanged);
        const archivedAt = archive ? now : null;
        this.ctx.storage.sql.exec(
          `UPDATE meeting SET archived_at = ?, draft = ?, timers = ?, published = ?, revision = ?, publication_revision = ?,
             speaker_lists = ?, published_speaker_list = ?, updated_at = ? WHERE pk = 1`,
          archivedAt, JSON.stringify(draft), JSON.stringify(timers), published ? JSON.stringify(published) : null,
          nextRev, nextPubRev, JSON.stringify(speakerLists), publishedSpeakerList ? JSON.stringify(publishedSpeakerList) : null, now,
        );
        if (archive) {
          this.ctx.storage.sql.exec('UPDATE invitations SET revoked_at = ? WHERE used_at IS NULL AND revoked_at IS NULL', now);
        }
        updatedMeeting = {
          ...meeting,
          archived_at: archivedAt,
          draft,
          timers,
          published,
          revision: nextRev,
          publication_revision: nextPubRev,
          speaker_lists: speakerLists,
          published_speaker_list: publishedSpeakerList,
          updated_at: now,
        };
        snapshot = buildSnapshot(updatedMeeting, grant, now);
      } else if (command.type === 'votes.cast') {
        const expectedVersion = request.expectedBallotVersion ?? request.expectedRevision;
        const seatName = resolveSeatName(normalizeSeats(meeting.seats), grant.seat_id, grant.seat_name);
        const votes = castVote(meeting.votes, command, grant.seat_id, seatName, expectedVersion);
        if (votes !== meeting.votes) {
          const shown = meeting.published_vote;
          const publishedVote = shown?.voteId === command.voteId && shown.round === command.round
            ? getVoteFrame(getVote(votes, command.voteId), command.round) : shown;
          const pubChanged = publishedVote !== shown;
          this.ctx.storage.sql.exec(
            `UPDATE meeting SET revision = revision + 1, votes = ?, published_vote = ?,
               publication_revision = publication_revision + ?, updated_at = ? WHERE pk = 1`,
            JSON.stringify(votes), publishedVote ? JSON.stringify(publishedVote) : null, Number(pubChanged), now,
          );
          updatedMeeting = {
            ...meeting,
            revision: meeting.revision + 1,
            votes,
            published_vote: publishedVote,
            publication_revision: meeting.publication_revision + Number(pubChanged),
            updated_at: now,
          };
        }
        snapshot = buildSnapshot(updatedMeeting, grant, now);
      } else {
        const current = buildSnapshot(meeting, grant, now);
        if (current.role !== 'owner' && current.role !== 'editor') {
          throw new AppError(403, 'FORBIDDEN', '只有控制设备可以执行此指令。');
        }
        const fileBeforeDelete = command.type === 'files.delete'
          ? (meeting.files ?? []).find((item) => item.id === command.fileId)
          : undefined;
        const { votes, ...next } = applyCommand({ ...current, votes: meeting.votes }, request, now);
        const attendanceChanged = current.attendance?.seatCount !== next.attendance?.seatCount
          || current.attendance?.presentCount !== next.attendance?.presentCount
          || current.attendance?.votingCount !== next.attendance?.votingCount;
        const publishes = attendanceChanged || current.published !== next.published
          || current.publishedSpeakerList !== next.publishedSpeakerList || current.publishedVote !== next.publishedVote
          || current.publishedFile !== next.publishedFile
          || command.type === 'projection.publish' || command.type === 'projection.clear';
        this.ctx.storage.sql.exec(
          `UPDATE meeting SET revision = ?, draft = ?, timers = ?, published = ?, publication_revision = publication_revision + ?,
             seats = ?, roster_revision = ?, speaker_lists = ?, published_speaker_list = ?,
             votes = ?, published_vote = ?, files = ?, published_file = ?, updated_at = ? WHERE pk = 1`,
          next.revision, JSON.stringify(next.draft), JSON.stringify(next.timers),
          next.published ? JSON.stringify(next.published) : null, Number(publishes),
          JSON.stringify(next.seats), next.rosterRevision, JSON.stringify(next.speakerLists),
          next.publishedSpeakerList ? JSON.stringify(next.publishedSpeakerList) : null,
          JSON.stringify(votes), next.publishedVote ? JSON.stringify(next.publishedVote) : null,
          JSON.stringify(next.files), next.publishedFile ? JSON.stringify(next.publishedFile) : null, now,
        );

        if (fileBeforeDelete) {
          const blobKey = this.lookupFileBlobKey(meeting.id, fileBeforeDelete);
          this.ctx.storage.sql.exec('DELETE FROM file_blobs WHERE file_id = ?', fileBeforeDelete.id);
          // 在事务内同步落盘待删键，避免 DO 在响应后、FILES.delete 完成前中断丢失跟踪
          this.enqueuePendingR2Deletes([blobKey], now);
        }

        if (command.type === 'seats.replace') {
          const retainedIds = new Set(next.seats.map(({ id }) => id));
          const retainedNames = new Set(next.seats.map(({ name }) => name));
          const previousSeats = normalizeSeats(meeting.seats);
          const removedIds = new Set(previousSeats.filter((seat) => seat.id && !retainedIds.has(seat.id)).map((seat) => seat.id));
          const removedNames = new Set(previousSeats.filter((seat) => !retainedNames.has(seat.name)).map((seat) => seat.name));
          if (removedIds.size || removedNames.size) {
            const voterGrants = this.ctx.storage.sql.exec<GrantRow>(
              "SELECT id, role, token_hash, seat_id, seat_name, created_at, revoked_at FROM grants WHERE role = 'voter' AND revoked_at IS NULL",
            ).toArray();
            for (const row of voterGrants) {
              const removed = row.seat_id ? removedIds.has(row.seat_id) : (row.seat_name ? removedNames.has(row.seat_name) : false);
              if (removed) this.ctx.storage.sql.exec('UPDATE grants SET revoked_at = ? WHERE id = ?', now, row.id);
            }
            const voterInvites = this.ctx.storage.sql.exec<InviteRow>(
              "SELECT token_hash, id, role, expires_at, used_at, revoked_at, redemption_hash, seat_id, seat_name FROM invitations WHERE role = 'voter' AND used_at IS NULL AND revoked_at IS NULL",
            ).toArray();
            for (const row of voterInvites) {
              const removed = row.seat_id ? removedIds.has(row.seat_id) : (row.seat_name ? removedNames.has(row.seat_name) : false);
              if (removed) this.ctx.storage.sql.exec('UPDATE invitations SET revoked_at = ? WHERE id = ?', now, row.id);
            }
          }
        }

        if (command.type === 'seats.rename' && next.seats !== current.seats) {
          this.ctx.storage.sql.exec(
            "UPDATE grants SET seat_name = ? WHERE role = 'voter' AND seat_id = ? AND revoked_at IS NULL",
            command.name, command.seatId,
          );
          this.ctx.storage.sql.exec(
            "UPDATE invitations SET seat_name = ? WHERE role = 'voter' AND seat_id = ? AND used_at IS NULL AND revoked_at IS NULL",
            command.name, command.seatId,
          );
        }

        updatedMeeting = {
          ...meeting,
          revision: next.revision,
          draft: next.draft,
          timers: next.timers,
          published: next.published,
          publication_revision: meeting.publication_revision + Number(publishes),
          seats: next.seats,
          roster_revision: next.rosterRevision,
          speaker_lists: next.speakerLists,
          published_speaker_list: next.publishedSpeakerList ?? null,
          votes,
          published_vote: next.publishedVote ?? null,
          files: next.files,
          published_file: next.publishedFile ?? null,
          updated_at: now,
        };
        snapshot = { ...next, votes: votes === meeting.votes ? current.votes : summarizeVotes(votes) };
      }

      this.ctx.storage.sql.exec(
        'INSERT INTO commands (id, grant_id, expected_revision, request, result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        request.commandId, grant.id, request.expectedRevision, storedRequest, JSON.stringify(snapshot), now,
      );
      if (meeting.revision % 25 === 0) {
        this.pruneOldCommands(now);
      }
      return { snapshot, meeting: updatedMeeting, changed: true, lifecycleChanged: changesLifecycle };
    });
  }

  private handlePrepareUpload(token: string, declaredSizeBytes?: number) {
    const { meeting, grant } = this.requireGrant(token);
    if (grant.role !== 'owner' && grant.role !== 'editor') {
      throw new AppError(403, 'FORBIDDEN', '此设备没有上传资料的权限。');
    }
    if (meeting.archived_at) throw archivedMeeting();
    const existing = meeting.files ?? [];
    const usedBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);
    const added = typeof declaredSizeBytes === 'number' && Number.isFinite(declaredSizeBytes) && declaredSizeBytes > 0
      ? declaredSizeBytes
      : 0;
    if (existing.length >= maxMeetingFileCount || usedBytes + added > maxMeetingFileBytes) {
      throw new AppError(409, 'FILE_LIMIT', '会议资料数量或总容量已达到上限。');
    }
    const fileId = randomUUID();
    const blobId = randomUUID();
    return { fileId, version: 1, r2Key: r2FileKey(meeting.id, fileId, 1, blobId) };
  }

  private handleCommitUpload(
    token: string,
    input: { fileId: string; r2Key: string; name: string; kind: MeetingFileKind; mimeType: string; sizeBytes: number; pageCount: number },
  ) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const { meeting, grant } = this.requireGrant(token);
      if (grant.role !== 'owner' && grant.role !== 'editor') {
        throw new AppError(403, 'FORBIDDEN', '此设备没有上传资料的权限。');
      }
      if (meeting.archived_at) throw archivedMeeting();
      const existing = meeting.files ?? [];
      const usedBytes = existing.reduce((sum, item) => sum + item.sizeBytes, 0);
      if (existing.length >= maxMeetingFileCount || usedBytes + input.sizeBytes > maxMeetingFileBytes) {
        throw new AppError(409, 'FILE_LIMIT', '会议资料数量或总容量已达到上限。');
      }
      const file: MeetingFile = {
        id: input.fileId,
        name: input.name,
        kind: input.kind,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        pageCount: input.kind === 'pdf' ? input.pageCount : 1,
        version: 1,
        createdAt: now,
      };
      const files = [...existing, file];
      const nextRev = meeting.revision + 1;
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO file_blobs (file_id, r2_key) VALUES (?, ?)', file.id, input.r2Key);
      this.ctx.storage.sql.exec(
        'UPDATE meeting SET files = ?, revision = ?, updated_at = ? WHERE pk = 1',
        JSON.stringify(files), nextRev, now,
      );
      const updated: MeetingRow = { ...meeting, files, revision: nextRev, updated_at: now };
      return { file, snapshot: buildSnapshot(updated, grant, now), meeting: updated };
    });
  }

  private handlePrepareReplace(token: string, fileId: string, kind: MeetingFileKind, declaredSizeBytes?: number) {
    const { meeting, grant } = this.requireGrant(token);
    if (grant.role !== 'owner' && grant.role !== 'editor') {
      throw new AppError(403, 'FORBIDDEN', '此设备没有更新资料的权限。');
    }
    if (meeting.archived_at) throw archivedMeeting();
    const existing = meeting.files ?? [];
    const target = existing.find((item) => item.id === fileId);
    if (!target) throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
    if (target.kind !== kind) throw new AppError(400, 'FILE_KIND_MISMATCH', '原地替换资料时必须上传相同类型的文件。');
    const otherBytes = existing.reduce((sum, item) => sum + (item.id === fileId ? 0 : item.sizeBytes), 0);
    const added = typeof declaredSizeBytes === 'number' && Number.isFinite(declaredSizeBytes) && declaredSizeBytes > 0
      ? declaredSizeBytes
      : 0;
    if (otherBytes + added > maxMeetingFileBytes) {
      throw new AppError(409, 'FILE_LIMIT', '会议资料总容量已达到上限。');
    }
    const oldVersion = target.version ?? 1;
    const nextVersion = oldVersion + 1;
    const blobId = randomUUID();
    return {
      oldVersion,
      nextVersion,
      r2Key: r2FileKey(meeting.id, fileId, nextVersion, blobId),
    };
  }

  private handleCommitReplace(
    token: string,
    fileId: string,
    input: { expectedOldVersion: number; r2Key: string; kind: MeetingFileKind; mimeType: string; sizeBytes: number; pageCount: number },
  ) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const { meeting, grant } = this.requireGrant(token);
      if (grant.role !== 'owner' && grant.role !== 'editor') {
        throw new AppError(403, 'FORBIDDEN', '此设备没有更新资料的权限。');
      }
      if (meeting.archived_at) throw archivedMeeting();
      const existing = meeting.files ?? [];
      const targetIndex = existing.findIndex((item) => item.id === fileId);
      if (targetIndex < 0) throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
      const target = existing[targetIndex]!;
      const currentVersion = target.version ?? 1;
      if (currentVersion !== input.expectedOldVersion) {
        throw new AppError(409, 'STALE_REVISION', '此资料已被其他设备更新，请刷新后重试。');
      }
      if (target.kind !== input.kind) {
        throw new AppError(400, 'FILE_KIND_MISMATCH', '原地替换资料时必须上传相同类型的文件。');
      }
      const otherBytes = existing.reduce((sum, item) => sum + (item.id === fileId ? 0 : item.sizeBytes), 0);
      if (otherBytes + input.sizeBytes > maxMeetingFileBytes) {
        throw new AppError(409, 'FILE_LIMIT', '会议资料总容量已达到上限。');
      }

      const oldR2Key = this.lookupFileBlobKey(meeting.id, target);
      const nextVersion = currentVersion + 1;
      const nextPageCount = input.kind === 'pdf' ? input.pageCount : 1;
      const updatedFile: MeetingFile = {
        ...target,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        pageCount: nextPageCount,
        version: nextVersion,
      };
      const files = existing.with(targetIndex, updatedFile);
      const nextRev = meeting.revision + 1;
      let publishedFile = meeting.published_file;
      let pubChanged = false;
      if (publishedFile?.fileId === fileId) {
        publishedFile = {
          ...publishedFile,
          mimeType: updatedFile.mimeType,
          pageCount: nextPageCount,
          page: input.kind === 'pdf' ? Math.min(publishedFile.page, nextPageCount) : 1,
          version: nextVersion,
          ...(input.kind === 'markdown' ? { scrollRatio: 0 } : {}),
        };
        pubChanged = true;
      }
      const nextPubRev = meeting.publication_revision + Number(pubChanged);
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO file_blobs (file_id, r2_key) VALUES (?, ?)', fileId, input.r2Key);
      this.ctx.storage.sql.exec(
        'UPDATE meeting SET files = ?, published_file = ?, revision = ?, publication_revision = ?, updated_at = ? WHERE pk = 1',
        JSON.stringify(files), publishedFile ? JSON.stringify(publishedFile) : null, nextRev, nextPubRev, now,
      );
      // 在事务内同步落盘旧对象待删键，避免 DO 在响应后、FILES.delete 完成前中断丢失跟踪
      this.enqueuePendingR2Deletes([oldR2Key], now);
      const updated: MeetingRow = {
        ...meeting,
        files,
        published_file: publishedFile,
        revision: nextRev,
        publication_revision: nextPubRev,
        updated_at: now,
      };
      return {
        file: updatedFile,
        snapshot: buildSnapshot(updated, grant, now),
        meeting: updated,
      };
    });
  }

  private handleAuthorizeFileRead(token: string, fileId: string, download: boolean) {
    const meta = this.getFileReadMeta(fileId);
    if (!meta) throw accessRequired();
    const grant = this.findGrantByToken(token);
    if (!grant) throw accessRequired();
    if (grant.role === 'voter') throw new AppError(403, 'FORBIDDEN', '席位终端无权访问会议资料。');
    if (grant.role === 'projector') {
      const publishedFile = meta.published_file ? JSON.parse(meta.published_file) as PublishedFile : null;
      if (download || publishedFile?.fileId !== fileId) {
        throw new AppError(403, 'FORBIDDEN', '投影设备只能读取当前已发布的资料。');
      }
    }
    const files = JSON.parse(meta.files) as MeetingFile[];
    const file = files.find((item) => item.id === fileId);
    if (!file) throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
    const version = file.version ?? 1;
    const etag = version > 1 ? `"${file.id}-v${version}"` : `"${file.id}"`;
    return {
      name: file.name,
      mimeType: file.mimeType,
      version,
      etag,
      r2Key: meta.r2_key ?? r2FileKey(meta.id, file.id, version),
    };
  }

  private handleReadVote(token: string, voteId: string) {
    const { meeting, grant } = this.requireGrant(token);
    if (grant.role !== 'owner' && grant.role !== 'editor') {
      throw new AppError(403, 'FORBIDDEN', '此设备没有查看逐席记录的权限。');
    }
    const vote = meeting.votes.find((item) => item.id === voteId);
    if (!vote) throw new AppError(404, 'VOTE_NOT_FOUND', '未找到此表决。');
    return { title: meeting.title, vote };
  }

  private handleMeetingRecord(token: string): MeetingRecord {
    const { meeting } = this.requireOwner(token);
    return {
      title: meeting.title,
      revision: meeting.revision,
      exportedAt: Date.now(),
      archivedAt: meeting.archived_at ?? undefined,
      seats: normalizeSeats(meeting.seats),
      speakerLists: meeting.speaker_lists,
      rounds: sealedRounds(meeting.votes),
      files: meeting.files ?? [],
    };
  }

  private handleBackup(token: string) {
    const { meeting } = this.requireOwner(token);
    return {
      format: 'console-lite-cloud-backup' as const,
      version: 1 as const,
      exportedAt: Date.now(),
      meeting: {
        id: meeting.id,
        title: meeting.title,
        revision: meeting.revision,
        createdAt: meeting.created_at,
        updatedAt: meeting.updated_at,
        ...(meeting.archived_at ? { archivedAt: meeting.archived_at } : {}),
        draft: meeting.draft,
        timers: normalizeTimers(meeting.timers, meeting.draft),
        published: meeting.published,
        seats: normalizeSeats(meeting.seats),
        rosterRevision: meeting.roster_revision,
        speakerLists: meeting.speaker_lists,
        publishedSpeakerList: meeting.published_speaker_list,
        votes: meeting.votes,
        publishedVote: meeting.published_vote,
        files: meeting.files ?? [],
        publishedFile: meeting.published_file,
      },
    };
  }

  /**
   * 两阶段持久化销毁第一阶段：同步事务内标记 deleting_at、吊销全部访问凭据并设兜底重试 Alarm，彻底阻断清理期间并发写入或重连。
   */
  private async markDeletingAndDisconnect(meetingId: string, closeReason: string): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (!this.hasSchema()) return;
      this.ctx.storage.sql.exec('UPDATE meeting SET deleting_at = COALESCE(deleting_at, ?) WHERE pk = 1', now);
      this.ctx.storage.sql.exec('UPDATE grants SET revoked_at = COALESCE(revoked_at, ?) WHERE revoked_at IS NULL', now);
      this.ctx.storage.sql.exec('UPDATE invitations SET revoked_at = COALESCE(revoked_at, ?) WHERE used_at IS NULL AND revoked_at IS NULL', now);
    });
    // 若下文 R2 清理出现临时抖动，60 秒后 Alarm 将幂等续删直至彻底完成
    await this.ctx.storage.setAlarm(now + DESTROY_RETRY_ALARM_MS);
    this.lastScheduledAlarmMs = null;
    this.lastAlarmArchivedAt = null;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(REVOKED_PAYLOAD);
        ws.close(4001, closeReason);
      } catch {
        // 忽略已断开连接
      }
    }
    await deleteR2Prefix(this.env.FILES, r2MeetingPrefix(meetingId));
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schemaReady = false;
    this.hasPendingDeletes = null;
    this.lastScheduledAlarmMs = null;
    this.lastAlarmArchivedAt = null;
  }

  override async alarm(): Promise<void> {
    const meeting = this.getRawMeeting();
    if (!meeting) return;
    if (meeting.deleting_at !== null) {
      await this.markDeletingAndDisconnect(meeting.id, 'deleted');
      return;
    }
    const deadline = this.computeExpirationMs(meeting);
    if (Date.now() < deadline) {
      await this.ctx.storage.setAlarm(deadline);
      this.lastScheduledAlarmMs = deadline;
      this.lastAlarmArchivedAt = meeting.archived_at;
      await this.deleteR2KeysBestEffort();
      return;
    }
    await this.markDeletingAndDisconnect(meeting.id, 'expired');
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === 'ping') {
      try { ws.send('pong'); } catch {}
      return;
    }
    // 协议仅接受纯文本 ping，拒绝任意多余消息以防恶意客户端反复唤醒休眠 DO
    try { ws.close(1008, 'unsupported_message'); } catch {}
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.close(1011, 'ws_error'); } catch {}
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
    try { ws.close(safeCode, reason); } catch {}
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const token = request.headers.get('X-Console-Token') ?? '';

      if (request.method === 'GET' && path === '/internal/ws') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return jsonResponse({ error: { code: 'INVALID_REQUEST', message: '需要 WebSocket 升级请求。' } }, 426);
        }
        const { meeting, grant } = this.requireGrant(token);
        if (
          this.ctx.getWebSockets().length >= MAX_WS_PER_MEETING
          || this.ctx.getWebSockets(grant.id).length >= MAX_WS_PER_DEVICE
        ) {
          throw new AppError(429, 'RATE_LIMITED', '实时连接数已达到上限，请稍后再试。');
        }
        const now = Date.now();
        const initial = buildSnapshot(meeting, grant, now);
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
        this.ctx.acceptWebSocket(server, [grant.id]);
        const attachment: WebSocketAttachment = {
          tokenHash: grant.token_hash,
          grantId: grant.id,
          role: grant.role,
          lastRevision: initial.revision,
          voterViewHash: voterViewDigest(initial),
        };
        server.serializeAttachment(attachment);
        server.send(JSON.stringify({ type: 'snapshot', snapshot: initial }));
        return new Response(null, { status: 101, webSocket: client });
      }

      if (request.method === 'POST' && path === '/internal/create') {
        const body = await request.json() as { meetingId: string; title: string };
        const created = this.handleCreate(body.meetingId, body.title);
        await this.scheduleRetentionAlarm(created.meeting, true);
        return jsonResponse({
          meetingId: created.meeting.id,
          token: created.token,
          recoveryKey: created.recoveryKey,
          snapshot: created.snapshot,
        }, 201);
      }

      if (request.method === 'POST' && path === '/internal/import-structured') {
        const body = await request.json() as { meetingId: string; payload: StructuredImportRequest };
        const created = this.handleStructuredImport(body.meetingId, body.payload);
        await this.scheduleRetentionAlarm(created.meeting, true);
        return jsonResponse({
          meetingId: created.meeting.id,
          token: created.token,
          recoveryKey: created.recoveryKey,
          snapshot: created.snapshot,
          warnings: created.warnings,
        }, 201);
      }

      if (request.method === 'POST' && path === '/internal/recover') {
        const body = await request.json() as { meetingId: string; recoveryKey: string; attempt?: string };
        const recovered = this.handleRecover(body.meetingId, body.recoveryKey, body.attempt);
        if (recovered.rotated) this.broadcastUpdates(recovered.meeting);
        await this.scheduleRetentionAlarm(recovered.meeting);
        return jsonResponse({
          meetingId: recovered.meeting.id,
          token: recovered.token,
          recoveryKey: recovered.recoveryKey,
          snapshot: recovered.snapshot,
        });
      }

      if (request.method === 'POST' && path === '/internal/invites/redeem') {
        const body = await request.json() as { token: string; attempt?: string };
        const redeemed = this.handleRedeemInvite(body.token, body.attempt);
        if (redeemed.replacedVoter) this.broadcastUpdates(redeemed.meeting);
        await this.scheduleRetentionAlarm(redeemed.meeting);
        return jsonResponse({
          meetingId: redeemed.meeting.id,
          token: redeemed.token,
          snapshot: redeemed.snapshot,
        });
      }

      if (request.method === 'GET' && path === '/internal/snapshot') {
        const { meeting, grant } = this.requireGrant(token);
        return jsonResponse(buildSnapshot(meeting, grant, Date.now()));
      }

      if (request.method === 'DELETE' && path === '/internal/meeting') {
        const { meeting } = this.requireOwner(token);
        await this.markDeletingAndDisconnect(meeting.id, 'deleted');
        return new Response(null, { status: 204 });
      }

      if (request.method === 'POST' && path === '/internal/commands') {
        const body = await request.json() as CommandRequest;
        const result = this.handleCommand(token, body);
        if (result.changed) {
          this.broadcastUpdates(result.meeting);
          await this.scheduleRetentionAlarm(result.meeting, result.lifecycleChanged);
          if (this.hasPendingDeletes !== false) {
            this.ctx.waitUntil(this.deleteR2KeysBestEffort());
          }
        }
        return jsonResponse({ snapshot: result.snapshot });
      }

      if (request.method === 'POST' && path === '/internal/invites') {
        const body = await request.json() as InvitationRequest;
        const { issued, meeting } = this.handleCreateInvite(token, body);
        await this.scheduleRetentionAlarm(meeting);
        return jsonResponse(issued, 201);
      }

      if (request.method === 'POST' && path === '/internal/invites/batch') {
        const body = await request.json() as BatchInviteRequest;
        const { result, meeting } = this.handleBatchInvites(token, body);
        await this.scheduleRetentionAlarm(meeting);
        return jsonResponse(result, 201);
      }

      if (request.method === 'GET' && path === '/internal/invites') {
        return jsonResponse({ invites: this.handleListInvites(token) });
      }

      const inviteAction = path.match(/^\/internal\/invites\/([^/]+)(\/reissue)?$/);
      if (inviteAction) {
        const inviteId = decodePathParam(inviteAction[1]!);
        const isReissue = Boolean(inviteAction[2]);
        if (isReissue && request.method === 'POST') {
          const { issued, meeting } = this.handleChangeInvite(token, inviteId, true);
          await this.scheduleRetentionAlarm(meeting);
          return jsonResponse(issued, 201);
        }
        if (!isReissue && request.method === 'DELETE') {
          const { meeting } = this.handleChangeInvite(token, inviteId, false);
          await this.scheduleRetentionAlarm(meeting);
          return new Response(null, { status: 204 });
        }
      }

      if (request.method === 'GET' && path === '/internal/devices') {
        return jsonResponse({ devices: this.handleListDevices(token) });
      }

      const deviceDelete = path.match(/^\/internal\/devices\/([^/]+)$/);
      if (deviceDelete && request.method === 'DELETE') {
        const meeting = this.handleRevokeDevice(token, decodePathParam(deviceDelete[1]!));
        this.broadcastUpdates(meeting);
        await this.scheduleRetentionAlarm(meeting);
        return new Response(null, { status: 204 });
      }

      const voteRoundMatch = path.match(/^\/internal\/votes\/([^/]+)\/rounds\/(\d+)(\/csv)?$/);
      if (voteRoundMatch && request.method === 'GET') {
        const voteId = decodePathParam(voteRoundMatch[1]!);
        const round = Number(voteRoundMatch[2]!);
        const { title, vote } = this.handleReadVote(token, voteId);
        if (voteRoundMatch[3]) {
          const csv = ballotCsv(title, [recordedRound(vote, round)]);
          return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
        }
        return jsonResponse(getVoteFrame(vote, round));
      }

      if (request.method === 'GET' && path === '/internal/record/ballots.csv') {
        const record = this.handleMeetingRecord(token);
        return new Response(ballotCsv(record.title, record.rounds), {
          headers: { 'Content-Type': 'text/csv; charset=utf-8' },
        });
      }

      if (request.method === 'GET' && path === '/internal/record/meeting.html') {
        const record = this.handleMeetingRecord(token);
        return new Response(meetingRecordHtml(record), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      if (request.method === 'GET' && path === '/internal/record/backup.json') {
        return jsonResponse(this.handleBackup(token));
      }

      if (request.method === 'POST' && path === '/internal/files/prepare-upload') {
        const body = await request.json() as { sizeBytes?: number };
        return jsonResponse(this.handlePrepareUpload(token, body.sizeBytes));
      }

      if (request.method === 'POST' && path === '/internal/files/commit-upload') {
        const body = await request.json() as {
          fileId: string; r2Key: string; name: string; kind: MeetingFileKind; mimeType: string; sizeBytes: number; pageCount: number;
        };
        const committed = this.handleCommitUpload(token, body);
        this.broadcastUpdates(committed.meeting);
        await this.scheduleRetentionAlarm(committed.meeting);
        if (this.hasPendingDeletes !== false) {
          this.ctx.waitUntil(this.deleteR2KeysBestEffort());
        }
        return jsonResponse({ file: committed.file, snapshot: committed.snapshot }, 201);
      }

      const fileOp = path.match(/^\/internal\/files\/([^/]+)\/(prepare-replace|commit-replace|authorize-read)$/);
      if (fileOp && request.method === 'POST') {
        const fileId = decodePathParam(fileOp[1]!);
        const action = fileOp[2]!;
        if (action === 'prepare-replace') {
          const body = await request.json() as { kind: MeetingFileKind; sizeBytes?: number };
          return jsonResponse(this.handlePrepareReplace(token, fileId, body.kind, body.sizeBytes));
        }
        if (action === 'commit-replace') {
          const body = await request.json() as {
            expectedOldVersion: number; r2Key: string; kind: MeetingFileKind; mimeType: string; sizeBytes: number; pageCount: number;
          };
          const committed = this.handleCommitReplace(token, fileId, body);
          this.broadcastUpdates(committed.meeting);
          await this.scheduleRetentionAlarm(committed.meeting);
          if (this.hasPendingDeletes !== false) {
            this.ctx.waitUntil(this.deleteR2KeysBestEffort());
          }
          return jsonResponse({ file: committed.file, snapshot: committed.snapshot });
        }
        const body = await request.json() as { download?: boolean };
        return jsonResponse(this.handleAuthorizeFileRead(token, fileId, Boolean(body.download)));
      }

      return jsonResponse({ error: { code: 'NOT_FOUND', message: '未找到此内部接口。' } }, 404);
    } catch (error) {
      return errorResponse(error);
    }
  }
}
