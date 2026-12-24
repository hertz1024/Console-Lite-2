import { detectFileSignature } from '../common/file-signature.js';
import { isValidMarkdownBytes } from '../common/markdown-bytes.js';
import { AppError } from './errors.js';

export const maxFileBytes = 20 * 1024 * 1024;
export const maxMarkdownBytes = 2 * 1024 * 1024;
export const maxMeetingFileCount = 40;
export const maxMeetingFileBytes = 100 * 1024 * 1024;
export const maxPdfPages = 2000;
// PNG 至少包含签名、IHDR、非空 IDAT 和 IEND。流式上传只需保留这些结构所需的最小字节数。
const minPngBytes = 8 + 25 + 13 + 12;
export const fileProbeBytes = minPngBytes;
export const allowedFileMimeTypes = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/markdown',
] as const;

export type MeetingFileKind = 'pdf' | 'image' | 'markdown';

export type MeetingFile = {
  id: string;
  name: string;
  kind: MeetingFileKind;
  mimeType: string;
  sizeBytes: number;
  pageCount: number;
  version?: number;
  createdAt: number;
};

export type PublishedFile = {
  fileId: string;
  name: string;
  kind: MeetingFileKind;
  mimeType: string;
  page: number;
  pageCount: number;
  version?: number;
  scrollRatio?: number;
};

export function invalidFileType() {
  return new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
}

export function normalizeUploadMimeType(contentType: string): { kind: MeetingFileKind; mimeType: string; maxBytes: number } {
  const rawMime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const mimeType = rawMime === 'text/x-markdown' ? 'text/markdown' : rawMime;
  if (!allowedFileMimeTypes.includes(mimeType as typeof allowedFileMimeTypes[number])) throw invalidFileType();
  const kind: MeetingFileKind = mimeType === 'application/pdf' ? 'pdf'
    : mimeType === 'text/markdown' ? 'markdown' : 'image';
  return { kind, mimeType, maxBytes: kind === 'markdown' ? maxMarkdownBytes : maxFileBytes };
}

export function matchesFileMagic(buffer: Buffer, mimeType: string): boolean {
  if (mimeType === 'text/markdown') return isValidMarkdownBytes(buffer);
  if (detectFileSignature(buffer) !== mimeType) return false;
  if (mimeType !== 'image/png') return true;
  return buffer.length >= minPngBytes && buffer.readUInt32BE(8) === 13 && buffer.toString('latin1', 12, 16) === 'IHDR'
    && buffer.readUInt32BE(16) > 0 && buffer.readUInt32BE(20) > 0;
}

export function validateUpload(buffer: Buffer, contentType: string): { kind: MeetingFileKind; mimeType: string } {
  if (buffer.length > maxFileBytes) {
    throw new AppError(413, 'FILE_TOO_LARGE', '单个资料文件不能超过 20 MB。');
  }
  const { kind, mimeType, maxBytes } = normalizeUploadMimeType(contentType);
  if (buffer.length > maxBytes) {
    throw new AppError(413, 'FILE_TOO_LARGE', kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。');
  }
  if (!matchesFileMagic(buffer, mimeType)) throw invalidFileType();
  return { kind, mimeType };
}

export function publishFileFrame(files: MeetingFile[], fileId: string, page = 1, scrollRatio?: number): PublishedFile {
  const file = files.find((item) => item.id === fileId);
  if (!file) throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
  const pageCount = file.kind === 'pdf' ? file.pageCount : 1;
  if (!Number.isInteger(page) || page < 1 || page > pageCount) {
    throw new AppError(409, 'FILE_PAGE_OUT_OF_RANGE', '页码超出此文件范围。');
  }
  const clampedScroll = file.kind === 'markdown' && typeof scrollRatio === 'number' && Number.isFinite(scrollRatio)
    ? Math.max(0, Math.min(1, scrollRatio))
    : undefined;
  return {
    fileId: file.id,
    name: file.name,
    kind: file.kind,
    mimeType: file.mimeType,
    page: file.kind === 'pdf' ? page : 1,
    pageCount,
    version: file.version ?? 1,
    ...(clampedScroll !== undefined ? { scrollRatio: clampedScroll } : {}),
  };
}
