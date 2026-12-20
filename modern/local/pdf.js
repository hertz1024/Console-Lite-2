let engine;

function bytes(base64) {
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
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
  const port = new Worker(workerUrl, { name: 'Console Lite PDF' });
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
  class BinaryDataFactory {
    async fetch({ kind, filename }) {
      const resource = assets[kind]?.[filename];
      if (!resource) throw new Error(`Missing PDF resource: ${filename}`);
      return bytes(resource);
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

export async function renderPdfPage(documentProxy, pageNumber) {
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
    canvas.width = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(viewport.width)));
    canvas.height = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(viewport.height)));
    await page.render({ canvas, viewport }).promise;
    return canvas.toDataURL('image/png');
  } finally {
    page.cleanup();
  }
}
