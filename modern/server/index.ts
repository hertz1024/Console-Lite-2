import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openDatabase } from './database.js';

const {
  DATABASE_URL, HOST = '127.0.0.1', PORT = '3000', WEB_ORIGIN, SECURE_COOKIES, STATIC_DIR,
  TRUST_PROXY, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_CREATE_MAX, RATE_LIMIT_RECOVER_MAX, RATE_LIMIT_REDEEM_MAX,
} = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL before starting the server.');
const port = Number(PORT);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be between 1 and 65535.');

function optionalInt(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

const trustProxy = TRUST_PROXY === undefined || TRUST_PROXY === '' ? undefined
  : TRUST_PROXY === 'true' ? true
  : TRUST_PROXY === 'false' ? false
  : /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY)
  : TRUST_PROXY;

if (TRUST_PROXY === 'true') {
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

const bundle = new URL('../dist/cloud/', import.meta.url);
const staticDir = STATIC_DIR ?? (existsSync(new URL('index.html', bundle)) ? fileURLToPath(bundle) : undefined);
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
});
const server = app.listen(port, HOST, () => {
  console.log(`Console-Lite API listening on ${HOST}:${port}`);
});

async function shutdown() {
  server.close();
  server.closeAllConnections();
  await pool.end();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
