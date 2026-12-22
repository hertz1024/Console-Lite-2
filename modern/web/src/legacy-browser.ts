import { estimatePdfPageCount, readLegacyTarBytesInBrowser } from '../../common/legacy-import/browser.js'
import { ApiError, combineRequestSignal, meetingPath, request, type OwnerAccess, type Snapshot } from './api'

const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024
const MAX_MEETING_FILE_COUNT = 40
const MAX_MEETING_FILE_BYTES = 100 * 1024 * 1024
const MAX_PDF_PAGES = 2000
const MAX_STRUCTURED_WARNINGS = 200
const MAX_WARNING_LENGTH = 300
const IMPORT_STEP_TIMEOUT_MS = 60_000

type ParsedConference = Awaited<ReturnType<typeof readLegacyTarBytesInBrowser>>['conferences'][number]

export interface BrowserLegacyArchive {
  conferences: ParsedConference[]
}

export interface LegacyConferenceSummary {
  id: string
  name: string
  seatCount: number
  timerCount: number
  speakerListCount: number
  voteCount: number
  fileCount: number
  warnings: string[]
}

function sanitizeWarningsForStructuredApi(warnings: string[]): string[] {
  const cleaned = warnings
    .map((item) => item.trim().slice(0, MAX_WARNING_LENGTH))
    .filter(Boolean)
  if (cleaned.length <= MAX_STRUCTURED_WARNINGS) return cleaned
  const omitted = cleaned.length - (MAX_STRUCTURED_WARNINGS - 1)
  return [...cleaned.slice(0, MAX_STRUCTURED_WARNINGS - 1), `另有 ${omitted} 条旧版迁移提示已省略。`]
}

function toUploadBody(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>
  }
  return new Uint8Array(bytes)
}

/**
 * 在浏览器本地解析旧版 .tar / .tar.gz 归档（零服务端大内存开销），返回委员会预览摘要及原始解析结果。
 */
