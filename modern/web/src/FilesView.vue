<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { ApiError, meetingPath, type Command, type ControlSnapshot, type MeetingFile, type PublishedFile } from './api'
import FileStage from './FileStage.vue'
import RecordDownload from './RecordDownload.vue'
import { inspectPdfPages, stashPdfHandoff } from './pdf'

const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024
const MAX_NAME_CODEPOINTS = 120
const UPLOAD_TIMEOUT_MS = 60_000

const props = defineProps<{
  meetingId: string
  files: MeetingFile[]
  publishedFile?: PublishedFile
  enabled: boolean
  connected: boolean
  submit: (command: Command) => Promise<ControlSnapshot | null>
  onUploaded: (snapshot: ControlSnapshot) => void
}>()
const activeId = defineModel<string>('activeId', { required: true })

const file = computed(() => props.files.find(item => item.id === activeId.value))
const isPublished = computed(() => Boolean(file.value && props.publishedFile?.fileId === file.value.id))
const search = ref('')
const filteredFiles = computed(() => {
  const query = search.value.trim().toLowerCase()
  if (!query) return props.files
  return props.files.filter(item =>
    item.name.toLowerCase().includes(query) || item.mimeType.toLowerCase().includes(query))
})

const picker = ref<HTMLInputElement | null>(null)
const replacePicker = ref<HTMLInputElement | null>(null)
const stageRef = ref<InstanceType<typeof FileStage> | null>(null)
const uploading = ref(false)
const replacing = ref(false)
const draggingReplace = ref(false)
const uploadError = ref('')
const previewPage = ref(1)
const previewScroll = ref(0)
let uploadController: AbortController | null = null
let pendingScrollSync: { fileId: string; ratio: number } | null = null
let scrollSyncInFlight = false

onUnmounted(() => {
  uploadController?.abort()
  uploadController = null
  pendingScrollSync = null
})

function normalizeFileName(rawName: string): string {
  const points = Array.from(rawName.replace(/[\u0000-\u001F\u007F]/g, ''))
    .filter((ch) => ch.length > 1 || !/[\uD800-\uDFFF]/.test(ch))
  if (!points.length) return '未命名文件'
  const joined = points.join('').trim()
  if (!joined) return '未命名文件'
  const fullPoints = Array.from(joined)
  if (fullPoints.length <= MAX_NAME_CODEPOINTS) return joined
  const extMatch = joined.match(/(\.[a-z0-9]{1,10})$/i)
  if (extMatch) {
    const ext = extMatch[1]!
    const extLen = Array.from(ext).length
    const baseBudget = Math.max(1, MAX_NAME_CODEPOINTS - extLen)
    const basePoints = Array.from(joined.slice(0, joined.length - ext.length))
    const trimmedBase = basePoints.slice(0, baseBudget).join('').trim()
    return (trimmedBase || 'file') + ext
  }
  return fullPoints.slice(0, MAX_NAME_CODEPOINTS).join('').trim() || '未命名文件'
}

function detectContentType(selected: File): string {
  const lowerName = selected.name.toLowerCase()
  if (selected.type === 'application/pdf' || lowerName.endsWith('.pdf')) return 'application/pdf'
  if (selected.type === 'text/markdown' || selected.type === 'text/x-markdown'
      || lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) {
    return 'text/markdown'
  }
  if (selected.type) return selected.type
  if (lowerName.endsWith('.png')) return 'image/png'
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg'
  if (lowerName.endsWith('.gif')) return 'image/gif'
  if (lowerName.endsWith('.webp')) return 'image/webp'
  return 'application/octet-stream'
}

watch(activeId, () => {
  const target = file.value
  uploadError.value = ''
  draggingReplace.value = false
  pendingScrollSync = null
  if (target && props.publishedFile?.fileId === target.id) {
    previewPage.value = props.publishedFile.page
    previewScroll.value = props.publishedFile.scrollRatio ?? 0
  } else {
    previewPage.value = 1
    previewScroll.value = 0
  }
})

