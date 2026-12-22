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
 * 校验目标导航 URL 是否与已连接的云端服务端同源，畸形 URL 默认拦截。
 * @param {string} destination
 * @param {string | undefined} origin
 * @returns {boolean}
 */
export function isAllowedNavigation(destination, origin) {
  if (typeof destination !== 'string' || typeof origin !== 'string' || !origin) {
    return false;
  }
  try {
    return new URL(destination).origin === origin;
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
