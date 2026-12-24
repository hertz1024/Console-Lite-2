import { detectFileSignature, isValidBmpHeader } from '../common/file-signature.js';
import { clearPdfPageCache, openPdf, renderPdfPage } from './pdf.js';
import { decodeMarkdownBytes, isValidMarkdownBytes, renderSafeMarkdown } from '../common/markdown.js';

const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 10 * 1024 * 1024;

function detectLocalFileKind(source) {
  const lower = (source.name || '').toLowerCase();
  if (source.type === 'application/pdf' || lower.endsWith('.pdf')) {
    return { kind: 'pdf', type: 'application/pdf' };
  }
  if (source.type === 'text/markdown' || source.type === 'text/x-markdown' || lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return { kind: 'markdown', type: 'text/markdown' };
  }
  if (/^image\/(png|jpeg|gif|webp|bmp)$/.test(source.type)) {
    return { kind: 'image', type: source.type };
  }
  if (!source.type) {
    if (lower.endsWith('.png')) return { kind: 'image', type: 'image/png' };
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return { kind: 'image', type: 'image/jpeg' };
    if (lower.endsWith('.gif')) return { kind: 'image', type: 'image/gif' };
    if (lower.endsWith('.webp')) return { kind: 'image', type: 'image/webp' };
    if (lower.endsWith('.bmp')) return { kind: 'image', type: 'image/bmp' };
  }
  return null;
}

export async function inspectFile(source, desktop, expectedKind) {
  const detected = detectLocalFileKind(source);
  if (!detected || (expectedKind && detected.kind !== expectedKind)) return { error: 'type' };
  const { kind, type } = detected;
  const limit = kind === 'markdown' ? MAX_MARKDOWN_BYTES : MAX_ATTACHMENT_BYTES;
  if (!source.size || source.size > limit) return { error: 'size' };
  const sample = kind === 'markdown' ? source : source.slice(0, 18);
  const bytes = new Uint8Array(await sample.arrayBuffer());
  const valid = kind === 'markdown' ? isValidMarkdownBytes(bytes)
    : type === 'image/bmp' ? isValidBmpHeader(bytes, source.size)
      : detectFileSignature(bytes) === type;
  if (!valid) return { error: 'content' };
  const payload = !desktop ? null : sample === source ? bytes : new Uint8Array(await source.arrayBuffer());
  return { kind, type, payload };
}

export function releaseFile(file) {
  file.document?.then((documentProxy) => {
    clearPdfPageCache(documentProxy);
    return documentProxy.destroy();
  }).catch(() => {});
}

export async function buildFileFrame(file, page, stale) {
  const { kind, name, version, source } = file;
  if (kind === 'pdf') {
    file.document ??= openPdf(source).catch((error) => {
      file.document = null;
      throw error;
    });
    const pdf = await file.document;
    if (stale()) return null;
    page = Math.min(page, pdf.numPages);
    const src = await renderPdfPage(pdf, page);
    return { kind, name, src, page, pageCount: pdf.numPages, version };
  }
  if (kind === 'markdown') {
    const bytes = new Uint8Array(await source.arrayBuffer());
    if (stale()) return null;
    const html = renderSafeMarkdown(decodeMarkdownBytes(bytes));
    return { kind, key: file.localKey, name, html, scrollRatio: file.scrollRatio, version };
  }
  const src = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(source);
  });
  if (stale()) return null;
  const image = new Image();
  image.src = src;
  await image.decode();
  return { kind, name, src, version };
}