watch(() => props.publishedFile, (published) => {
  if (published && file.value && published.fileId === file.value.id) {
    previewPage.value = published.page
    if (typeof published.scrollRatio === 'number' && pendingScrollSync?.fileId !== file.value.id) {
      previewScroll.value = published.scrollRatio
    }
  }
})

watch(() => props.enabled, (isEnabled) => {
  if (!isEnabled || scrollSyncInFlight || !pendingScrollSync) return
  const pending = pendingScrollSync
  pendingScrollSync = null
  if (file.value?.id === pending.fileId && file.value.kind === 'markdown' && isPublished.value) {
    void flushMarkdownScroll(pending.fileId, pending.ratio)
  }
})

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function fileIcon(kind: MeetingFile['kind']) {
  if (kind === 'pdf') return 'picture_as_pdf'
  if (kind === 'markdown') return 'description'
  return 'image'
}

function fileKindLabel(item: MeetingFile) {
  if (item.kind === 'pdf') return `${item.pageCount} 页`
  if (item.kind === 'markdown') return 'Markdown'
  return '图片'
}

function acceptForKind(kind: MeetingFile['kind']) {
  if (kind === 'pdf') return '.pdf,application/pdf'
  if (kind === 'markdown') return '.md,.markdown,text/markdown'
  return 'image/png,image/jpeg,image/gif,image/webp'
}

function explainUploadError(error: unknown): string {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      INVALID_FILE_TYPE: '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。',
      FILE_KIND_MISMATCH: '原地替换资料时必须上传相同类型的文件。',
      FILE_TOO_LARGE: '单个资料文件超过允许大小上限（PDF/图片 20 MB，Markdown 2 MB）。',
      FILE_LIMIT: '会议资料数量或总容量已达到上限。',
      MEETING_ARCHIVED: '会议已封存，请重新开放后再操作。',
      FORBIDDEN: '当前设备没有操作资料的权限。',
      INVALID_REQUEST: '文件名或请求参数不符合要求。',
      ACCESS_REQUIRED: '此设备已失去会议访问权限。',
    }
    return (error.code && messages[error.code]) || '操作失败，请稍后重试。'
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') return '上传超时，请检查网络连接后重试。'
  if (error instanceof DOMException && error.name === 'AbortError') return '上传已取消。'
  return '无法解析或上传此文件，请确认文件未损坏。'
}

function chooseFile() {
  if (!props.enabled || uploading.value) return
  uploadError.value = ''
  picker.value?.click()
}

function chooseReplaceFile() {
  if (!props.enabled || replacing.value || !file.value) return
  uploadError.value = ''
  replacePicker.value?.click()
}

async function handleFileChange(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const selected = input.files?.[0]
  input.value = ''
  if (!selected || !props.enabled) return
  uploadError.value = ''
  const contentType = detectContentType(selected)
  if (contentType === 'text/markdown' && selected.size > MAX_MARKDOWN_BYTES) {
    uploadError.value = 'Markdown 文档不能超过 2 MB。'
    return
  }
  if (selected.size > MAX_FILE_BYTES) {
    uploadError.value = '单个资料文件不能超过 20 MB。'
    return
  }
  uploading.value = true
  uploadController?.abort()
  const controller = new AbortController()
  uploadController = controller
  try {
    const bodyBytes = await selected.arrayBuffer()
    let pageCount = 1
    if (contentType === 'application/pdf') {
      pageCount = await inspectPdfPages(bodyBytes)
    }
    const query = new URLSearchParams({ name: normalizeFileName(selected.name), pageCount: String(pageCount) })
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)])
      : controller.signal
    const response = await fetch(`${meetingPath(props.meetingId)}/files?${query}`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers: { 'Content-Type': contentType },
      body: bodyBytes,
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      throw new ApiError(response.status, payload?.error?.code)
    }
    const result = await response.json() as { file: MeetingFile; snapshot: ControlSnapshot }
    if (uploadController !== controller) return
    if (contentType === 'application/pdf' && props.connected) {
      stashPdfHandoff(props.meetingId, result.file.id, result.file.version, bodyBytes)
    }
    props.onUploaded(result.snapshot)
    activeId.value = result.file.id
    previewPage.value = 1
    previewScroll.value = 0
  } catch (error) {
    if (uploadController === controller) uploadError.value = explainUploadError(error)
  } finally {
    if (uploadController === controller) {
      uploadController = null
      uploading.value = false
    }
  }
}

