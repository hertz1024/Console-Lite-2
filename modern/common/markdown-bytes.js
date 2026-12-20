/**
 * 校验字节序列是否为合法 UTF-8 文本且不含 NUL 控制字节（用于 .md 文件上传校验，零外部依赖）。
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isValidMarkdownBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return false;
  for (let i = 0; i < bytes.byteLength; ++i) {
    if (bytes[i] === 0) return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解码 Markdown UTF-8 字节为文本并去除可选 UTF-8 BOM。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeMarkdownBytes(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}
