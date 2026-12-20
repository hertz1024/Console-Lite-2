export const MAX_ATTACHMENT_BYTES = 512 * 1024 * 1024;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

/**
 * 清洗桌面端保存对话框默认文件名：移除控制字符、替换 Windows 非法字符、清理尾随点与空格，并为保留设备名加前缀。
 * @param {unknown} title
 * @param {string} [fallback='未命名会议']
 * @returns {string}
 */
export function sanitizeFilename(title, fallback = '未命名会议') {
  const cleaned = (typeof title === 'string' ? title : '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .trim()
    .replace(/[. ]+$/, '');
  if (!cleaned) return fallback;
  return WINDOWS_RESERVED_NAME.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * 校验桌面端附件写入字节数组：必须为 Uint8Array 且不超过上限，返回安全 Buffer 切片。
 * @param {unknown} bytes
 * @returns {Buffer}
 */
export function validateAttachmentBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength <= 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('附件格式无效或超过大小上限。');
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
