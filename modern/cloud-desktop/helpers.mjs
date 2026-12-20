import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_RECORD_BYTES = 64 * 1024 * 1024;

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
