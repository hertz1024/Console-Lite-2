let engine;

function bytes(base64) {
  const binary = atob(base64);
  const output = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) output[i] = binary.charCodeAt(i);
  return output;
}

async function loadEngine() {
  const packed = bytes(document.getElementById('pdf-runtime').textContent);
  const unpacked = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const { module, worker, assets } = await new Response(unpacked).json();
  const moduleUrl = URL.createObjectURL(new Blob([module], { type: 'text/javascript' }));
  let pdfjs;
  try {
    pdfjs = await import(/* @vite-ignore */ moduleUrl);
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
  const workerUrl = URL.createObjectURL(new Blob([worker], { type: 'text/javascript' }));
  const port = new Worker(workerUrl, { name: 'Console Lite 2 PDF' });
  try {
    await new Promise((resolve, reject) => {
      port.addEventListener('message', resolve, { once: true });
      port.addEventListener('error', reject, { once: true });
    });
  } catch (error) {
    port.terminate();
    throw error;
  } finally {
    URL.revokeObjectURL(workerUrl);
  }
  const resourceCache = new Map();
  class BinaryDataFactory {
    async fetch({ kind, filename }) {
      const cacheKey = `${kind}\0${filename}`;
      let decoded = resourceCache.get(cacheKey);
      if (!decoded) {
        const resource = assets[kind]?.[filename];
        if (!resource) throw new Error(`Missing PDF resource: ${filename}`);
        decoded = bytes(resource);
        resourceCache.set(cacheKey, decoded);
        delete assets[kind][filename];
      }
      // Return a copy so PDF.js cannot mutate or detach the cached buffer when transferring to the worker.
      return decoded.slice();
    }
  }
  return { pdfjs, worker: pdfjs.PDFWorker.create({ port }), BinaryDataFactory };
}

export async function openPdf(file) {
  const { pdfjs, worker, BinaryDataFactory } = await (engine ??= loadEngine().catch((error) => {
    engine = undefined;
    throw error;
  }));
  const task = pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    worker, BinaryDataFactory,
    useWorkerFetch: false,
    disableWorkerRendering: true,
  });
  try {
    return await task.promise;
  } catch (error) {
    await task.destroy().catch(() => {});
    throw error;
  }
}

const MIN_PDF_SCALE = 0.05;
const MAX_PDF_SCALE = 8;
const MAX_CANVAS_SIDE = 4096;
const MAX_CANVAS_PIXELS = 4096 * 4096;
const PDF_PAGE_CACHE_LIMIT = 3;
const pageCache = new Map();
let cachedDocument = null;
let cacheEpoch = 0;

export function clearPdfPageCache(documentProxy) {
  if (documentProxy && cachedDocument !== documentProxy) return;
  pageCache.clear();
  cachedDocument = null;
  cacheEpoch += 1;
}

export async function renderPdfPage(documentProxy, pageNumber) {
  if (cachedDocument !== documentProxy) {
    pageCache.clear();
    cachedDocument = documentProxy;
    cacheEpoch += 1;
  }
  const cached = pageCache.get(pageNumber);
  if (cached !== undefined) {
    pageCache.delete(pageNumber);
    pageCache.set(pageNumber, cached);
    return cached;
  }
  const epoch = cacheEpoch;
  const page = await documentProxy.getPage(pageNumber);
  try {
    const original = page.getViewport({ scale: 1 });
    if (!Number.isFinite(original.width) || !Number.isFinite(original.height)
        || original.width <= 0 || original.height <= 0) {
      throw new Error('Invalid PDF page dimensions');
    }
    const rawScale = Math.min(1920 / original.width, 1440 / original.height);
    const areaScale = Math.sqrt(MAX_CANVAS_PIXELS / (original.width * original.height));
    const sideScale = Math.min(MAX_CANVAS_SIDE / original.width, MAX_CANVAS_SIDE / original.height);
    const clampedRaw = Math.max(MIN_PDF_SCALE, Math.min(MAX_PDF_SCALE, rawScale));
    const scale = Math.min(clampedRaw, areaScale, sideScale);
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new Error('Invalid PDF page scale');
    }
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    try {
      canvas.width = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(viewport.width)));
      canvas.height = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(viewport.height)));
      await page.render({ canvas, viewport }).promise;
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((result) => {
          if (result) resolve(result);
          else reject(new Error('Failed to encode PDF page image'));
        }, 'image/png');
      });
      const src = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read PDF page image'));
        reader.readAsDataURL(blob);
      });
      if (epoch === cacheEpoch && cachedDocument === documentProxy) {
        pageCache.set(pageNumber, src);
        while (pageCache.size > PDF_PAGE_CACHE_LIMIT) {
          pageCache.delete(pageCache.keys().next().value);
        }
      }
      return src;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    page.cleanup();
  }
}
