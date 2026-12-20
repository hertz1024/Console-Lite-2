import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { ApiError } from './api'

type PdfJsModule = typeof import('pdfjs-dist')
let enginePromise: Promise<PdfJsModule> | undefined

const pdfAssetBase = `${import.meta.env.BASE_URL}pdfjs/`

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

export async function loadPdfFromUrl(url: string): Promise<LoadedPdf> {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
  if (!response.ok) throw new ApiError(response.status)
  const pdfjs = await loadPdfJs()
  const data = new Uint8Array(await response.arrayBuffer())
  const task = pdfjs.getDocument(pdfDocumentOptions(data))
  try {
    const doc = await task.promise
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
): Promise<boolean> {
  const page = await doc.getPage(pageNumber)
  const base = page.getViewport({ scale: 1 })
  const fitWidth = Math.max(120, maxWidth)
  const fitHeight = Math.max(120, maxHeight)
  const ratio = Math.min(window.devicePixelRatio || 1, 2)
  const cssScale = Math.min(fitWidth / base.width, fitHeight / base.height)
  const viewport = page.getViewport({ scale: Math.max(0.1, cssScale * ratio) })
  canvas.width = Math.ceil(viewport.width)
  canvas.height = Math.ceil(viewport.height)
  const task = page.render({ canvas, viewport })
  onTask?.(task)
  try {
    await task.promise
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
