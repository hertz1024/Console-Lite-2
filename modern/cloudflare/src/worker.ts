import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { allowedFileMimeTypes, maxFileBytes, maxMarkdownBytes, validateUpload, type MeetingFileKind } from '../../server/files.js';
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

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new AppError(400, 'INVALID_REQUEST', '请求路径参数编码无效。');
  }
}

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

/**
 * 解析并严格校验允许的公开站源（仅允许 http: / https:），防止非法 WEB_ORIGIN 放行 Origin: null 或触发全局崩溃。
 */
function resolveAllowedOrigin(request: Request, env: Env): URL {
  const configured = env.WEB_ORIGIN?.trim();
  if (configured) {
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new AppError(500, 'INTERNAL_ERROR', '服务站源配置无效。');
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      throw new AppError(500, 'INTERNAL_ERROR', '服务站源配置无效。');
    }
    return parsed;
  }
  return new URL(request.url);
}

function isSecureRequest(request: Request, env: Env, originUrl: URL): boolean {
  if (env.SECURE_COOKIES === 'true') return true;
  if (env.SECURE_COOKIES === 'false') return false;
  if (originUrl.protocol === 'https:') return true;
  return new URL(request.url).protocol === 'https:';
}

function assertSameOrigin(request: Request, expectedOrigin: string, requireOriginHeader = false): void {
  const secFetchSite = request.headers.get('Sec-Fetch-Site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    throw new AppError(403, 'FORBIDDEN', '请求来源与此站点不同。');
  }
  const originHeader = request.headers.get('Origin');
  if (!originHeader) {
    if (requireOriginHeader) throw new AppError(403, 'FORBIDDEN', '缺少请求来源头，已拒绝实时连接。');
    return;
  }
  if (originHeader !== expectedOrigin) {
    throw new AppError(403, 'FORBIDDEN', '请求来源与此站点不同。');
  }
}

