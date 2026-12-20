<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { ApiError, meetingPath, type Command, type ControlSnapshot, type MeetingFile, type PublishedFile } from './api'
import FileStage from './FileStage.vue'
import { inspectPdfPages } from './pdf'

const MAX_FILE_BYTES = 20 * 1024 * 1024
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
const picker = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const uploadError = ref('')
const previewPage = ref(1)
let uploadController: AbortController | null = null

onUnmounted(() => {
  uploadController?.abort()
  uploadController = null
})

function normalizeFileName(rawName: string): string {
  const cleaned = Array.from(rawName.replace(/[\u0000-\u001F\u007F]/g, ''))
    .filter((ch) => ch.length > 1 || !/[\uD800-\uDFFF]/.test(ch))
    .slice(0, MAX_NAME_CODEPOINTS)
    .join('')
    .trim()
  return cleaned || '未命名文件'
}

watch(activeId, () => {
  const target = file.value
  if (target && props.publishedFile?.fileId === target.id) previewPage.value = props.publishedFile.page
  else previewPage.value = 1
})

watch(() => props.publishedFile, (published) => {
  if (published && file.value && published.fileId === file.value.id) previewPage.value = published.page
})

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function chooseFile() {
  if (!props.enabled || uploading.value) return
  uploadError.value = ''
  picker.value?.click()
}

