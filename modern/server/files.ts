import { AppError } from './errors.js';

export const maxFileBytes = 20 * 1024 * 1024;
export const maxMeetingFileCount = 40;
export const maxMeetingFileBytes = 100 * 1024 * 1024;
export const maxPdfPages = 2000;
export const allowedFileMimeTypes = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export type MeetingFileKind = 'pdf' | 'image';

export type MeetingFile = {
  id: string;
  name: string;
  kind: MeetingFileKind;
  mimeType: string;
  sizeBytes: number;
  pageCount: number;
  createdAt: number;
};

export type PublishedFile = {
  fileId: string;
  name: string;
  kind: MeetingFileKind;
  mimeType: string;
  page: number;
  pageCount: number;
};

function matchesMagic(buffer: Buffer, mimeType: string): boolean {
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
    default:
      return false;
  }
}

export function validateUpload(buffer: Buffer, contentType: string): { kind: MeetingFileKind; mimeType: string } {
  if (buffer.length > maxFileBytes) {
    throw new AppError(413, 'FILE_TOO_LARGE', '单个资料文件不能超过 20 MB。');
  }
  const mimeType = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (buffer.length === 0 || !allowedFileMimeTypes.includes(mimeType as typeof allowedFileMimeTypes[number])
      || !matchesMagic(buffer, mimeType)) {
    throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF 或 PNG／JPEG／GIF／WebP 图片。');
  }
  return { kind: mimeType === 'application/pdf' ? 'pdf' : 'image', mimeType };
}

export function publishFileFrame(files: MeetingFile[], fileId: string, page = 1): PublishedFile {
  const file = files.find((item) => item.id === fileId);
  if (!file) throw new AppError(404, 'FILE_NOT_FOUND', '未找到此资料文件。');
  const pageCount = file.kind === 'image' ? 1 : file.pageCount;
  if (!Number.isInteger(page) || page < 1 || page > pageCount) {
    throw new AppError(409, 'FILE_PAGE_OUT_OF_RANGE', '页码超出此文件范围。');
  }
  return {
    fileId: file.id,
    name: file.name,
    kind: file.kind,
    mimeType: file.mimeType,
    page: file.kind === 'image' ? 1 : page,
    pageCount,
  };
}
