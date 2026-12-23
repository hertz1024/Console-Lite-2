import express, { type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { ZodError } from 'zod';
import {
  accessRequired, AppError, commandBody, createBatchInvitesBody, createInviteBody, createMeetingBody,
  id, recoverMeetingBody, redeemInviteBody, replaceFileQuery, uploadFileQuery, voteRoundNumber, type Snapshot, type VoterSnapshot,
} from './model.js';
import {
  assertCanUpload, changeInvite, createBatchInvites, createInvite, createMeeting, deleteMeeting, executeCommand,
  importLegacyMeeting, inspectLegacyTar, listDevices, listInvites, openMeetingFileContent, readMeetingBackup,
  readMeetingRecord, readRoundRecord, readSnapshot, readVoteRound, recoverMeeting, redeemInvite,
  replaceMeetingFileStream, revokeDevice, uploadMeetingFileStream,
} from './meetings.js';
import { maxMeetingFileBytes } from './files.js';
import { createRateLimiter } from './ratelimit.js';
import { ballotCsv, meetingRecordHtml } from './records.js';
import { formatSnapshotFrame, MeetingUpdates } from './updates.js';

const cookieName = 'console_grant';
const cookieLifetime = 365 * 24 * 60 * 60 * 1_000;

export type AppOptions = {
  secureCookies?: boolean;
  webOrigin?: string;
  staticDir?: string;
  trustProxy?: boolean | number | string;
  rateLimits?: { windowMs?: number; create?: number; recover?: number; redeem?: number };
  sseLimits?: { perIp?: number; perMeeting?: number; total?: number };
};

const defaultCsp = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' blob: data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function parseHostHeader(host: string | undefined): string | null {
  if (!host || /[\s@/?#\\]/.test(host)) return null;
  try {
    const parsed = new URL(`http://${host}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.host;
  } catch {
    return null;
  }
}

function requireToken(request: Request): string {
  const cookie = request.headers.cookie?.split(';').find((item) => item.trim().startsWith(cookieName + '='));
  const token = cookie?.trim().slice(cookieName.length + 1);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw accessRequired();
  return token;
}

type VoterView = {
  title: string;
  seat: string;
  seatId: string | undefined;
  archivedAt: number | undefined;
  activeBallot: VoterSnapshot['activeBallot'];
};

type SseStream = {
  response: Response;
  cleanup: () => void;
  backpressureMisses: number;
};

function sameActiveBallot(a: VoterSnapshot['activeBallot'], b: VoterSnapshot['activeBallot']): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.voteId === b.voteId
    && a.title === b.title
    && a.round === b.round
    && a.ballot === b.ballot
    && a.version === b.version
    && a.canAbstain === b.canAbstain;
}

function sameVoterView(prev: VoterView | undefined, next: VoterSnapshot): boolean {
  if (!prev) return false;
  return prev.title === next.title
    && prev.seat === next.seat
    && prev.seatId === next.seatId
    && prev.archivedAt === next.archivedAt
    && sameActiveBallot(prev.activeBallot, next.activeBallot);
}

function sendSnapshot(response: Response, snapshot: Snapshot, frame?: string) {
  if (response.writableLength > 512 * 1024) {
    response.destroy();
    return;
  }
  response.write(frame ?? formatSnapshotFrame(snapshot));
}

async function streamSnapshots(
  pool: Pool,
  updates: MeetingUpdates,
  meetingId: string,
  token: string,
  response: Response,
  release: () => void,
  registerHeartbeat: (stream: SseStream) => void,
  unregisterHeartbeat: (stream: SseStream) => void,
) {
  let revision = -1;
  let buffered: Snapshot | null | undefined;
  let bufferedFrame: (() => string) | undefined;
  let voterView: VoterView | undefined;
  let stream: SseStream | undefined;

  function receive(snapshot: Snapshot | null, getFrame?: () => string) {
    if (response.destroyed || response.writableEnded) return;
    if (!response.headersSent) {
      buffered = snapshot;
      bufferedFrame = getFrame;
      return;
    }
    if (!snapshot) {
      response.end('event: revoked\ndata: {}\n\n');
      return;
    }
    if (snapshot.revision <= revision) return;
    revision = snapshot.revision;
    if (snapshot.role === 'voter') {
      if (sameVoterView(voterView, snapshot)) return;
      voterView = {
        title: snapshot.title,
        seat: snapshot.seat,
        seatId: snapshot.seatId,
        archivedAt: snapshot.archivedAt,
        activeBallot: snapshot.activeBallot,
      };
    }
    sendSnapshot(response, snapshot, getFrame?.());
  }

  if (response.destroyed || response.writableEnded) {
    release();
    return;
  }
  const subscription = updates.subscribe(meetingId, {
    token,
    receive,
    disconnect: () => {
      if (response.headersSent) response.end();
      else response.destroy();
    },
  });
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    subscription.unsubscribe();
    if (stream) {
      unregisterHeartbeat(stream);
      stream = undefined;
    }
    release();
  };
  response.once('close', cleanup);
  if (response.destroyed || response.writableEnded) {
    cleanup();
    return;
  }

  try {
    // Register LISTEN before the first read so a concurrent commit cannot be missed.
    await subscription.ready;
    if (response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    const initial = await readSnapshot(pool, meetingId, token);
    if (response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    if (buffered === null) throw accessRequired();
    const useBuffered = Boolean(buffered && buffered.revision > initial.revision);
    const latest = useBuffered ? buffered! : initial;
    const latestFrame = useBuffered ? bufferedFrame : undefined;
    buffered = undefined;
    bufferedFrame = undefined;
    response.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    response.write('retry: 1000\n\n');
    receive(latest, latestFrame);
    if (cleanedUp || response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    stream = { response, cleanup, backpressureMisses: 0 };
    registerHeartbeat(stream);
  } catch (error) {
    cleanup();
    if (!response.destroyed) throw error;
  }
}

function errorPayload(code: string, message: string) {
  return { error: { code, message } };
}

export function createApp(pool: Pool, options: AppOptions = {}) {
  const app = express();
  const updates = new MeetingUpdates(pool);
  app.disable('x-powered-by');
  if (options.trustProxy !== undefined) app.set('trust proxy', options.trustProxy);
  const windowMs = options.rateLimits?.windowMs ?? 600_000;
  const createLimit = createRateLimiter({ windowMs, max: options.rateLimits?.create ?? 20 });
  const recoverLimit = createRateLimiter({ windowMs, max: options.rateLimits?.recover ?? 15 });
  const redeemLimit = createRateLimiter({ windowMs, max: options.rateLimits?.redeem ?? 60 });

  const normalizedWebOrigin = options.webOrigin?.trim() ? new URL(options.webOrigin.trim()).origin : undefined;
  const maxSsePerIp = options.sseLimits?.perIp ?? 50;
  const maxSsePerMeeting = options.sseLimits?.perMeeting ?? 500;
  const maxSseTotal = options.sseLimits?.total ?? 5_000;
  let totalSse = 0;
  const sseByIp = new Map<string, number>();
  const sseByMeeting = new Map<string, number>();
  const activeStreams = new Set<SseStream>();
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const registerHeartbeat = (stream: SseStream) => {
    activeStreams.add(stream);
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      for (const item of activeStreams) {
        const { response } = item;
        if (response.destroyed || response.writableEnded) {
          item.cleanup();
          continue;
        }
        if (response.writableNeedDrain) {
          item.backpressureMisses += 1;
          // 连续 3 次心跳均无法写空缓冲，视为半开僵尸连接并主动回收
          if (item.backpressureMisses >= 3) {
            response.destroy();
            item.cleanup();
          }
          continue;
        }
        item.backpressureMisses = 0;
        response.write(': keepalive\n\n');
      }
    }, 15_000);
    heartbeatTimer.unref();
  };
  const unregisterHeartbeat = (stream: SseStream) => {
    activeStreams.delete(stream);
    if (activeStreams.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  app.use((_request, response, next) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy', defaultCsp);
    next();
  });

  function setGrant(response: Response, meetingId: string, token: string) {
    response.cookie(cookieName, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: options.secureCookies === true,
      path: '/api/meetings/' + meetingId,
      maxAge: cookieLifetime,
    });
  }

  app.use('/api', (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Console-Realtime', 'sse');
    const origin = request.get('origin');
    const protocol = options.secureCookies ? 'https' : request.protocol;
    const validHost = normalizedWebOrigin ? undefined : parseHostHeader(request.get('host'));
    const allowedOrigin = normalizedWebOrigin ?? (validHost ? `${protocol}://${validHost}` : null);
    if (request.method !== 'GET' && request.method !== 'HEAD' && origin && (!allowedOrigin || origin !== allowedOrigin)) {
      throw new AppError(403, 'FORBIDDEN', '请求来源与此站点不同。');
    }
    next();
  });
  app.use('/api', (request, _response, next) => {
    const method = request.method.toUpperCase();
    // 与 Cloudflare Worker 对齐：排除二进制上传及不读体的 reissue 端点，兼容 Express 默认大小写不敏感与末尾斜杠
    const isBinaryOrBodyless = /^(?:\/meetings\/import-legacy|\/meetings\/[^/]+\/files(?:\/[^/]+)?|\/meetings\/[^/]+\/invites\/[^/]+\/reissue)\/?$/i.test(request.path);
    if ((method === 'POST' || method === 'PUT') && !isBinaryOrBodyless) {
      const lengthHeader = request.get('content-length');
      const length = lengthHeader !== undefined && /^\d+$/.test(lengthHeader.trim()) ? Number(lengthHeader.trim()) : 0;
      const hasBody = length > 0 || Boolean(request.get('transfer-encoding'));
      const rawType = (request.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (hasBody && rawType !== 'application/json' && !rawType.endsWith('+json')) {
        throw new AppError(415, 'INVALID_REQUEST', '请求必须使用 application/json 格式。');
      }
    }
    next();
  });
  app.use('/api', express.json({
    limit: '256kb',
    type: (request) => {
      const rawType = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      return rawType === 'application/json' || rawType.endsWith('+json');
    },
  }));

  app.get('/api/health', async (_request, response) => {
    try {
      await pool.query('select 1');
      response.json({ status: 'ok', realtime: 'sse', legacyImport: 'server' });
    } catch {
      response.status(503).json({ status: 'unavailable' });
    }
  });

  app.post('/api/meetings', createLimit, async (request, response) => {
    const { title } = createMeetingBody.parse(request.body);
    const { token, meetingId, recoveryKey, snapshot } = await createMeeting(pool, title);
    setGrant(response, meetingId, token);
    response.status(201).json({ meetingId, recoveryKey, snapshot });
  });

  let activeLegacyImports = 0;
  const maxConcurrentLegacyImports = 2;

  app.post(
    '/api/meetings/import-legacy',
    (_request, response, next) => {
      // 在限流与 express.raw() 读体之前占槽，防止多并发 100 MB 上传绕过并发上限耗尽内存，且 503 不扣减用户限流配额。
      if (activeLegacyImports >= maxConcurrentLegacyImports) {
        next(new AppError(503, 'IMPORT_BUSY', '当前正在处理其他旧版归档导入，请稍后重试。'));
        return;
      }
      activeLegacyImports += 1;
      let released = false;
      const releaseSlot = () => {
        if (released) return;
        released = true;
        activeLegacyImports = Math.max(0, activeLegacyImports - 1);
      };
      response.once('close', releaseSlot);
      response.once('finish', releaseSlot);
      response.locals.releaseLegacyImportSlot = releaseSlot;
      next();
    },
    createLimit,
    express.raw({ type: '*/*', limit: maxMeetingFileBytes }),
    async (request, response) => {
      try {
        if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
          throw new AppError(400, 'LEGACY_ARCHIVE_INVALID', '请上传有效的旧版 TAR 导出归档。');
        }
        if (request.query.inspect === '1') {
          response.json(await inspectLegacyTar(request.body));
          return;
        }
        const conferenceId = typeof request.query.conferenceId === 'string' && request.query.conferenceId.trim()
          ? request.query.conferenceId.trim()
          : undefined;
        const imported = await importLegacyMeeting(pool, request.body, conferenceId);
        setGrant(response, imported.meetingId, imported.token);
        response.status(201).json({
          meetingId: imported.meetingId,
          recoveryKey: imported.recoveryKey,
          snapshot: imported.snapshot,
          warnings: imported.warnings,
        });
      } finally {
        (response.locals.releaseLegacyImportSlot as (() => void) | undefined)?.();
      }
    },
  );

  app.post('/api/invites/redeem', redeemLimit, async (request, response) => {
    const { token, attempt } = redeemInviteBody.parse(request.body);
    const redeemed = await redeemInvite(pool, token, attempt);
    setGrant(response, redeemed.meetingId, redeemed.token);
    response.json({ meetingId: redeemed.meetingId, snapshot: redeemed.snapshot });
  });

  app.post('/api/meetings/:id/recover', recoverLimit, async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const { recoveryKey, attempt } = recoverMeetingBody.parse(request.body);
    const recovered = await recoverMeeting(pool, meetingId, recoveryKey, attempt);
    setGrant(response, meetingId, recovered.token);
    response.json({ meetingId, recoveryKey: recovered.recoveryKey, snapshot: recovered.snapshot });
  });

  app.get('/api/meetings/:id', async (request, response) => {
    response.json(await readSnapshot(pool, id.parse(request.params.id), requireToken(request)));
  });

  app.delete('/api/meetings/:id', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    await deleteMeeting(pool, meetingId, requireToken(request));
    response.clearCookie(cookieName, {
      httpOnly: true,
      sameSite: 'strict',
      secure: options.secureCookies === true,
      path: '/api/meetings/' + meetingId,
    });
    response.status(204).end();
  });

  app.get('/api/meetings/:id/events', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const token = requireToken(request);
    const ip = request.ip || request.socket.remoteAddress || 'unknown';
    const ipCount = sseByIp.get(ip) ?? 0;
    const meetingCount = sseByMeeting.get(meetingId) ?? 0;
    if (ipCount >= maxSsePerIp || meetingCount >= maxSsePerMeeting || totalSse >= maxSseTotal) {
      throw new AppError(429, 'RATE_LIMITED', '实时连接数已达到上限，请稍后再试。');
    }
    totalSse += 1;
    sseByIp.set(ip, ipCount + 1);
    sseByMeeting.set(meetingId, meetingCount + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      totalSse = Math.max(0, totalSse - 1);
      const nextIp = (sseByIp.get(ip) ?? 1) - 1;
      if (nextIp <= 0) sseByIp.delete(ip);
      else sseByIp.set(ip, nextIp);
      const nextMeeting = (sseByMeeting.get(meetingId) ?? 1) - 1;
      if (nextMeeting <= 0) sseByMeeting.delete(meetingId);
      else sseByMeeting.set(meetingId, nextMeeting);
    };
    try {
      await streamSnapshots(pool, updates, meetingId, token, response, release, registerHeartbeat, unregisterHeartbeat);
    } catch (error) {
      release();
      throw error;
    }
  });

  app.get('/api/meetings/:id/votes/:voteId/rounds/:round', async (request, response) => {
    const { id: meetingId, voteId, round } = request.params;
    response.json(await readVoteRound(pool, id.parse(meetingId), requireToken(request),
      id.parse(voteId), voteRoundNumber.parse(Number(round))));
  });

  app.get('/api/meetings/:id/votes/:voteId/rounds/:round/ballots.csv', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const voteId = id.parse(request.params.voteId);
    const round = voteRoundNumber.parse(Number(request.params.round));
    const record = await readRoundRecord(pool, meetingId, requireToken(request), voteId, round);
    response.attachment(`console-lite-${voteId.slice(0, 8)}-round-${round}.csv`).send(ballotCsv(record.title, [record.round]));
  });

  app.get('/api/meetings/:id/record/ballots.csv', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const record = await readMeetingRecord(pool, meetingId, requireToken(request));
    response.attachment(`console-lite-${meetingId.slice(0, 8)}-ballots.csv`).send(ballotCsv(record.title, record.rounds));
  });

  app.get('/api/meetings/:id/record/meeting.html', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const record = await readMeetingRecord(pool, meetingId, requireToken(request));
    response.attachment(`console-lite-${meetingId.slice(0, 8)}-record.html`).send(meetingRecordHtml(record));
  });

  app.get('/api/meetings/:id/record/backup.json', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const backup = await readMeetingBackup(pool, meetingId, requireToken(request));
    response.attachment(`console-lite-${meetingId.slice(0, 8)}-backup.json`).json(backup);
  });

  const parseDeclaredLength = (request: Request): number | undefined => {
    const raw = request.get('content-length')?.trim();
    if (!raw || !/^\d+$/.test(raw)) return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : undefined;
  };

  app.post('/api/meetings/:id/files', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const token = requireToken(request);
    const contentType = request.get('content-type') ?? '';
    const declaredSizeBytes = parseDeclaredLength(request);
    await assertCanUpload(pool, meetingId, token, { contentType, declaredSizeBytes });
    const query = uploadFileQuery.parse(request.query);
    const uploaded = await uploadMeetingFileStream(pool, meetingId, token, {
      name: query.name,
      pageCount: query.pageCount,
      contentType,
      declaredSizeBytes,
      stream: request,
    });
    response.status(201).json(uploaded);
  });

  app.put('/api/meetings/:id/files/:fileId', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const fileId = id.parse(request.params.fileId);
    const token = requireToken(request);
    const contentType = request.get('content-type') ?? '';
    const declaredSizeBytes = parseDeclaredLength(request);
    await assertCanUpload(pool, meetingId, token, { fileId, contentType, declaredSizeBytes });
    const query = replaceFileQuery.parse(request.query);
    const replaced = await replaceMeetingFileStream(pool, meetingId, token, fileId, {
      pageCount: query.pageCount,
      contentType,
      declaredSizeBytes,
      stream: request,
    });
    response.json(replaced);
  });

  app.get('/api/meetings/:id/files/:fileId/content', async (request, response) => {
    const meetingId = id.parse(request.params.id);
    const fileId = id.parse(request.params.fileId);
    const download = request.query.download === '1';
    const file = await openMeetingFileContent(pool, meetingId, requireToken(request), fileId, request.get('if-none-match'), download);
    response.set({
      'ETag': file.etag,
      'Cache-Control': download ? 'private, no-store' : 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
    });
    if (file.notModified) {
      response.status(304).end();
      return;
    }
    if (download) {
      const safeName = Array.from(file.name)
        .filter((ch) => ch.length > 1 || !/[\uD800-\uDFFF]/.test(ch))
        .join('') || 'meeting-file';
      const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/[;"\\/]/g, '_') || 'meeting-file';
      const encoded = encodeURIComponent(safeName)
        .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
      response.set('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`);
    }
    response.set({
      'Content-Type': file.mimeType,
      'Content-Length': String(file.sizeBytes),
    });
    if ('content' in file) {
      response.send(file.content);
      return;
    }
    const { stream } = file;
    const onClose = () => {
      if (!response.writableEnded) stream.destroy();
    };
    response.once('close', onClose);
    stream.once('error', () => {
      response.off('close', onClose);
      if (!response.headersSent) {
        // 清除预先设置的文件响应头，避免 JSON 错误体触发 Content-Length 不匹配或 MIME 错误。
        response.removeHeader('Content-Length');
        response.removeHeader('Content-Disposition');
        response.removeHeader('ETag');
        response.setHeader('Cache-Control', 'no-store');
        response.status(500).json(errorPayload('INTERNAL_ERROR', '读取资料文件失败。'));
      } else if (!response.destroyed) {
        response.destroy();
      }
    });
    stream.once('end', () => {
      response.off('close', onClose);
    });
    stream.pipe(response);
  });

  app.post('/api/meetings/:id/commands', async (request, response) => {
    const command = commandBody.parse(request.body);
    const snapshot = await executeCommand(pool, id.parse(request.params.id), requireToken(request), command);
    response.json({ snapshot });
  });

  app.post('/api/meetings/:id/invites', async (request, response) => {
    const input = createInviteBody.parse(request.body);
    const invitation = await createInvite(pool, id.parse(request.params.id), requireToken(request), input);
    response.status(201).json(invitation);
  });

  app.post('/api/meetings/:id/invites/batch', async (request, response) => {
    const input = createBatchInvitesBody.parse(request.body);
    const result = await createBatchInvites(pool, id.parse(request.params.id), requireToken(request), input);
    response.status(201).json(result);
  });

  app.get('/api/meetings/:id/invites', async (request, response) => {
    const invites = await listInvites(pool, id.parse(request.params.id), requireToken(request));
    response.json({ invites });
  });

  app.post('/api/meetings/:id/invites/:inviteId/reissue', async (request, response) => {
    const invitation = await changeInvite(pool, id.parse(request.params.id), requireToken(request), id.parse(request.params.inviteId), true);
    response.status(201).json(invitation);
  });

  app.delete('/api/meetings/:id/invites/:inviteId', async (request, response) => {
    await changeInvite(pool, id.parse(request.params.id), requireToken(request), id.parse(request.params.inviteId), false);
    response.status(204).end();
  });

  app.get('/api/meetings/:id/devices', async (request, response) => {
    const devices = await listDevices(pool, id.parse(request.params.id), requireToken(request));
    response.json({ devices });
  });

  app.delete('/api/meetings/:id/devices/:grantId', async (request, response) => {
    await revokeDevice(pool, id.parse(request.params.id), requireToken(request), id.parse(request.params.grantId));
    response.status(204).end();
  });

  app.use('/api', (_request, response) => {
    response.status(404).json(errorPayload('NOT_FOUND', '未找到此接口。'));
  });
  if (options.staticDir) app.use(express.static(options.staticDir));

  app.use((error: unknown, request: Request, response: Response, next: express.NextFunction) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    if (error instanceof AppError) {
      response.status(error.status).json(errorPayload(error.code, error.message));
      return;
    }
    const errorInfo = error as { type?: string; status?: number } | null;
    if (errorInfo?.type === 'entity.too.large' || errorInfo?.status === 413) {
      if (request.path === '/api/meetings/import-legacy') {
        response.status(413).json(errorPayload('ARCHIVE_TOO_LARGE', '旧版归档文件不能超过 100 MB。'));
      } else if (request.path.includes('/files')) {
        response.status(413).json(errorPayload('FILE_TOO_LARGE', '单个资料文件不能超过 20 MB。'));
      } else {
        response.status(413).json(errorPayload('PAYLOAD_TOO_LARGE', '请求体积超出允许上限。'));
      }
      return;
    }
    const status = errorInfo?.status;
    if (error instanceof ZodError || (status !== undefined && status >= 400 && status < 500)) {
      response.status(status ?? 400).json(errorPayload('INVALID_REQUEST', '请求参数不符合要求。'));
      return;
    }
    console.error('Request failed', (error as { code?: string } | null)?.code ?? 'INTERNAL_ERROR');
    response.status(500).json(errorPayload('INTERNAL_ERROR', '服务暂时无法处理请求。'));
  });
  return app;
}
