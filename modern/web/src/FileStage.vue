<script setup lang="ts">
import type { RenderTask } from 'pdfjs-dist'
import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from 'vue'
import { meetingPath, type MeetingFileKind } from './api'
import { consumePdfHandoff, loadPdfFromBytes, loadPdfFromUrl, renderPdfPage, type LoadedPdf } from './pdf'

const props = defineProps<{
  meetingId: string
  fileId: string
  kind: MeetingFileKind
  name: string
  page: number
  version?: number
  scrollRatio?: number
  projection?: boolean
}>()

const emit = defineEmits<{
  'scroll-change': [ratio: number]
}>()

const container = ref<HTMLElement | null>(null)
const mdScroller = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const loadedPdf = shallowRef<LoadedPdf | null>(null)
const markdownHtml = ref('')
const loading = ref(false)
const error = ref('')
let currentTask: RenderTask | null = null
let loadSequence = 0
let renderSequence = 0
let resizeTimer: number | undefined
let scrollTimer: number | undefined
let externalScrollTimer: number | undefined
let fetchController: AbortController | null = null
let applyingExternalScroll = false
let lastLocalScrollAt = 0
let renderPromise: Promise<void> | null = null

const contentUrl = computed(() => {
  const base = `${meetingPath(props.meetingId)}/files/${encodeURIComponent(props.fileId)}/content`
  return props.version && props.version > 1 ? `${base}?v=${props.version}` : base
})

function clearResizeTimer() {
  if (resizeTimer !== undefined) {
    window.clearTimeout(resizeTimer)
    resizeTimer = undefined
  }
}

function clearScrollTimer() {
  if (scrollTimer !== undefined) {
    window.clearTimeout(scrollTimer)
    scrollTimer = undefined
  }
}

function clearExternalScrollTimer() {
  if (externalScrollTimer !== undefined) {
    window.clearTimeout(externalScrollTimer)
    externalScrollTimer = undefined
  }
  applyingExternalScroll = false
}

function lockExternalScroll() {
  clearExternalScrollTimer()
  applyingExternalScroll = true
  externalScrollTimer = window.setTimeout(() => {
    externalScrollTimer = undefined
    applyingExternalScroll = false
  }, 120)
}

function cancelRender() {
  if (currentTask) {
    currentTask.cancel()
    currentTask = null
  }
}

function disposeDoc() {
  renderSequence += 1
  lastLocalScrollAt = 0
  clearResizeTimer()
  clearScrollTimer()
  clearExternalScrollTimer()
  cancelRender()
  fetchController?.abort()
  fetchController = null
  if (loadedPdf.value) {
    void loadedPdf.value.destroy().catch(() => {})
    loadedPdf.value = null
  }
}

function applyScrollRatio(ratio: number | undefined, force = false) {
  const scroller = mdScroller.value
  if (!scroller || typeof ratio !== 'number' || !Number.isFinite(ratio)) return
  // 控屏端正在本地滚动或刚提交本地滚动期间，忽略旧快照回写，避免拉回抖动。
  if (!props.projection && !force && (scrollTimer !== undefined || Date.now() - lastLocalScrollAt < 600)) return
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  const targetTop = Math.round(maxScroll * Math.max(0, Math.min(1, ratio)))
  if (Math.abs(scroller.scrollTop - targetTop) <= 2) return
  lockExternalScroll()
  scroller.scrollTop = targetTop
}

function handleMarkdownScroll() {
  if (props.projection || applyingExternalScroll) return
  const scroller = mdScroller.value
  if (!scroller) return
  lastLocalScrollAt = Date.now()
  const maxScroll = scroller.scrollHeight - scroller.clientHeight
  const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, scroller.scrollTop / maxScroll)) : 0
  clearScrollTimer()
  scrollTimer = window.setTimeout(() => {
    scrollTimer = undefined
    lastLocalScrollAt = Date.now()
    emit('scroll-change', Number(ratio.toFixed(4)))
  }, 180)
}

function stepMarkdown(direction: -1 | 1) {
  const scroller = mdScroller.value
  if (!scroller) return
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  if (maxScroll <= 0) return
  const delta = Math.max(120, Math.round(scroller.clientHeight * 0.8)) * direction
  const nextTop = Math.max(0, Math.min(maxScroll, scroller.scrollTop + delta))
  clearScrollTimer()
  lastLocalScrollAt = Date.now()
  lockExternalScroll()
  scroller.scrollTop = nextTop
  emit('scroll-change', Number((nextTop / maxScroll).toFixed(4)))
}

defineExpose({ stepMarkdown })

async function draw() {
  if (props.kind !== 'pdf' || !loadedPdf.value || !canvas.value || !container.value) return
  const sequence = ++renderSequence
  cancelRender()
  // 等待前一次同一 canvas 上的渲染任务彻底退出后再开启新任务，避免 PDF.js 抛出并发 canvas 冲突。
  if (renderPromise) {
    await renderPromise.catch(() => {})
    if (sequence !== renderSequence || props.kind !== 'pdf' || !loadedPdf.value || !canvas.value || !container.value) return
  }
  const rect = container.value.getBoundingClientRect()
  recordObservedSize(rect)
  const width = rect.width || (props.projection ? window.innerWidth : 720)
  const height = rect.height || (props.projection ? window.innerHeight * 0.8 : 480)
  const run = (async () => {
    try {
      const safePage = Math.max(1, Math.min(props.page, loadedPdf.value!.doc.numPages))
      const rendered = await renderPdfPage(
        loadedPdf.value!.doc,
        safePage,
        canvas.value!,
        width,
        height,
        (task) => {
          if (sequence === renderSequence) currentTask = task
          else task?.cancel()
        },
        () => sequence !== renderSequence,
      )
      if (rendered && sequence === renderSequence) error.value = ''
    } catch {
      if (sequence === renderSequence) error.value = '无法渲染此 PDF 页面。'
    }
  })()
  renderPromise = run
  try {
    await run
  } finally {
    if (renderPromise === run) renderPromise = null
  }
}

