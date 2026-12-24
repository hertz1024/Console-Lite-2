// 只比较原始字节。Buffer.toString('ascii') 会清除最高位，导致不同的头部被当作同一格式。
export function detectFileSignature(bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (/^%PDF-[12]\.\d/.test(head)) return 'application/pdf';
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp';
  return null;
}

const bmpHeaders = new Set([12, 40, 52, 56, 108, 124]);

// BMP 仅在本地和旧版导入中支持。检查数据偏移与 DIB 头，避免误识别以 BM 开头的文本。
export function isValidBmpHeader(bytes, size = bytes.byteLength) {
  if (bytes.length < 18 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelOffset = view.getUint32(10, true);
  return view.getUint32(6, true) === 0 && pixelOffset >= 14 && pixelOffset < size && bmpHeaders.has(view.getUint32(14, true));
}
