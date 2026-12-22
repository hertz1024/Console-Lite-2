import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { maxFileBytes, validateUpload, type MeetingFileKind } from '../../server/files.js';
import {
  accessRequired, AppError, commandBody, createBatchInvitesBody, createInviteBody, createMeetingBody, id,
  parseInviteMeetingId, recoverMeetingBody, redeemInviteBody, replaceFileQuery, structuredImportBody,
  uploadFileQuery, voteRoundNumber,
} from '../../server/model.js';
import { MeetingDurableObject } from './meeting-do.js';
import { parseRetentionConfig, type Env } from './types.js';

export { MeetingDurableObject };

const COOKIE_NAME = 'console_grant';
const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_STRUCTURED_IMPORT_BYTES = 2 * 1024 * 1024;

function buildCsp(origin: string): string {
  let wsOrigin = '';
  try {
    const parsed = new URL(origin);
    wsOrigin = `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}`;
  } catch {
    wsOrigin = '';
  }
  const connectSrc = wsOrigin ? `connect-src 'self' ${wsOrigin}` : "connect-src 'self'";
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' blob: data:",
    connectSrc,
    "worker-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function applySecurityHeaders(headers: Headers, origin: string, api = true): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (!headers.has('Content-Security-Policy')) {
    headers.set('Content-Security-Policy', buildCsp(origin));
  }
  if (api) {
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Console-Realtime', 'ws');
  }
}

function isSecureRequest(request: Request, env: Env): boolean {
  if (env.SECURE_COOKIES === 'true') return true;
  if (env.SECURE_COOKIES === 'false') return false;
  if (env.WEB_ORIGIN?.trim().startsWith('https://')) return true;
  return new URL(request.url).protocol === 'https:';
}

function allowedOrigin(request: Request, env: Env): string {
  const configured = env.WEB_ORIGIN?.trim();
  if (configured) return new URL(configured).origin;
  return new URL(request.url).origin;
}

function assertSameOrigin(request: Request, env: Env, requireOriginHeader = false): void {
  const originHeader = request.headers.get('Origin');
  const expected = allowedOrigin(request, env);
  if (!originHeader) {
    if (requireOriginHeader) throw new AppError(403, 'FORBIDDEN', '缺少请求来源头，已拒绝实时连接。');
    return;
  }
  if (originHeader !== expected) {
    throw new AppError(403, 'FORBIDDEN', '请求来源与此站点不同。');
  }
}