watch([contentUrl, () => props.kind], async ([url, kind]) => {
  const sequence = ++loadSequence
  disposeDoc()
  error.value = ''
  markdownHtml.value = ''
  if (kind === 'image') {
    loading.value = false
    return
  }
  if (kind === 'markdown') {
    loading.value = true
    const controller = new AbortController()
    fetchController = controller
    try {
      const [response, { renderSafeMarkdown }] = await Promise.all([
        fetch(url, { credentials: 'same-origin', cache: 'no-cache', signal: controller.signal }),
        import('../../common/markdown.js'),
      ])
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const text = await response.text()
      if (sequence !== loadSequence) return
      markdownHtml.value = renderSafeMarkdown(text)
      loading.value = false
      await nextTick()
      if (sequence === loadSequence) applyScrollRatio(props.scrollRatio, true)
    } catch {
      if (sequence === loadSequence) {
        loading.value = false
        error.value = '无法读取此 Markdown 文档。'
      }
    }
    return
  }
  loading.value = true
  const controller = new AbortController()
  fetchController = controller
  try {
    const handoff = consumePdfHandoff(props.meetingId, props.fileId, props.version)
    const loaded = handoff
      ? await loadPdfFromBytes(handoff, controller.signal)
      : await loadPdfFromUrl(url, controller.signal)
    if (sequence !== loadSequence) {
      await loaded.destroy().catch(() => {})
      return
    }
    loadedPdf.value = loaded
    loading.value = false
    await nextTick()
    if (sequence !== loadSequence) return
    await draw()
  } catch {
    if (sequence === loadSequence) {
      loading.value = false
      error.value = '无法读取此资料文件。'
    }
  }
}, { immediate: true })

watch(() => props.scrollRatio, (ratio) => {
  if (props.kind === 'markdown' && !loading.value) {
    applyScrollRatio(ratio)
  }
})

watch([() => props.page, canvas], () => {
  if (props.kind === 'pdf' && loadedPdf.value) void draw()
}, { flush: 'post' })

let observer: ResizeObserver | undefined
let observedElement: HTMLElement | null = null
let lastObservedWidth = 0
let lastObservedHeight = 0

function recordObservedSize(rect: DOMRectReadOnly | DOMRect) {
  lastObservedWidth = Math.round(rect.width)
  lastObservedHeight = Math.round(rect.height)
}

watch(container, (element, previous) => {
  if (previous) observer?.unobserve(previous)
  clearResizeTimer()
  observedElement = element
  lastObservedWidth = 0
  lastObservedHeight = 0
  if (element && typeof ResizeObserver !== 'undefined') {
    observer ??= new ResizeObserver(() => {
      if (!observedElement) return
      const rect = observedElement.getBoundingClientRect()
      const width = Math.round(rect.width)
      const height = Math.round(rect.height)
      if (width === lastObservedWidth && height === lastObservedHeight) return
      lastObservedWidth = width
      lastObservedHeight = height
      clearResizeTimer()
      resizeTimer = window.setTimeout(() => {
        resizeTimer = undefined
        if (props.kind === 'pdf' && loadedPdf.value) void draw()
        if (props.kind === 'markdown' && props.projection) applyScrollRatio(props.scrollRatio)
      }, 120)
    })
    observer.observe(element)
  }
})

onUnmounted(() => {
  loadSequence += 1
  observer?.disconnect()
  disposeDoc()
})
</script>

<template>
  <div ref="container" class="file-stage" :class="{ 'file-stage--projection': projection, 'file-stage--markdown': kind === 'markdown' }">
    <p v-if="error" class="hint file-stage-message" role="alert">{{ error }}</p>
    <template v-else-if="kind === 'image'">
      <img class="projected-file-media" :src="contentUrl" :alt="name" @error="error = '无法加载此图片。'">
    </template>
    <template v-else-if="kind === 'markdown'">
      <p v-if="loading" class="hint file-stage-message" role="status">正在载入文档…</p>
      <div v-else ref="mdScroller" class="file-markdown-view" :class="{ 'file-markdown-view--projection': projection }"
        @scroll="handleMarkdownScroll">
        <!-- nosemgrep: console-lite-vue-v-html-review (markdownHtml 经 renderSafeMarkdown 严格净化) -->
        <article class="markdown-body" v-html="markdownHtml"></article>
      </div>
    </template>
    <template v-else>
      <p v-if="loading" class="hint file-stage-message" role="status">正在载入资料…</p>
      <canvas v-show="!loading" ref="canvas" class="projected-file-media" :aria-label="`${name} 第 ${page} 页`"></canvas>
    </template>
  </div>
</template>
