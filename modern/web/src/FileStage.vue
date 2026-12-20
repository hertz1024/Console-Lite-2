<script setup lang="ts">
import type { RenderTask } from 'pdfjs-dist'
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { meetingPath, type MeetingFileKind } from './api'
import { loadPdfFromUrl, renderPdfPage, type LoadedPdf } from './pdf'

const props = defineProps<{
  meetingId: string
  fileId: string
  kind: MeetingFileKind
  name: string
  page: number
  projection?: boolean
}>()

const container = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const loadedPdf = shallowRef<LoadedPdf | null>(null)
const loading = ref(false)
const error = ref('')
let currentTask: RenderTask | null = null
let loadSequence = 0
let renderSequence = 0
let resizeTimer: number | undefined

const contentUrl = computed(() => `${meetingPath(props.meetingId)}/files/${encodeURIComponent(props.fileId)}/content`)

function clearResizeTimer() {
  if (resizeTimer !== undefined) {
    window.clearTimeout(resizeTimer)
    resizeTimer = undefined
  }
}

function cancelRender() {
  if (currentTask) {
    currentTask.cancel()
    currentTask = null
  }
}

function disposeDoc() {
  clearResizeTimer()
  cancelRender()
  if (loadedPdf.value) {
    void loadedPdf.value.destroy().catch(() => {})
    loadedPdf.value = null
  }
}

async function draw() {
  if (props.kind !== 'pdf' || !loadedPdf.value || !canvas.value || !container.value) return
  const sequence = ++renderSequence
  cancelRender()
  const rect = container.value.getBoundingClientRect()
  const width = rect.width || (props.projection ? window.innerWidth : 720)
  const height = rect.height || (props.projection ? window.innerHeight * 0.8 : 480)
  try {
    const safePage = Math.max(1, Math.min(props.page, loadedPdf.value.doc.numPages))
    const rendered = await renderPdfPage(loadedPdf.value.doc, safePage, canvas.value, width, height, (task) => {
      if (sequence === renderSequence) currentTask = task
    })
    if (rendered && sequence === renderSequence) error.value = ''
  } catch {
    if (sequence === renderSequence) error.value = '无法渲染此 PDF 页面。'
  }
}

watch([contentUrl, () => props.kind], async ([url, kind]) => {
  const sequence = ++loadSequence
  disposeDoc()
  error.value = ''
  if (kind !== 'pdf') {
    loading.value = false
    return
  }
  loading.value = true
  try {
    const loaded = await loadPdfFromUrl(url)
    if (sequence !== loadSequence) {
      await loaded.destroy().catch(() => {})
      return
    }
    loadedPdf.value = loaded
    loading.value = false
    await draw()
  } catch {
    if (sequence === loadSequence) {
      loading.value = false
      error.value = '无法读取此资料文件。'
    }
  }
}, { immediate: true })

watch([() => props.page, canvas], () => {
  if (props.kind === 'pdf' && loadedPdf.value) void draw()
}, { flush: 'post' })

let observer: ResizeObserver | undefined
watch(container, (element, previous) => {
  if (previous) observer?.unobserve(previous)
  clearResizeTimer()
  if (element && typeof ResizeObserver !== 'undefined') {
    observer ??= new ResizeObserver(() => {
      clearResizeTimer()
      resizeTimer = window.setTimeout(() => {
        resizeTimer = undefined
        if (props.kind === 'pdf' && loadedPdf.value) void draw()
      }, 120)
    })
    observer.observe(element)
  }
})

onUnmounted(() => {
  clearResizeTimer()
  observer?.disconnect()
  disposeDoc()
})
</script>

<template>
  <div ref="container" class="file-stage" :class="{ 'file-stage--projection': projection }">
    <p v-if="error" class="hint file-stage-message" role="alert">{{ error }}</p>
    <template v-else-if="kind === 'image'">
      <img class="projected-file-media" :src="contentUrl" :alt="name" @error="error = '无法加载此图片。'">
    </template>
    <template v-else>
      <p v-if="loading" class="hint file-stage-message" role="status">正在载入资料…</p>
      <canvas v-show="!loading" ref="canvas" class="projected-file-media" :aria-label="`${name} 第 ${page} 页`"></canvas>
    </template>
  </div>
</template>