function requireGrantCookie(request: Request): string {
  const raw = request.headers.get('Cookie');
  if (!raw) throw accessRequired();
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${COOKIE_NAME}=`)) {
      const token = trimmed.slice(COOKIE_NAME.length + 1);
      if (/^[A-Za-z0-9_-]{43}$/.test(token)) return token;
      break;
    }
  }
  throw accessRequired();
}

function formatSetCookie(meetingId: string, token: string, secure: boolean): string {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Strict',
    `Path=/api/meetings/${meetingId}`,
    `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function formatClearCookie(meetingId: string, secure: boolean): string {
  const parts = [
    `${COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Strict',
    `Path=/api/meetings/${meetingId}`,
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * 流式限容读取请求体字节，达到 maxBytes 时立刻中止防止超出 Worker 128 MB 内存限制。
 */
async function readBoundedBytes(request: Request, maxBytes: number, errorCode: string, errorMessage: string): Promise<Uint8Array> {
  const contentLength = request.headers.get('Content-Length');
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    throw new AppError(413, errorCode, errorMessage);
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new AppError(413, errorCode, errorMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readJsonBody(request: Request, maxBytes = MAX_JSON_BYTES): Promise<unknown> {
  const bytes = await readBoundedBytes(request, maxBytes, 'PAYLOAD_TOO_LARGE', '请求体积超出允许上限。');
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(new TextDecoder('utf-8').decode(bytes));
  } catch {
    throw new AppError(400, 'INVALID_REQUEST', '请求 JSON 格式不正确。');
  }
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((raw) => {
    const trimmed = raw.trim();
    const normalized = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
    return normalized === etag;
  });
}

function buildContentDisposition(name: string): string {
  const safeName = Array.from(name)
    .filter((ch) => ch.length > 1 || !/[\uD800-\uDFFF]/.test(ch))
    .join('') || 'meeting-file';
  const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/[;"\\/]/g, '_') || 'meeting-file';
  const encoded = encodeURIComponent(safeName)
    .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function getMeetingStub(env: Env, meetingId: string): DurableObjectStub {
  return env.MEETINGS.get(env.MEETINGS.idFromName(meetingId));
}

async function callDoJson<T>(
  stub: DurableObjectStub,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers = new Headers();
  if (options.token) headers.set('X-Console-Token', options.token);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
    body = JSON.stringify(options.body);
  }
  const response = await stub.fetch(`https://meeting.internal${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });
  if (response.status === 204) {
    return { status: 204, data: undefined as T };
  }
  const data = await response.json() as T & { error?: { code?: string; message?: string } };
  if (!response.ok) {
    throw new AppError(
      response.status,
      data?.error?.code ?? 'INTERNAL_ERROR',
      data?.error?.message ?? '服务暂时无法处理请求。',
    );
  }
  return { status: response.status, data };
}

function parseQueryObject(searchParams: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of searchParams.entries()) {
    out[key] = value;
  }
  return out;
}

function apiJson(data: unknown, origin: string, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', ...(extraHeaders ?? {}) });
  applySecurityHeaders(headers, origin, true);
  return new Response(JSON.stringify(data), { status, headers });
}

function apiError(error: unknown, origin: string): Response {
  if (error instanceof AppError) {
    return apiJson({ error: { code: error.code, message: error.message } }, origin, error.status);
  }
  if (error instanceof ZodError) {
    return apiJson({ error: { code: 'INVALID_REQUEST', message: '请求参数不符合要求。' } }, origin, 400);
  }
  console.error('Cloudflare Worker request failed', error instanceof Error ? error.message : 'UNKNOWN');
  return apiJson({ error: { code: 'INTERNAL_ERROR', message: '服务暂时无法处理请求。' } }, origin, 500);
}

async function handleApiRequest(request: Request, env: Env, url: URL, origin: string): Promise<Response> {
  const method = request.method.toUpperCase();
  const path = url.pathname;
  const secure = isSecureRequest(request, env);

  if (method !== 'GET' && method !== 'HEAD') {
    assertSameOrigin(request, env, false);
  }

  if (method === 'GET' && path === '/api/health') {
    const retention = parseRetentionConfig(env);
    return apiJson(
      {
        status: 'ok',
        realtime: 'ws',
        legacyImport: 'client',
        retention: {
          inactiveDays: retention.inactiveDays,
          archivedDays: retention.archivedDays,
        },
      },
      origin,
      200,
      { 'X-Console-Retention': `${retention.inactiveDays},${retention.archivedDays}` },
    );
  }

  if (method === 'POST' && path === '/api/meetings') {
    const { title } = createMeetingBody.parse(await readJsonBody(request));
    const meetingId = randomUUID();
    const stub = getMeetingStub(env, meetingId);
    const { data } = await callDoJson<{ meetingId: string; token: string; recoveryKey: string; snapshot: unknown }>(
      stub, '/internal/create', { method: 'POST', body: { meetingId, title } },
    );
    return apiJson(
      { meetingId: data.meetingId, recoveryKey: data.recoveryKey, snapshot: data.snapshot },
      origin,
      201,
      { 'Set-Cookie': formatSetCookie(data.meetingId, data.token, secure) },
    );
  }

  if (method === 'POST' && path === '/api/meetings/import-structured') {
    const payload = structuredImportBody.parse(await readJsonBody(request, MAX_STRUCTURED_IMPORT_BYTES));
    const meetingId = randomUUID();
    const stub = getMeetingStub(env, meetingId);
    const { data } = await callDoJson<{
      meetingId: string; token: string; recoveryKey: string; snapshot: unknown; warnings: string[];
    }>(stub, '/internal/import-structured', { method: 'POST', body: { meetingId, payload } });
    return apiJson(
      { meetingId: data.meetingId, recoveryKey: data.recoveryKey, snapshot: data.snapshot, warnings: data.warnings },
      origin,
      201,
      { 'Set-Cookie': formatSetCookie(data.meetingId, data.token, secure) },
    );
  }

  if (method === 'POST' && path === '/api/invites/redeem') {
    const { token, attempt } = redeemInviteBody.parse(await readJsonBody(request));
    const targetMeetingId = parseInviteMeetingId(token);
    if (!targetMeetingId) {
      throw new AppError(404, 'INVITE_INVALID', '邀请已过期、已使用或已撤销。');
    }
    const stub = getMeetingStub(env, targetMeetingId);
    const { data } = await callDoJson<{ meetingId: string; token: string; snapshot: unknown }>(
      stub, '/internal/invites/redeem', { method: 'POST', body: { token, attempt } },
    );
    return apiJson(
      { meetingId: data.meetingId, snapshot: data.snapshot },
      origin,
      200,
      { 'Set-Cookie': formatSetCookie(data.meetingId, data.token, secure) },
    );
  }

  const recoverMatch = path.match(/^\/api\/meetings\/([^/]+)\/recover$/);
  if (recoverMatch && method === 'POST') {
    const meetingId = id.parse(decodeURIComponent(recoverMatch[1]!));
    const { recoveryKey, attempt } = recoverMeetingBody.parse(await readJsonBody(request));
    const stub = getMeetingStub(env, meetingId);
    const { data } = await callDoJson<{ meetingId: string; token: string; recoveryKey: string; snapshot: unknown }>(
      stub, '/internal/recover', { method: 'POST', body: { meetingId, recoveryKey, attempt } },
    );
    return apiJson(
      { meetingId: data.meetingId, recoveryKey: data.recoveryKey, snapshot: data.snapshot },
      origin,
      200,
      { 'Set-Cookie': formatSetCookie(meetingId, data.token, secure) },
    );
  }

  const meetingMatch = path.match(/^\/api\/meetings\/([^/]+)(\/.*)?$/);
  if (!meetingMatch) {
    throw new AppError(404, 'NOT_FOUND', '未找到此接口。');
  }

  const meetingId = id.parse(decodeURIComponent(meetingMatch[1]!));
  const subPath = meetingMatch[2] ?? '';
  const grantToken = requireGrantCookie(request);
  const stub = getMeetingStub(env, meetingId);

  if (method === 'GET' && subPath === '/ws') {
    // 浏览器 WebSocket 握手不触发 CORS 预检，必须严格校验同源 Origin 防跨站 WebSocket 劫持
    assertSameOrigin(request, env, true);
    const headers = new Headers();
    headers.set('Upgrade', request.headers.get('Upgrade') ?? '');
    headers.set('X-Console-Token', grantToken);
    return stub.fetch('https://meeting.internal/internal/ws', { method: 'GET', headers });
  }

  if (subPath === '') {
    if (method === 'GET') {
      const { data } = await callDoJson(stub, '/internal/snapshot', { token: grantToken });
      return apiJson(data, origin);
    }
    if (method === 'DELETE') {
      await callDoJson(stub, '/internal/meeting', { method: 'DELETE', token: grantToken });
      const headers = new Headers({ 'Set-Cookie': formatClearCookie(meetingId, secure) });
      applySecurityHeaders(headers, origin, true);
      return new Response(null, { status: 204, headers });
    }
  }

  if (method === 'POST' && subPath === '/commands') {
    const command = commandBody.parse(await readJsonBody(request));
    const { data } = await callDoJson(stub, '/internal/commands', { method: 'POST', token: grantToken, body: command });
    return apiJson(data, origin);
  }

  if (subPath === '/invites') {
    if (method === 'GET') {
      const { data } = await callDoJson(stub, '/internal/invites', { token: grantToken });
      return apiJson(data, origin);
    }
    if (method === 'POST') {
      const input = createInviteBody.parse(await readJsonBody(request));
      const { data } = await callDoJson(stub, '/internal/invites', { method: 'POST', token: grantToken, body: input });
      return apiJson(data, origin, 201);
    }
  }

  if (method === 'POST' && subPath === '/invites/batch') {
    const input = createBatchInvitesBody.parse(await readJsonBody(request));
    const { data } = await callDoJson(stub, '/internal/invites/batch', { method: 'POST', token: grantToken, body: input });
    return apiJson(data, origin, 201);
  }

  const inviteOpMatch = subPath.match(/^\/invites\/([^/]+)(\/reissue)?$/);
  if (inviteOpMatch) {
    const inviteId = id.parse(decodeURIComponent(inviteOpMatch[1]!));
    const isReissue = Boolean(inviteOpMatch[2]);
    if (isReissue && method === 'POST') {
      const { data } = await callDoJson(stub, `/internal/invites/${inviteId}/reissue`, { method: 'POST', token: grantToken });
      return apiJson(data, origin, 201);
    }
    if (!isReissue && method === 'DELETE') {
      await callDoJson(stub, `/internal/invites/${inviteId}`, { method: 'DELETE', token: grantToken });
      const headers = new Headers();
      applySecurityHeaders(headers, origin, true);
      return new Response(null, { status: 204, headers });
    }
  }

  if (method === 'GET' && subPath === '/devices') {
    const { data } = await callDoJson(stub, '/internal/devices', { token: grantToken });
    return apiJson(data, origin);
  }

  const deviceDeleteMatch = subPath.match(/^\/devices\/([^/]+)$/);
  if (deviceDeleteMatch && method === 'DELETE') {
    const grantId = id.parse(decodeURIComponent(deviceDeleteMatch[1]!));
    await callDoJson(stub, `/internal/devices/${grantId}`, { method: 'DELETE', token: grantToken });
    const headers = new Headers();
    applySecurityHeaders(headers, origin, true);
    return new Response(null, { status: 204, headers });
  }

  const voteRoundMatch = subPath.match(/^\/votes\/([^/]+)\/rounds\/(\d+)(\/ballots\.csv)?$/);
  if (voteRoundMatch && method === 'GET') {
    const voteId = id.parse(decodeURIComponent(voteRoundMatch[1]!));
    const round = voteRoundNumber.parse(Number(voteRoundMatch[2]!));
    if (voteRoundMatch[3]) {
      const res = await stub.fetch(`https://meeting.internal/internal/votes/${voteId}/rounds/${round}/csv`, {
        headers: { 'X-Console-Token': grantToken },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        throw new AppError(res.status, err?.error?.code ?? 'INTERNAL_ERROR', err?.error?.message ?? '无法导出表决记录。');
      }
      const headers = new Headers({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': buildContentDisposition(`console-lite-${voteId.slice(0, 8)}-round-${round}.csv`),
      });
      applySecurityHeaders(headers, origin, true);
      return new Response(res.body, { status: 200, headers });
    }
    const { data } = await callDoJson(stub, `/internal/votes/${voteId}/rounds/${round}`, { token: grantToken });
    return apiJson(data, origin);
  }

  if (method === 'GET' && subPath === '/record/ballots.csv') {
    const res = await stub.fetch('https://meeting.internal/internal/record/ballots.csv', {
      headers: { 'X-Console-Token': grantToken },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
      throw new AppError(res.status, err?.error?.code ?? 'INTERNAL_ERROR', err?.error?.message ?? '无法导出表决记录。');
    }
    const headers = new Headers({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': buildContentDisposition(`console-lite-${meetingId.slice(0, 8)}-ballots.csv`),
    });
    applySecurityHeaders(headers, origin, true);
    return new Response(res.body, { status: 200, headers });
  }

  if (method === 'GET' && subPath === '/record/meeting.html') {
    const res = await stub.fetch('https://meeting.internal/internal/record/meeting.html', {
      headers: { 'X-Console-Token': grantToken },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
      throw new AppError(res.status, err?.error?.code ?? 'INTERNAL_ERROR', err?.error?.message ?? '无法导出会议记录。');
    }
    const headers = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': buildContentDisposition(`console-lite-${meetingId.slice(0, 8)}-record.html`),
    });
    applySecurityHeaders(headers, origin, true);
    return new Response(res.body, { status: 200, headers });
  }

  if (method === 'GET' && subPath === '/record/backup.json') {
    const { data } = await callDoJson(stub, '/internal/record/backup.json', { token: grantToken });
    return apiJson(data, origin, 200, {
      'Content-Disposition': buildContentDisposition(`console-lite-${meetingId.slice(0, 8)}-backup.json`),
    });
  }

  if (method === 'POST' && subPath === '/files') {
    const query = uploadFileQuery.parse(parseQueryObject(url.searchParams));
    const bytes = await readBoundedBytes(request, maxFileBytes, 'FILE_TOO_LARGE', '单个资料文件不能超过 20 MB。');
    const contentType = request.headers.get('Content-Type') ?? '';
    const { kind, mimeType } = validateUpload(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), contentType);

    const { data: prepared } = await callDoJson<{ fileId: string; version: number; r2Key: string }>(
      stub, '/internal/files/prepare-upload', { method: 'POST', token: grantToken, body: { sizeBytes: bytes.byteLength } },
    );
    await env.FILES.put(prepared.r2Key, bytes, { httpMetadata: { contentType: mimeType } });
    try {
      const { data: committed } = await callDoJson(stub, '/internal/files/commit-upload', {
        method: 'POST',
        token: grantToken,
        body: {
          fileId: prepared.fileId,
          name: query.name,
          kind,
          mimeType,
          sizeBytes: bytes.byteLength,
          pageCount: kind === 'pdf' ? (query.pageCount ?? 1) : 1,
        },
      });
      return apiJson(committed, origin, 201);
    } catch (error) {
      await env.FILES.delete(prepared.r2Key).catch(() => {});
      throw error;
    }
  }

  const fileReplaceMatch = subPath.match(/^\/files\/([^/]+)$/);
  if (fileReplaceMatch && method === 'PUT') {
    const fileId = id.parse(decodeURIComponent(fileReplaceMatch[1]!));
    const query = replaceFileQuery.parse(parseQueryObject(url.searchParams));
    const bytes = await readBoundedBytes(request, maxFileBytes, 'FILE_TOO_LARGE', '单个资料文件不能超过 20 MB。');
    const contentType = request.headers.get('Content-Type') ?? '';
    const { kind, mimeType } = validateUpload(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), contentType);

    const { data: prepared } = await callDoJson<{ oldVersion: number; nextVersion: number; r2Key: string; oldR2Key: string }>(
      stub,
      `/internal/files/${fileId}/prepare-replace`,
      { method: 'POST', token: grantToken, body: { kind: kind as MeetingFileKind, sizeBytes: bytes.byteLength } },
    );
    await env.FILES.put(prepared.r2Key, bytes, { httpMetadata: { contentType: mimeType } });
    try {
      const { data: committed } = await callDoJson<{ file: unknown; snapshot: unknown; oldR2Key: string }>(
        stub,
        `/internal/files/${fileId}/commit-replace`,
        {
          method: 'POST',
          token: grantToken,
          body: {
            expectedOldVersion: prepared.oldVersion,
            kind,
            mimeType,
            sizeBytes: bytes.byteLength,
            pageCount: kind === 'pdf' ? (query.pageCount ?? 1) : 1,
          },
        },
      );
      await env.FILES.delete(committed.oldR2Key).catch(() => {});
      return apiJson({ file: committed.file, snapshot: committed.snapshot }, origin);
    } catch (error) {
      await env.FILES.delete(prepared.r2Key).catch(() => {});
      throw error;
    }
  }

  const fileContentMatch = subPath.match(/^\/files\/([^/]+)\/content$/);
  if (fileContentMatch && method === 'GET') {
    const fileId = id.parse(decodeURIComponent(fileContentMatch[1]!));
    const download = url.searchParams.get('download') === '1';
    const { data: meta } = await callDoJson<{
      name: string; mimeType: string; version: number; etag: string; r2Key: string;
    }>(stub, `/internal/files/${fileId}/authorize-read`, { method: 'POST', token: grantToken, body: { download } });

    const headers = new Headers({
      'ETag': meta.etag,
      'Cache-Control': download ? 'private, no-store' : 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    if (!download && matchesIfNoneMatch(request.headers.get('If-None-Match'), meta.etag)) {
      return new Response(null, { status: 304, headers });
    }
    const object = await env.FILES.get(meta.r2Key);
    if (!object) {
      throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
    }
    headers.set('Content-Type', meta.mimeType);
    if (download) {
      headers.set('Content-Disposition', buildContentDisposition(meta.name));
    }
    return new Response(object.body, { status: 200, headers });
  }

  throw new AppError(404, 'NOT_FOUND', '未找到此接口。');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = allowedOrigin(request, env);

    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      try {
        return await handleApiRequest(request, env, url, origin);
      } catch (error) {
        return apiError(error, origin);
      }
    }

    const assetResponse = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResponse.headers);
    applySecurityHeaders(headers, origin, false);
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};