async function performReplace(selected: File) {
  const target = file.value
  if (!target || !props.enabled || replacing.value) return
  uploadError.value = ''
  const contentType = detectContentType(selected)
  const incomingKind = contentType === 'application/pdf' ? 'pdf'
    : contentType === 'text/markdown' ? 'markdown'
    : contentType.startsWith('image/') ? 'image' : ''
  if (incomingKind !== target.kind) {
    uploadError.value = '原地替换资料时必须上传相同类型的文件。'
    return
  }
  if (incomingKind === 'markdown' && selected.size > MAX_MARKDOWN_BYTES) {
    uploadError.value = 'Markdown 文档不能超过 2 MB。'
    return
  }
  if (selected.size > MAX_FILE_BYTES) {
    uploadError.value = '单个资料文件不能超过 20 MB。'
    return
  }
  replacing.value = true
  uploadController?.abort()
  const controller = new AbortController()
  uploadController = controller
  try {
    const bodyBytes = await selected.arrayBuffer()
    let pageCount = 1
    if (incomingKind === 'pdf') {
      pageCount = await inspectPdfPages(bodyBytes)
    }
    const query = new URLSearchParams({ pageCount: String(pageCount) })
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)])
      : controller.signal
    const response = await fetch(`${meetingPath(props.meetingId)}/files/${encodeURIComponent(target.id)}?${query}`, {
      method: 'PUT',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers: { 'Content-Type': contentType },
      body: bodyBytes,
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      throw new ApiError(response.status, payload?.error?.code)
    }
    const result = await response.json() as { file: MeetingFile; snapshot: ControlSnapshot }
    if (uploadController !== controller) return
    const currentVersion = props.files.find(item => item.id === result.file.id)?.version ?? 1
    const nextVersion = result.file.version ?? 1
    if (incomingKind === 'pdf' && props.connected && activeId.value === target.id && currentVersion < nextVersion) {
      stashPdfHandoff(props.meetingId, result.file.id, result.file.version, bodyBytes)
    }
    props.onUploaded(result.snapshot)
    if (activeId.value === target.id) {
      if (target.kind === 'pdf') previewPage.value = Math.min(previewPage.value, result.file.pageCount)
      if (target.kind === 'markdown') {
        pendingScrollSync = null
        previewScroll.value = 0
      }
    }
  } catch (error) {
    if (uploadController === controller) uploadError.value = explainUploadError(error)
  } finally {
    if (uploadController === controller) {
      uploadController = null
      replacing.value = false
    }
  }
}

async function handleReplaceChange(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const selected = input.files?.[0]
  input.value = ''
  if (selected) await performReplace(selected)
}

function handleReplaceDragLeave(event: DragEvent) {
  const current = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (!current || !related || !current.contains(related)) {
    draggingReplace.value = false
  }
}

function handleReplaceDrop(event: DragEvent) {
  draggingReplace.value = false
  if (!props.enabled || replacing.value || !file.value) return
  const dropped = event.dataTransfer?.files?.[0]
  if (dropped) void performReplace(dropped)
}

function goPage(nextPage: number) {
  const target = file.value
  if (!target || target.kind !== 'pdf') return
  const bounded = Math.max(1, Math.min(nextPage, target.pageCount))
  if (bounded === previewPage.value) return
  previewPage.value = bounded
  if (isPublished.value && props.enabled) {
    void props.submit({ type: 'projection.file-page', fileId: target.id, page: bounded })
  }
}