async function handleFileChange(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const selected = input.files?.[0]
  input.value = ''
  if (!selected || !props.enabled) return
  uploadError.value = ''
  if (selected.size > MAX_FILE_BYTES) {
    uploadError.value = '单个资料文件不能超过 20 MB。'
    return
  }
  uploading.value = true
  uploadController?.abort()
  const controller = new AbortController()
  uploadController = controller
  try {
    const lowerName = selected.name.toLowerCase()
    const isPdf = selected.type === 'application/pdf' || lowerName.endsWith('.pdf')
    const contentType = isPdf ? 'application/pdf' : selected.type
    let pageCount = 1
    if (isPdf) {
      pageCount = await inspectPdfPages(selected)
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
      headers: { 'Content-Type': contentType || 'application/octet-stream' },
      body: await selected.arrayBuffer(),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      throw new ApiError(response.status, payload?.error?.code)
    }
    const result = await response.json() as { file: MeetingFile; snapshot: ControlSnapshot }
    props.onUploaded(result.snapshot)
    activeId.value = result.file.id
    previewPage.value = 1
  } catch (error) {
    if (error instanceof ApiError) {
      const messages: Record<string, string> = {
        INVALID_FILE_TYPE: '仅支持有效的 PDF 或 PNG／JPEG／GIF／WebP 图片。',
        FILE_TOO_LARGE: '单个资料文件不能超过 20 MB。',
        FILE_LIMIT: '会议资料数量或总容量已达到上限。',
        MEETING_ARCHIVED: '会议已封存，请重新开放后再上传。',
        FORBIDDEN: '当前设备没有上传资料的权限。',
        INVALID_REQUEST: '文件名或请求参数不符合要求。',
        ACCESS_REQUIRED: '此设备已失去会议访问权限。',
      }
      uploadError.value = (error.code && messages[error.code]) || '上传失败，请稍后重试。'
    } else if (error instanceof DOMException && error.name === 'TimeoutError') {
      uploadError.value = '上传超时，请检查网络连接后重试。'
    } else if (error instanceof DOMException && error.name === 'AbortError') {
      uploadError.value = '上传已取消。'
    } else {
      uploadError.value = '无法解析或上传此文件，请确认文件未损坏。'
    }
  } finally {
    if (uploadController === controller) uploadController = null
    uploading.value = false
  }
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

function publishCurrent() {
  const target = file.value
  if (!target || !props.enabled) return
  void props.submit({
    type: 'projection.publish-file',
    fileId: target.id,
    page: target.kind === 'pdf' ? previewPage.value : 1,
  })
}

async function deleteFile() {
  const target = file.value
  if (!target || !props.enabled || isPublished.value) return
  if (!window.confirm(`确定删除资料「${target.name}」？`)) return
  const accepted = await props.submit({ type: 'files.delete', fileId: target.id })
  if (accepted) activeId.value = ''
}

const samePublishedPage = computed(() => Boolean(
  isPublished.value && props.publishedFile?.page === (file.value?.kind === 'pdf' ? previewPage.value : 1),
))
</script>

<template>
  <section v-if="!file" class="view-section" aria-labelledby="files-title">
    <div class="section-heading">
      <h2 id="files-title">文件</h2>
      <button class="button" type="button" :disabled="!enabled || uploading" @click="chooseFile">
        <span class="material-icons" aria-hidden="true">add</span> {{ uploading ? '正在上传…' : '上传资料' }}
      </button>
      <input ref="picker" class="sr-only" type="file" aria-label="选择资料文件"
        accept=".pdf,application/pdf,image/png,image/jpeg,image/gif,image/webp" @change="handleFileChange">
    </div>
    <p v-if="uploadError" class="notice notice--warning" role="alert">{{ uploadError }}</p>
    <ul v-if="files.length" class="legacy-list" aria-label="会议资料列表">
      <li v-for="item in files" :key="item.id">
        <button type="button" class="legacy-row summary-row file-list-row"
          :class="{ 'legacy-row--active': publishedFile?.fileId === item.id }" @click="activeId = item.id">
          <span class="file-list-name">
            <span class="material-icons" aria-hidden="true">{{ item.kind === 'pdf' ? 'picture_as_pdf' : 'image' }}</span>
            <span>{{ item.name }}</span>
          </span>
          <span class="queue-member-state">{{ item.kind === 'pdf' ? `${item.pageCount} 页` : '图片' }} · {{ formatSize(item.sizeBytes) }}</span>
          <span v-if="publishedFile?.fileId === item.id" class="queue-member-state">正在投影</span>
        </button>
      </li>
    </ul>
    <p v-else class="hint">无资料</p>
  </section>

  <section v-else class="view-section file-detail" aria-labelledby="file-detail-title">
    <button class="button button--quiet vote-back" type="button" @click="activeId = ''">
      <span class="material-icons" aria-hidden="true">keyboard_arrow_left</span> 文件列表
    </button>
    <div class="section-heading file-heading">
      <div>
        <h2 id="file-detail-title">{{ file.name }}</h2>
        <p v-if="isPublished" class="hint file-status-note">正在投影</p>
        <p v-else-if="publishedFile" class="hint file-status-note">正在预览，现场仍显示「{{ publishedFile.name }}」</p>
      </div>
    </div>
    <div class="file-toolbar">
      <div v-if="file.kind === 'pdf'" class="actions file-pager" aria-label="翻页">
        <button class="button" type="button" :disabled="previewPage <= 1 || (isPublished && !enabled)"
          @click="goPage(previewPage - 1)">上一页</button>
        <span class="file-page-indicator">第 {{ previewPage }} / {{ file.pageCount }} 页</span>
        <button class="button" type="button" :disabled="previewPage >= file.pageCount || (isPublished && !enabled)"
          @click="goPage(previewPage + 1)">下一页</button>
      </div>
      <div class="actions file-actions">
        <button class="button button--quiet button--danger" type="button" :disabled="!enabled || isPublished" @click="deleteFile">删除资料</button>
        <button class="button button--primary file-publish" type="button" :disabled="!enabled || samePublishedPage" @click="publishCurrent">
          <span class="material-icons" aria-hidden="true">cast</span> {{ samePublishedPage ? '正在投影' : '发布到投影' }}
        </button>
      </div>
    </div>
    <FileStage v-if="connected" :meeting-id="meetingId" :file-id="file.id" :kind="file.kind" :name="file.name" :page="previewPage" />
    <p v-else class="hint">连接中断，恢复后可预览资料。</p>
  </section>
</template>