function requireGrantCookie(request: Request): string {
  const raw = request.headers.get('Cookie');
  if (!raw) throw accessRequired();
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${COOKIE_NAME}=`)) continue;
    const token = trimmed.slice(COOKIE_NAME.length + 1);
    if (/^[A-Za-z0-9_-]{43}$/.test(token)) return token;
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

function parseContentLength(request: Request): number | undefined {
  const header = request.headers.get('Content-Length');
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * 在读入上传体前先校验 Content-Type 白名单并推导文件类型与字节上限，阻断非白名单与超限载荷消耗 Worker 内存。
 */
function precheckUploadHeaders(request: Request): { kind: MeetingFileKind; mimeType: string; maxBytes: number; declaredBytes?: number } {
  const rawMime = (request.headers.get('Content-Type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const mimeType = rawMime === 'text/x-markdown' ? 'text/markdown' : rawMime;
  if (!allowedFileMimeTypes.includes(mimeType as typeof allowedFileMimeTypes[number])) {
    throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
  }
  const kind: MeetingFileKind = mimeType === 'application/pdf' ? 'pdf'
    : mimeType === 'text/markdown' ? 'markdown' : 'image';
  const maxBytes = kind === 'markdown' ? maxMarkdownBytes : maxFileBytes;
  const declaredBytes = parseContentLength(request);
  if (declaredBytes !== undefined && declaredBytes > maxBytes) {
    throw new AppError(
      413,
      'FILE_TOO_LARGE',
      kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。',
    );
  }
  return { kind, mimeType, maxBytes, declaredBytes };
}

/**
 * 流式限容读取请求体字节，当存在准确 Content-Length 时直接单缓冲写入避免 2× 内存峰值，同时严格校验实际读取上限。
 */
async function readBoundedBytes(request: Request, maxBytes: number, errorCode: string, errorMessage: string): Promise<Uint8Array> {
  const declared = parseContentLength(request);
  if (declared !== undefined && declared > maxBytes) {
    throw new AppError(413, errorCode, errorMessage);
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  try {
    if (declared !== undefined && declared > 0) {
      const target = new Uint8Array(declared);
      let offset = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (offset + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AppError(413, errorCode, errorMessage);
        }
        if (offset + value.byteLength > target.byteLength) {
          // 实际流长于声明的 Content-Length 时退回到动态扩容且不超过 maxBytes
          const next = new Uint8Array(Math.min(maxBytes, Math.max(target.byteLength * 2, offset + value.byteLength)));
          next.set(target.subarray(0, offset), 0);
          next.set(value, offset);
          offset += value.byteLength;
          return await finishDynamicRead(reader, next, offset, maxBytes, errorCode, errorMessage);
        }
        target.set(value, offset);
        offset += value.byteLength;
      }
      return offset === target.byteLength ? target : target.subarray(0, offset);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        await reader.cancel().catch(() => {});
        throw new AppError(413, errorCode, errorMessage);
      }
      chunks.push(value);
    }
    if (chunks.length === 1) return chunks[0]!;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  } finally {
    reader.releaseLock();
  }
}

async function finishDynamicRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initialBuf: Uint8Array,
  initialOffset: number,
  maxBytes: number,
  errorCode: string,
  errorMessage: string,
): Promise<Uint8Array> {
  let buf = initialBuf;
  let offset = initialOffset;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    if (offset + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AppError(413, errorCode, errorMessage);
    }
    if (offset + value.byteLength > buf.byteLength) {
      const next = new Uint8Array(Math.min(maxBytes, Math.max(buf.byteLength * 2, offset + value.byteLength)));
      next.set(buf.subarray(0, offset), 0);
      buf = next;
    }
    buf.set(value, offset);
    offset += value.byteLength;
  }
  return offset === buf.byteLength ? buf : buf.subarray(0, offset);
}

async function readJsonBody(request: Request, maxBytes = MAX_JSON_BYTES): Promise<unknown> {
  const bytes = await readBoundedBytes(request, maxBytes, 'PAYLOAD_TOO_LARGE', '请求体积超出允许上限。');
  if (bytes.byteLength === 0) return {};
  const rawType = (request.headers.get('Content-Type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (rawType !== 'application/json' && !rawType.endsWith('+json')) {
    throw new AppError(415, 'INVALID_REQUEST', '请求必须使用 application/json 格式。');
  }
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

async function proxyDoJson(
  stub: DurableObjectStub,
  path: string,
  origin: string,
  options: { method?: string; token?: string; body?: unknown; extraHeaders?: Record<string, string> } = {},
): Promise<Response> {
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
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new AppError(
      response.status,
      data?.error?.code ?? 'INTERNAL_ERROR',
      data?.error?.message ?? '服务暂时无法处理请求。',
    );
  }
  const outHeaders = new Headers({
    'Content-Type': response.headers.get('Content-Type') ?? 'application/json; charset=utf-8',
    ...options.extraHeaders,
  });
  applySecurityHeaders(outHeaders, origin, true);
  return new Response(response.body, { status: response.status, headers: outHeaders });
}

function parseQueryObject(searchParams: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of searchParams.entries()) {
    if (Object.hasOwn(out, key)) {
      throw new AppError(400, 'INVALID_REQUEST', '查询参数不允许重复。');
    }
    out[key] = value;
  }
  return out;
}

function apiJson(data: unknown, origin: string, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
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

async function handleApiRequest(request: Request, env: Env, url: URL, originUrl: URL): Promise<Response> {
  const method = request.method.toUpperCase();
  const path = url.pathname;
  const origin = originUrl.origin;
  const secure = isSecureRequest(request, env, originUrl);

  if (method !== 'GET' && method !== 'HEAD') {
    assertSameOrigin(request, origin, false);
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
          ...(retention.testRetentionActive ? { testOverride: true } : {}),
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
    const meetingId = id.parse(decodePathParam(recoverMatch[1]!));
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

  const meetingId = id.parse(decodePathParam(meetingMatch[1]!));
  const subPath = meetingMatch[2] ?? '';
  const stub = getMeetingStub(env, meetingId);

  if (method === 'GET' && subPath === '/ws') {
    // 先校验同源 Origin 与 Upgrade 头再查 Cookie，既防 CSWSH 又避免泄露 Cookie 存在性 Oracle
    assertSameOrigin(request, origin, true);
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      throw new AppError(426, 'INVALID_REQUEST', '需要 WebSocket 升级请求。');
    }
    const grantToken = requireGrantCookie(request);
    const headers = new Headers();
    headers.set('Upgrade', 'websocket');
    headers.set('X-Console-Token', grantToken);
    const response = await stub.fetch('https://meeting.internal/internal/ws', { method: 'GET', headers });
    if (response.status === 101) return response;
    const errorHeaders = new Headers(response.headers);
    applySecurityHeaders(errorHeaders, origin, true);
    return new Response(response.body, { status: response.status, headers: errorHeaders });
  }

  const grantToken = requireGrantCookie(request);

  if (subPath === '') {
    if (method === 'GET') {
      return await proxyDoJson(stub, '/internal/snapshot', origin, { token: grantToken });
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
    return await proxyDoJson(stub, '/internal/commands', origin, { method: 'POST', token: grantToken, body: command });
  }

  if (subPath === '/invites') {
    if (method === 'GET') {
      return await proxyDoJson(stub, '/internal/invites', origin, { token: grantToken });
    }
    if (method === 'POST') {
      const input = createInviteBody.parse(await readJsonBody(request));
      return await proxyDoJson(stub, '/internal/invites', origin, { method: 'POST', token: grantToken, body: input });
    }
  }

  if (method === 'POST' && subPath === '/invites/batch') {
    const input = createBatchInvitesBody.parse(await readJsonBody(request));
    return await proxyDoJson(stub, '/internal/invites/batch', origin, { method: 'POST', token: grantToken, body: input });
  }

  const inviteOpMatch = subPath.match(/^\/invites\/([^/]+)(\/reissue)?$/);
  if (inviteOpMatch) {
    const inviteId = id.parse(decodePathParam(inviteOpMatch[1]!));
    const isReissue = Boolean(inviteOpMatch[2]);
    if (isReissue && method === 'POST') {
      return await proxyDoJson(stub, `/internal/invites/${inviteId}/reissue`, origin, { method: 'POST', token: grantToken });
    }
    if (!isReissue && method === 'DELETE') {
      await callDoJson(stub, `/internal/invites/${inviteId}`, { method: 'DELETE', token: grantToken });
      const headers = new Headers();
      applySecurityHeaders(headers, origin, true);
      return new Response(null, { status: 204, headers });
    }
  }

  if (method === 'GET' && subPath === '/devices') {
    return await proxyDoJson(stub, '/internal/devices', origin, { token: grantToken });
  }

  const deviceDeleteMatch = subPath.match(/^\/devices\/([^/]+)$/);
  if (deviceDeleteMatch && method === 'DELETE') {
    const grantId = id.parse(decodePathParam(deviceDeleteMatch[1]!));
    await callDoJson(stub, `/internal/devices/${grantId}`, { method: 'DELETE', token: grantToken });
    const headers = new Headers();
    applySecurityHeaders(headers, origin, true);
    return new Response(null, { status: 204, headers });
  }

  const voteRoundMatch = subPath.match(/^\/votes\/([^/]+)\/rounds\/(\d+)(\/ballots\.csv)?$/);
  if (voteRoundMatch && method === 'GET') {
    const voteId = id.parse(decodePathParam(voteRoundMatch[1]!));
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
    return await proxyDoJson(stub, `/internal/votes/${voteId}/rounds/${round}`, origin, { token: grantToken });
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
    return await proxyDoJson(stub, '/internal/record/backup.json', origin, {
      token: grantToken,
      extraHeaders: {
        'Content-Disposition': buildContentDisposition(`console-lite-${meetingId.slice(0, 8)}-backup.json`),
      },
    });
  }

  if (method === 'POST' && subPath === '/files') {
    const query = uploadFileQuery.parse(parseQueryObject(url.searchParams));
    const precheck = precheckUploadHeaders(request);
    // 先由 DO 校验权限、未封存与配额，通过后再读入请求体防止未认证 OOM DoS
    const { data: prepared } = await callDoJson<{ fileId: string; version: number; r2Key: string }>(
      stub, '/internal/files/prepare-upload', { method: 'POST', token: grantToken, body: { sizeBytes: precheck.declaredBytes } },
    );
    const bytes = await readBoundedBytes(
      request,
      precheck.maxBytes,
      'FILE_TOO_LARGE',
      precheck.kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。',
    );
    const { kind, mimeType } = validateUpload(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), precheck.mimeType);

    await env.FILES.put(prepared.r2Key, bytes, { httpMetadata: { contentType: mimeType } });
    try {
      return await proxyDoJson(stub, '/internal/files/commit-upload', origin, {
        method: 'POST',
        token: grantToken,
        body: {
          fileId: prepared.fileId,
          r2Key: prepared.r2Key,
          name: query.name,
          kind,
          mimeType,
          sizeBytes: bytes.byteLength,
          pageCount: kind === 'pdf' ? (query.pageCount ?? 1) : 1,
        },
      });
    } catch (error) {
      await env.FILES.delete(prepared.r2Key).catch(() => {});
      throw error;
    }
  }

  const fileReplaceMatch = subPath.match(/^\/files\/([^/]+)$/);
  if (fileReplaceMatch && method === 'PUT') {
    const fileId = id.parse(decodePathParam(fileReplaceMatch[1]!));
    const query = replaceFileQuery.parse(parseQueryObject(url.searchParams));
    const precheck = precheckUploadHeaders(request);
    // 先校验权限、目标存在与同类匹配，并分配本次替换独享的不可变随机 R2 对象键
    const { data: prepared } = await callDoJson<{ oldVersion: number; nextVersion: number; r2Key: string }>(
      stub,
      `/internal/files/${fileId}/prepare-replace`,
      { method: 'POST', token: grantToken, body: { kind: precheck.kind, sizeBytes: precheck.declaredBytes } },
    );
    const bytes = await readBoundedBytes(
      request,
      precheck.maxBytes,
      'FILE_TOO_LARGE',
      precheck.kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。',
    );
    const { kind, mimeType } = validateUpload(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), precheck.mimeType);

    await env.FILES.put(prepared.r2Key, bytes, { httpMetadata: { contentType: mimeType } });
    try {
      return await proxyDoJson(
        stub,
        `/internal/files/${fileId}/commit-replace`,
        origin,
        {
          method: 'POST',
          token: grantToken,
          body: {
            expectedOldVersion: prepared.oldVersion,
            r2Key: prepared.r2Key,
            kind,
            mimeType,
            sizeBytes: bytes.byteLength,
            pageCount: kind === 'pdf' ? (query.pageCount ?? 1) : 1,
          },
        },
      );
    } catch (error) {
      // 仅删除本次请求独享的随机键，绝不误删已提交版本
      await env.FILES.delete(prepared.r2Key).catch(() => {});
      throw error;
    }
  }

  const fileContentMatch = subPath.match(/^\/files\/([^/]+)\/content$/);
  if (fileContentMatch && method === 'GET') {
    const fileId = id.parse(decodePathParam(fileContentMatch[1]!));
    const download = url.searchParams.get('download') === '1';

    let { data: meta } = await callDoJson<{
      name: string; mimeType: string; version: number; etag: string; r2Key: string;
    }>(stub, `/internal/files/${fileId}/authorize-read`, { method: 'POST', token: grantToken, body: { download } });

    const buildFileHeaders = (info: typeof meta) => new Headers({
      'ETag': info.etag,
      'Cache-Control': download ? 'private, no-store' : 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'X-Console-Realtime': 'ws',
    });

    if (!download && matchesIfNoneMatch(request.headers.get('If-None-Match'), meta.etag)) {
      return new Response(null, { status: 304, headers: buildFileHeaders(meta) });
    }

    let object = await env.FILES.get(meta.r2Key);
    if (!object) {
      // 若恰好命中并发原地替换刚清理旧版本的瞬间窗口，重查最新元数据重试一次
      const retry = await callDoJson<typeof meta>(
        stub, `/internal/files/${fileId}/authorize-read`, { method: 'POST', token: grantToken, body: { download } },
      );
      if (retry.data.r2Key !== meta.r2Key) {
        meta = retry.data;
        if (!download && matchesIfNoneMatch(request.headers.get('If-None-Match'), meta.etag)) {
          return new Response(null, { status: 304, headers: buildFileHeaders(meta) });
        }
        object = await env.FILES.get(meta.r2Key);
      }
    }
    if (!object) {
      throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
    }

    const headers = buildFileHeaders(meta);
    headers.set('Content-Type', meta.mimeType);
    if (typeof object.size === 'number' && Number.isFinite(object.size) && object.size >= 0) {
      headers.set('Content-Length', String(object.size));
    }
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
    const fallbackOrigin = url.origin;

    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      try {
        const originUrl = resolveAllowedOrigin(request, env);
        return await handleApiRequest(request, env, url, originUrl);
      } catch (error) {
        let origin = fallbackOrigin;
        try { origin = resolveAllowedOrigin(request, env).origin; } catch {}
        return apiError(error, origin);
      }
    }

    let origin = fallbackOrigin;
    try {
      origin = resolveAllowedOrigin(request, env).origin;
    } catch (error) {
      return apiError(error, fallbackOrigin);
    }

    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      const headers = new Headers({ Allow: 'GET, HEAD' });
      applySecurityHeaders(headers, origin, false);
      return new Response(null, { status: 405, headers });
    }

    let assetRequest = request;
    if (url.pathname === '/' || url.pathname === '/index') {
      const indexUrl = new URL(url.toString());
      indexUrl.pathname = '/index.html';
      assetRequest = new Request(indexUrl.toString(), request);
    }
    const assetResponse = await env.ASSETS.fetch(assetRequest);
    const headers = new Headers(assetResponse.headers);
    // /assets/* 与 /pdfjs/* 不在 runWorkerFirst 内，由 ASSETS 结合 web/public/_headers 直接下发缓存头
    applySecurityHeaders(headers, origin, false);
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};
