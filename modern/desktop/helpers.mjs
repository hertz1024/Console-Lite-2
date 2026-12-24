export const MAX_ATTACHMENT_BYTES = 512 * 1024 * 1024;
export { sanitizeFilename } from '../common/save-filename.mjs';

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