export async function inspectLegacyArchiveInBrowser(
  file: File,
  signal?: AbortSignal,
): Promise<{
  archive: BrowserLegacyArchive
  conferences: LegacyConferenceSummary[]
}> {
  const raw = new Uint8Array(await file.arrayBuffer())
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  let parsed: BrowserLegacyArchive
  try {
    parsed = await readLegacyTarBytesInBrowser(raw, {
      maxBytes: MAX_ARCHIVE_BYTES,
      maxEntries: 10_000,
      maxConferences: 100,
      maxFilesPerConference: MAX_MEETING_FILE_COUNT * 2,
      maxDbDecompressedBytes: 32 * 1024 * 1024,
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'LEGACY_ARCHIVE_INVALID'
    throw new ApiError(code === 'ARCHIVE_TOO_LARGE' ? 413 : 400, code)
  }
  if (!parsed.conferences.length) {
    throw new ApiError(400, 'LEGACY_ARCHIVE_EMPTY')
  }
  return {
    archive: parsed,
    conferences: parsed.conferences.map((conf) => ({
      id: conf.id,
      name: conf.name,
      seatCount: conf.seats.length,
      timerCount: conf.timers.length,
      speakerListCount: conf.speakerLists.length,
      voteCount: conf.votes.length,
      fileCount: conf.files.length,
      warnings: conf.warnings,
    })),
  }
}

/**
 * 将浏览器本地解析出的单个旧版委员会通过结构化建会 API + 逐文件上传 API 写入边缘云端（绕开 Worker 128 MB 内存限制）。
 */
export async function importLegacyConferenceFromBrowser(
  archive: BrowserLegacyArchive,
  conferenceId: string,
  options?: {
    signal?: AbortSignal
    onProgress?: (uploaded: number, total: number, fileName: string) => void
  },
): Promise<OwnerAccess & { warnings: string[] }> {
  const signal = options?.signal
  const conf = archive.conferences.find((item) => item.id === conferenceId)
  if (!conf) throw new ApiError(404, 'LEGACY_CONFERENCE_NOT_FOUND')

  const warnings = [...conf.warnings]
  if (conf.seats.length > 200) {
    warnings.push(`旧版共有 ${conf.seats.length} 个席位，云端版已导入前 200 个。`)
  }

  const structuredPayload = {
    title: conf.name,
    seats: conf.seats.slice(0, 200).map((seat) => ({
      name: seat.name,
      present: Boolean(seat.present),
    })),
    timers: conf.timers.slice(0, 100).map((timer) => ({
      label: timer.label,
      durationMs: timer.duration * 1000,
      remainingMs: timer.left * 1000,
    })),
    speakerLists: conf.speakerLists.slice(0, 50).map((list) => {
      const entries = list.entries.slice(0, 200)
      return {
        name: list.name,
        entries,
        currentIndex: Math.max(0, Math.min(list.currentIndex, entries.length)),
        eachDurationMs: list.eachSeconds * 1000,
        eachRemainingMs: list.eachLeftSeconds * 1000,
        totalDurationMs: list.totalSeconds * 1000,
        totalRemainingMs: list.totalLeftSeconds * 1000,
      }
    }),
    votes: conf.votes.slice(0, 100).map((vote) => {
      const matrix = vote.matrix.slice(0, 200)
      return {
        title: vote.title,
        target: vote.target === -1 ? -1 : Math.min(Math.max(0, vote.target), 200),
        roundLimit: vote.roundLimit,
        hasActivity: vote.iteration > 0 || matrix.some((row) => row.status !== 'pending'),
        running: vote.running,
        matrix: matrix.map((row) => ({
          name: row.name,
          ballot: row.status === 'pending' ? null : row.status,
        })),
      }
    }),
    warnings: sanitizeWarningsForStructuredApi(warnings),
  }

  const created = await request<OwnerAccess & { warnings?: string[] }>(
    '/api/meetings/import-structured',
    'POST',
    structuredPayload,
    { signal, timeoutMs: IMPORT_STEP_TIMEOUT_MS },
  )

  let latestSnapshot: Snapshot = created.snapshot
  const mergedWarnings = [...(created.warnings ?? structuredPayload.warnings)]
  let uploadedCount = 0
  let uploadedBytes = 0
  const totalCandidates = conf.files.length

  for (let i = 0; i < totalCandidates; i += 1) {
    const rawFile = conf.files[i]!
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    if (uploadedCount >= MAX_MEETING_FILE_COUNT) {
      mergedWarnings.push(`资料数量超过上限，已跳过「${rawFile.name}」。`)
      continue
    }
    if (rawFile.mimeType === 'image/bmp') {
      mergedWarnings.push(`资料「${rawFile.name}」不符合云端放映要求（不支持 BMP），已跳过。`)
      continue
    }
    const maxSingle = rawFile.kind === 'markdown' ? MAX_MARKDOWN_BYTES : MAX_FILE_BYTES
    if (rawFile.bytes.byteLength > maxSingle) {
      mergedWarnings.push(`资料「${rawFile.name}」超出单文件大小上限，已跳过。`)
      continue
    }
    if (uploadedBytes + rawFile.bytes.byteLength > MAX_MEETING_FILE_BYTES) {
      mergedWarnings.push(`资料总容量超过上限，已跳过「${rawFile.name}」。`)
      continue
    }

    let pageCount = 1
    if (rawFile.kind === 'pdf') {
      const estimated = estimatePdfPageCount(rawFile.bytes, MAX_PDF_PAGES + 1)
      if (estimated !== null) {
        if (estimated > MAX_PDF_PAGES) {
          pageCount = MAX_PDF_PAGES
          mergedWarnings.push(`PDF 资料「${rawFile.name}」页数超过云端上限（${MAX_PDF_PAGES} 页），翻页范围已限制在前 ${MAX_PDF_PAGES} 页。`)
        } else {
          pageCount = estimated
        }
      } else {
        mergedWarnings.push(`PDF 资料「${rawFile.name}」未能自动识别总页数，暂按 1 页导入；如需多页翻页请原地替换一次文件。`)
      }
    }

    options?.onProgress?.(i + 1, totalCandidates, rawFile.name)
    const { signal: fileSignal, cleanup } = combineRequestSignal(signal, IMPORT_STEP_TIMEOUT_MS)
    try {
      const query = new URLSearchParams({ name: rawFile.name })
      if (rawFile.kind === 'pdf') query.set('pageCount', String(pageCount))
      const uploadResponse = await fetch(`${meetingPath(created.meetingId)}/files?${query}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: fileSignal,
        headers: { 'Content-Type': rawFile.mimeType },
        body: toUploadBody(rawFile.bytes),
      })
      if (!uploadResponse.ok) {
        if (uploadResponse.status === 401 || uploadResponse.status === 403) {
          mergedWarnings.push('上传资料期间会话已失效，已中止剩余资料上传。')
          break
        }
        mergedWarnings.push(`资料「${rawFile.name}」上传失败，已跳过。`)
        continue
      }
      const uploaded = await uploadResponse.json() as { snapshot: Snapshot }
      latestSnapshot = uploaded.snapshot
      uploadedCount += 1
      uploadedBytes += rawFile.bytes.byteLength
    } catch (error) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        mergedWarnings.push(`资料「${rawFile.name}」上传超时，已跳过。`)
      } else {
        mergedWarnings.push(`资料「${rawFile.name}」上传失败，已跳过。`)
      }
    } finally {
      cleanup()
    }
  }

  return {
    meetingId: created.meetingId,
    recoveryKey: created.recoveryKey,
    snapshot: latestSnapshot,
    warnings: mergedWarnings,
  }
}