async function flushMarkdownScroll(fileId: string, ratio: number) {
  scrollSyncInFlight = true
  try {
    const accepted = await props.submit({ type: 'projection.file-scroll', fileId, scrollRatio: ratio })
    if (!accepted) {
      // 4xx/5xx 拒绝或失败时不回写旧值、不自动死循环重试；仅丢弃过期队列交由顶部状态提示处理。
      if (pendingScrollSync?.fileId === fileId) pendingScrollSync = null
      return
    }
  } finally {
    scrollSyncInFlight = false
  }
  if (pendingScrollSync && pendingScrollSync.fileId === fileId && pendingScrollSync.ratio !== ratio) {
    const next = pendingScrollSync
    pendingScrollSync = null
    if (file.value?.id === next.fileId && isPublished.value && props.enabled) {
      void flushMarkdownScroll(next.fileId, next.ratio)
    }
  }
}

function handleMarkdownScroll(ratio: number) {
  previewScroll.value = ratio
  const target = file.value
  if (!target || target.kind !== 'markdown' || !isPublished.value) return
  if (scrollSyncInFlight || !props.enabled) {
    // 仅在提交忙碌期间记录最新的本地滚动目标，不覆盖失败分支。
    pendingScrollSync = { fileId: target.id, ratio }
    return
  }
  pendingScrollSync = null
  void flushMarkdownScroll(target.id, ratio)
}

function publishCurrent() {
  const target = file.value
  if (!target || !props.enabled) return
  pendingScrollSync = null
  void props.submit({
    type: 'projection.publish-file',
    fileId: target.id,
    page: target.kind === 'pdf' ? previewPage.value : 1,
    ...(target.kind === 'markdown' ? { scrollRatio: previewScroll.value } : {}),
  })
}

async function deleteFile() {
  const target = file.value
  if (!target || !props.enabled || isPublished.value) return
  if (!window.confirm(`确定删除资料「${target.name}」？`)) return
  const accepted = await props.submit({ type: 'files.delete', fileId: target.id })
  if (accepted) activeId.value = ''
}

const samePublishedPage = computed(() => {
  if (!isPublished.value || !props.publishedFile || !file.value) return false
  if (file.value.kind === 'markdown') {
    return Math.abs((props.publishedFile.scrollRatio ?? 0) - previewScroll.value) <= 0.01
  }
  return props.publishedFile.page === (file.value.kind === 'pdf' ? previewPage.value : 1)
})
</script>

