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

const pendingPdfBytes = new Map<string, ArrayBuffer>()
const MAX_PENDING_PDF_HANDOFFS = 4

function pdfHandoffKey(meetingId: string, fileId: string, version = 1): string {
  return `${meetingId}\0${fileId}\0${version}`
}

export function stashPdfHandoff(meetingId: string, fileId: string, version: number | undefined, bytes: ArrayBuffer): void {
  const key = pdfHandoffKey(meetingId, fileId, version)
  pendingPdfBytes.delete(key)
  while (pendingPdfBytes.size >= MAX_PENDING_PDF_HANDOFFS) {
    const oldest = pendingPdfBytes.keys().next().value
    if (oldest === undefined) break
    pendingPdfBytes.delete(oldest)
  }
  pendingPdfBytes.set(key, bytes)
}

export function consumePdfHandoff(meetingId: string, fileId: string, version: number | undefined): ArrayBuffer | null {
  const key = pdfHandoffKey(meetingId, fileId, version)
  const bytes = pendingPdfBytes.get(key)
  if (!bytes) return null
  pendingPdfBytes.delete(key)
  return bytes
}

export function clearPdfHandoffs(): void {
  pendingPdfBytes.clear()
}

export async function inspectPdfPages(source: File | ArrayBuffer): Promise<number> {
  const pdfjs = await loadPdfJs()
  const raw = source instanceof ArrayBuffer ? source.slice(0) : await source.arrayBuffer()
  const data = new Uint8Array(raw)
  const task = pdfjs.getDocument(pdfDocumentOptions(data))
  try {
    const doc = await task.promise
    return doc.numPages
  } finally {
    await task.destroy().catch(() => {})
  }
}

async function openPdfData(data: Uint8Array, signal?: AbortSignal): Promise<LoadedPdf> {
  const pdfjs = await loadPdfJs()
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

export async function loadPdfFromBytes(bytes: ArrayBuffer, signal?: AbortSignal): Promise<LoadedPdf> {
  return openPdfData(new Uint8Array(bytes), signal)
}

export async function loadPdfFromUrl(url: string, signal?: AbortSignal): Promise<LoadedPdf> {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-cache', signal })
  if (!response.ok) throw new ApiError(response.status)
  const data = new Uint8Array(await response.arrayBuffer())
  return openPdfData(data, signal)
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
