import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const CONNECTION_HASH_RE = /^#(?:invite=(?:[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\.)?[A-Za-z0-9_-]{43}|meeting=[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i;

/**
 * 校验云端客户端连接 URL 的 hash 片段：允许旧 43 位邀请令牌、带会议 UUID 前缀的自包含邀请令牌与会议 ID。
 * @param {string} hash
 * @returns {boolean}
 */
export function isValidConnectionHash(hash) {
  return typeof hash === 'string' && (hash === '' || CONNECTION_HASH_RE.test(hash));
}

/**
 * 校验云端保存记录的二进制视图，确保仅接受非空且未超限的 Uint8Array 并返回精确切片。
 * @param {unknown} contents
 * @returns {Buffer}
 */
export function validateRecordContents(contents) {
  if (!(contents instanceof Uint8Array) || contents.byteLength <= 0 || contents.byteLength > MAX_RECORD_BYTES) {
    throw new Error('Invalid record file');
  }
  return Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength);
}

/**
 * 桌面窗口只允许导航到本地内置的根页面。API 和附件仅供请求，不作为页面打开。
 * @param {string} destination
 * @param {string | undefined} origin
 * @returns {boolean}
 */
export function isAllowedNavigation(destination, origin) {
  if (typeof destination !== 'string' || typeof origin !== 'string' || !origin) {
    return false;
  }
  try {
    const url = new URL(destination);
    return url.origin === origin && !url.username && !url.password
      && url.pathname === '/' && !url.search && isValidConnectionHash(url.hash);
  } catch {
    return false;
  }
}

/**
 * 校验当前 IPC 发送帧 URL 是否对应本地启动页文件，兼容 Windows 盘符大小写差异并拒绝查询参数与哈希注入。
 * @param {string | undefined} frameUrl
 * @param {string} launcherPath
 * @param {NodeJS.Platform} [platform=process.platform]
 * @returns {boolean}
 */
export function isLauncherFrameUrl(frameUrl, launcherPath, platform = process.platform) {
  if (typeof frameUrl !== 'string' || typeof launcherPath !== 'string' || !frameUrl || !launcherPath) {
    return false;
  }
  try {
    const url = new URL(frameUrl);
    if (url.protocol !== 'file:' || url.search || url.hash) {
      return false;
    }
    const windows = platform === 'win32';
    const pathApi = windows ? path.win32 : path.posix;
    const resolvedFrame = pathApi.resolve(fileURLToPath(url, { windows }));
    const resolvedLauncher = pathApi.resolve(launcherPath);
    return windows
      ? resolvedFrame.toLowerCase() === resolvedLauncher.toLowerCase()
      : resolvedFrame === resolvedLauncher;
  } catch {
    return false;
  }
}

/**
 * 校验并规范化打包期注入的默认云端服务地址（仅允许根路径 HTTPS 或本机回环 HTTP）。
 * 未配置或空白时返回空字符串；配置了非法 URL 时抛出明确错误以阻断坏包构建。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeDefaultOrigin(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new Error('CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN must be a valid https:// origin.');
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN: "${trimmed}"`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
  ) {
    throw new Error(`CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN must be a root https:// origin (or loopback http://): "${trimmed}"`);
  }
  return `${url.origin}/`;
}

/**
 * 清洗本地保存的 connection.json，仅保留非空白合法字符串的已知连接键，防止脏值或原型键污染。
 * @param {unknown} raw
 * @returns {{ endpoint?: string, controller?: string, projector?: string }}
 */
export function parseSavedConnection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  for (const key of ['endpoint', 'controller', 'projector']) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value === 'string' && value.trim()) {
      result[key] = value.trim();
    }
  }
  return result;
}

const BUNDLED_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.pfb': 'application/x-font-type1',
  '.ico': 'image/x-icon',
};

/**
 * 为云端桌面端内置前端页面生成严格 CSP（仅允许连接当前已验证的云端 origin 与其对应 WS/WSS 协议）。
 * @param {string} origin
 * @returns {string}
 */
export function buildDesktopCloudCsp(origin) {
  const parsed = new URL(origin);
  const wsOrigin = `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}`;
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' blob: data:",
    `connect-src 'self' ${wsOrigin}`,
    "worker-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * 将同源请求路径安全映射到桌面端内置 dist/cloud 静态资产文件，防止路径穿越与未知扩展名暴露。
 * @param {string} rootDir
 * @param {string} pathname
 * @param {NodeJS.Platform} [platform=process.platform]
 * @returns {{ filePath: string, contentType: string, isHtml: boolean, immutable: boolean } | null}
 */
export function resolveBundledAssetPath(rootDir, pathname, platform = process.platform) {
  if (typeof rootDir !== 'string' || !rootDir || typeof pathname !== 'string') return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) return null;
  const isEntry = decoded === '/';
  if (!isEntry && decoded !== '/NOTICES.txt' && !decoded.startsWith('/assets/') && !decoded.startsWith('/pdfjs/')) return null;
  const relativePath = isEntry ? 'index.html' : decoded.slice(1);
  if (!relativePath || relativePath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return null;
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalizedRoot = pathApi.resolve(rootDir);
  const filePath = pathApi.resolve(normalizedRoot, relativePath);
  const rootPrefix = normalizedRoot.endsWith(pathApi.sep) ? normalizedRoot : `${normalizedRoot}${pathApi.sep}`;
  const inRoot = platform === 'win32'
    ? filePath.toLowerCase().startsWith(rootPrefix.toLowerCase())
    : filePath.startsWith(rootPrefix);
  if (!inRoot) return null;
  const ext = pathApi.extname(filePath).toLowerCase();
  const contentType = BUNDLED_MIME_TYPES[ext];
  if (!contentType || (!isEntry && ext === '.html')) return null;
  return {
    filePath,
    contentType,
    isHtml: ext === '.html',
    immutable: relativePath.startsWith('assets/'),
  };
}
