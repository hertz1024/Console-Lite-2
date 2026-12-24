import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openDatabase } from './database.js';

const {
  DATABASE_URL, HOST = '127.0.0.1', PORT = '3000', WEB_ORIGIN, SECURE_COOKIES, STATIC_DIR,
  TRUST_PROXY, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_CREATE_MAX, RATE_LIMIT_RECOVER_MAX, RATE_LIMIT_REDEEM_MAX,
  SSE_LIMIT_PER_IP, SSE_LIMIT_PER_MEETING, SSE_LIMIT_TOTAL,
} = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL before starting the server.');
const port = Number(PORT);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be between 1 and 65535.');

function optionalInt(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

const trimmedTrustProxy = TRUST_PROXY?.trim();
const trustProxy = !trimmedTrustProxy ? undefined
  : trimmedTrustProxy === 'true' ? true
  : trimmedTrustProxy === 'false' ? false
  : /^\d+$/.test(trimmedTrustProxy) ? Number(trimmedTrustProxy)
  : trimmedTrustProxy;

if (trimmedTrustProxy === 'true') {
  console.warn('Warning: TRUST_PROXY=true trusts arbitrary X-Forwarded-For headers; prefer a hop count (e.g. 1) or loopback.');
}

let webOrigin: string | undefined;
if (WEB_ORIGIN !== undefined && WEB_ORIGIN.trim() !== '') {
  let parsed: URL;
  try {
    parsed = new URL(WEB_ORIGIN.trim());
  } catch {
    throw new Error('WEB_ORIGIN must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WEB_ORIGIN must use http:// or https://.');
  }
  webOrigin = parsed.origin;
} else if (process.env.NODE_ENV === 'production') {
  console.warn('Warning: WEB_ORIGIN is not set in production; falling back to the request Host header.');
}

const secureCookies = SECURE_COOKIES === 'true'
  || (SECURE_COOKIES !== 'false' && Boolean(webOrigin?.startsWith('https://')));

const bundleCandidates = [
  new URL('../../cloud/', import.meta.url),
  new URL('../dist/cloud/', import.meta.url),
];
const trimmedStaticDir = STATIC_DIR?.trim();
const detectedBundle = bundleCandidates.find((candidate) => existsSync(new URL('index.html', candidate)));
const staticDir = trimmedStaticDir
  ? trimmedStaticDir
  : (detectedBundle ? fileURLToPath(detectedBundle) : undefined);
const pool = openDatabase(DATABASE_URL);
const app = createApp(pool, {
  secureCookies,
  webOrigin,
  staticDir,
  trustProxy,
  rateLimits: {
    windowMs: optionalInt(RATE_LIMIT_WINDOW_MS),
    create: optionalInt(RATE_LIMIT_CREATE_MAX),
    recover: optionalInt(RATE_LIMIT_RECOVER_MAX),
    redeem: optionalInt(RATE_LIMIT_REDEEM_MAX),
  },
  sseLimits: {
    perIp: optionalInt(SSE_LIMIT_PER_IP),
    perMeeting: optionalInt(SSE_LIMIT_PER_MEETING),
    total: optionalInt(SSE_LIMIT_TOTAL),
  },
});
const server = app.listen(port, HOST, () => {
  console.log(`Console-Lite-2 API listening on ${HOST}:${port}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // 先关闭空闲连接，给在途短事务（如返回恢复密钥的建会请求）留出排空窗口后再兜底强制断开长连接
  server.closeIdleConnections();
  const forceTimer = setTimeout(() => server.closeAllConnections(), 3_000);
  forceTimer.unref();
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 3_500))]);
  clearTimeout(forceTimer);
  server.closeAllConnections();
  await pool.end();
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
