import { isValidMarkdownBytes } from '../common/markdown-bytes.js';
import { AppError } from './errors.js';

export const maxFileBytes = 20 * 1024 * 1024;
export const maxMarkdownBytes = 2 * 1024 * 1024;
export const maxMeetingFileCount = 40;
export const maxMeetingFileBytes = 100 * 1024 * 1024;
export const maxPdfPages = 2000;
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

export function normalizeUploadMimeType(contentType: string): { kind: MeetingFileKind; mimeType: string; maxBytes: number } {
  const rawMime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const mimeType = rawMime === 'text/x-markdown' ? 'text/markdown' : rawMime;
  if (!allowedFileMimeTypes.includes(mimeType as typeof allowedFileMimeTypes[number])) {
    throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
  }
  const kind: MeetingFileKind = mimeType === 'application/pdf' ? 'pdf'
    : mimeType === 'text/markdown' ? 'markdown' : 'image';
  return { kind, mimeType, maxBytes: kind === 'markdown' ? maxMarkdownBytes : maxFileBytes };
}

export function matchesFileMagic(buffer: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case 'application/pdf':
      return buffer.length >= 8 && /^%PDF-[12]\.\d/.test(buffer.subarray(0, 8).toString('ascii'));
    case 'image/png':
      return buffer.length >= 8
        && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
        && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
    case 'image/jpeg':
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/gif': {
      if (buffer.length < 6) return false;
      const header = buffer.subarray(0, 6).toString('ascii');
      return header === 'GIF87a' || header === 'GIF89a';
    }
    case 'image/webp':
      return buffer.length >= 12
        && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    case 'text/markdown':
      return isValidMarkdownBytes(buffer);
    default:
      return false;
  }
}

export function validateUpload(buffer: Buffer, contentType: string): { kind: MeetingFileKind; mimeType: string } {
  if (buffer.length > maxFileBytes) {
    throw new AppError(413, 'FILE_TOO_LARGE', '单个资料文件不能超过 20 MB。');
  }
  const { kind, mimeType, maxBytes } = normalizeUploadMimeType(contentType);
  if (buffer.length > maxBytes) {
    throw new AppError(413, 'FILE_TOO_LARGE', kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。');
  }
  if (buffer.length === 0 || !matchesFileMagic(buffer, mimeType)) {
    throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
  }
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
