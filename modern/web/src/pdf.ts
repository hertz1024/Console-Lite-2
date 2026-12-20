import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { ApiError } from './api'

type PdfJsModule = typeof import('pdfjs-dist')
let enginePromise: Promise<PdfJsModule> | undefined

const pdfAssetBase = `${import.meta.env.BASE_URL}pdfjs/`
const MIN_PDF_SCALE = 0.05
const MAX_PDF_SCALE = 8
const MAX_CANVAS_SIDE = 4096
const MAX_CANVAS_PIXELS = 4096 * 4096

function pdfDocumentOptions(data: Uint8Array) {
  return {
    data,
    cMapUrl: `${pdfAssetBase}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${pdfAssetBase}standard_fonts/`,
    wasmUrl: `${pdfAssetBase}wasm/`,
    useSystemFonts: true,
    disableWorkerRendering: true,
  }
}

export type LoadedPdf = {
  doc: PDFDocumentProxy
  destroy: () => Promise<void>
}

async function loadPdfJs(): Promise<PdfJsModule> {
  if (!enginePromise) {
    enginePromise = import('pdfjs-dist').then((module) => {
      module.GlobalWorkerOptions.workerSrc = workerUrl
      return module
    }).catch((error) => {
      // 首次网络波动失败时清空缓存，允许后续重试恢复
      enginePromise = undefined
      throw error
    })
  }
  return enginePromise
}

export async function inspectPdfPages(file: File): Promise<number> {
  const pdfjs = await loadPdfJs()
  const data = new Uint8Array(await file.arrayBuffer())
  const task = pdfjs.getDocument(pdfDocumentOptions(data))
  try {
    const doc = await task.promise
    return doc.numPages
  } finally {
    await task.destroy().catch(() => {})
  }
}

export async function loadPdfFromUrl(url: string, signal?: AbortSignal): Promise<LoadedPdf> {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal })
  if (!response.ok) throw new ApiError(response.status)
  const pdfjs = await loadPdfJs()
  const data = new Uint8Array(await response.arrayBuffer())
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const task = pdfjs.getDocument(pdfDocumentOptions(data))
  try {
    const doc = await task.promise
    if (signal?.aborted) {
      await task.destroy().catch(() => {})
      throw new DOMException('Aborted', 'AbortError')
    }
    return { doc, destroy: () => task.destroy() }
  } catch (error) {
    await task.destroy().catch(() => {})
    throw error
  }
}

export async function renderPdfPage(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  maxWidth: number,
  maxHeight: number,
  onTask?: (task: RenderTask | null) => void,
  isCancelled?: () => boolean,
): Promise<boolean> {
  const page = await doc.getPage(pageNumber)
  let task: RenderTask | null = null
  try {
    if (isCancelled?.()) return false
    const base = page.getViewport({ scale: 1 })
    if (!Number.isFinite(base.width) || !Number.isFinite(base.height) || base.width <= 0 || base.height <= 0) {
      throw new Error('Invalid PDF page dimensions')
    }
    const fitWidth = Math.max(120, maxWidth)
    const fitHeight = Math.max(120, maxHeight)
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const rawScale = Math.min(fitWidth / base.width, fitHeight / base.height) * ratio
    const areaScale = Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height))
    const sideScale = Math.min(MAX_CANVAS_SIDE / base.width, MAX_CANVAS_SIDE / base.height)
    const scale = Math.min(Math.max(MIN_PDF_SCALE, Math.min(MAX_PDF_SCALE, rawScale)), areaScale, sideScale)
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new Error('Invalid PDF page scale')
    }
    const viewport = page.getViewport({ scale })
    if (isCancelled?.()) return false
    canvas.width = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(viewport.width)))
    canvas.height = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(viewport.height)))
    task = page.render({ canvas, viewport })
    onTask?.(task)
    await task.promise
    if (isCancelled?.()) return false
    canvas.dataset.renderedPage = String(pageNumber)
    return true
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'RenderingCancelledException') return false
    throw error
  } finally {
    onTask?.(null)
    page.cleanup()
  }
}