<template>
  <section v-if="!file" class="view-section" aria-labelledby="files-title">
    <div class="section-heading">
      <div class="title-with-action">
        <h1 id="files-title" class="view-title">文件</h1>
        <button class="button button--embedded" type="button" :disabled="!enabled || uploading" @click="chooseFile">
          {{ uploading ? '正在上传…' : '上传资料' }} <span class="material-icons" aria-hidden="true">add</span>
        </button>
        <input ref="picker" class="sr-only" type="file" aria-label="选择资料文件"
          accept=".pdf,application/pdf,.md,.markdown,text/markdown,image/png,image/jpeg,image/gif,image/webp" @change="handleFileChange">
      </div>
      <div v-if="files.length > 1 || search" class="search-bar search-bar--inline" role="search">
        <span class="material-icons" aria-hidden="true">search</span>
        <input v-model="search" type="search" aria-label="搜索文件" placeholder="搜索文件名" @keydown.esc="search = ''">
        <button v-if="search" class="button button--quiet icon-button" type="button" aria-label="清除搜索" @click="search = ''">
          <span class="material-icons" aria-hidden="true">close</span>
        </button>
      </div>
    </div>
    <p v-if="uploadError" class="notice notice--warning" role="alert">{{ uploadError }}</p>
    <ul v-if="filteredFiles.length" class="legacy-list" aria-label="会议资料列表">
      <li v-for="item in filteredFiles" :key="item.id">
        <button type="button" class="legacy-row summary-row file-list-row"
          :class="{ 'legacy-row--active': publishedFile?.fileId === item.id }" @click="activeId = item.id">
          <span class="file-list-name">
            <span class="material-icons" aria-hidden="true">{{ fileIcon(item.kind) }}</span>
            <span>{{ item.name }}</span>
          </span>
          <span class="queue-member-state">{{ fileKindLabel(item) }} · {{ formatSize(item.sizeBytes) }}</span>
          <span v-if="publishedFile?.fileId === item.id" class="queue-member-state">正在投影</span>
        </button>
      </li>
    </ul>
    <p v-else class="hint">{{ search ? '无搜索结果' : '无资料' }}</p>
  </section>

  <section v-else class="view-section file-detail" aria-labelledby="file-detail-title">
    <div class="section-heading file-heading">
      <div class="title-with-back">
        <button class="button icon-button back-icon" type="button" title="返回文件列表" @click="activeId = ''">
          <span class="material-icons" aria-hidden="true">keyboard_arrow_left</span>
          <span class="sr-only">文件列表</span>
        </button>
        <div>
          <h1 id="file-detail-title" class="view-title">{{ file.name }}</h1>
          <p v-if="isPublished" class="hint file-status-note">正在投影<template v-if="(file.version ?? 1) > 1"> · 版本 {{ file.version }}</template></p>
          <p v-else-if="publishedFile" class="hint file-status-note">正在预览，现场仍显示「{{ publishedFile.name }}」</p>
        </div>
      </div>
      <div class="actions file-actions">
        <template v-if="file.kind === 'pdf'">
          <button class="button button--quiet" type="button" :disabled="previewPage <= 1 || (isPublished && !enabled)"
            @click="goPage(previewPage - 1)">上一页</button>
          <span class="file-page-indicator">第 {{ previewPage }} / {{ file.pageCount }} 页</span>
          <button class="button button--quiet" type="button" :disabled="previewPage >= file.pageCount || (isPublished && !enabled)"
            @click="goPage(previewPage + 1)">下一页</button>
        </template>
        <template v-else-if="file.kind === 'markdown'">
          <button class="button button--quiet" type="button" :disabled="isPublished && !enabled" @click="stageRef?.stepMarkdown(-1)">上一屏</button>
          <button class="button button--quiet" type="button" :disabled="isPublished && !enabled" @click="stageRef?.stepMarkdown(1)">下一屏</button>
        </template>
        <button class="button button--quiet" type="button" :disabled="!enabled || replacing" @click="chooseReplaceFile">
          <span class="material-icons" aria-hidden="true">edit</span> {{ replacing ? '正在替换…' : '替换文件' }}
        </button>
        <input ref="replacePicker" class="sr-only" type="file" aria-label="选择替换文件"
          :accept="acceptForKind(file.kind)" @change="handleReplaceChange">
        <RecordDownload v-if="connected"
          :path="`${meetingPath(meetingId)}/files/${encodeURIComponent(file.id)}/content?download=1`"
          :fallback-name="file.name" label="下载原文件" />
        <button class="button button--quiet button--danger" type="button" :disabled="!enabled || isPublished" @click="deleteFile">删除资料</button>
        <button class="button icon-button" :class="{ 'icon-button--active': samePublishedPage }" type="button"
          :title="samePublishedPage ? '正在投影' : '发布到投影'" :disabled="!enabled || samePublishedPage" @click="publishCurrent">
          <span class="material-icons" aria-hidden="true">{{ samePublishedPage ? 'cast_connected' : 'cast' }}</span>
          <span class="sr-only">{{ samePublishedPage ? '正在投影' : '发布到投影' }}</span>
        </button>
      </div>
    </div>
    <p v-if="uploadError" class="notice notice--warning" role="alert">{{ uploadError }}</p>
    <div class="file-stage-dropzone" :class="{ 'file-stage-dropzone--active': draggingReplace }"
      @dragover.prevent="enabled && !replacing && (draggingReplace = true)"
      @dragleave="handleReplaceDragLeave"
      @drop.prevent="handleReplaceDrop">
      <FileStage v-if="connected" ref="stageRef" :meeting-id="meetingId" :file-id="file.id" :kind="file.kind"
        :name="file.name" :page="previewPage" :version="file.version" :scroll-ratio="previewScroll"
        @scroll-change="handleMarkdownScroll" />
      <p v-else class="hint">连接中断，恢复后可预览资料。</p>
      <div v-if="draggingReplace" class="file-replace-mask" aria-hidden="true">
        <span class="material-icons">edit</span>
        <span>拖放同类型文件以原地更新</span>
      </div>
    </div>
  </section>
</template>
