<script setup lang="ts">
import { ref } from 'vue'

const props = defineProps<{ path: string; label: string; fallbackName?: string }>()
const busy = ref(false)
const error = ref(false)
type SaveRecord = (path: string, name: string, contents: Uint8Array) => Promise<void>
const nativeSave = (window as Window & { consoleLiteSaveRecord?: SaveRecord }).consoleLiteSaveRecord

function parseFilename(disposition: string | null): string | undefined {
  if (!disposition) return undefined
  const utf8 = disposition.match(/(?:^|;\s*)filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1]
  if (utf8) {
    try {
      return decodeURIComponent(utf8.trim())
    } catch {
      // 回退到基础 filename 字段
    }
  }
  const basic = disposition.match(/(?:^|;\s*)filename=("[^"]+"|[^;]+)/i)?.[1]
  return basic?.trim().replace(/^"|"$/g, '')
}

const MIME_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'text/markdown': '.md',
}

function ensureDownloadExtension(path: string, name: string, contentType: string | null): string {
  const isMeetingFile = /\/files\/[^/]+\/content(?:\?|$)/.test(path)
  const validExt = isMeetingFile
    ? /\.(?:pdf|png|jpe?g|gif|webp|md|markdown)$/i
    : /\.(?:csv|html|json)$/i
  if (validExt.test(name)) return name
  const mime = (contentType || '').split(';')[0]?.trim().toLowerCase() ?? ''
  const ext = MIME_EXT[mime]
  return ext ? `${name}${ext}` : name
}

async function download(event: MouseEvent) {
  if (!nativeSave) return
  event.preventDefault()
  if (busy.value) return
  busy.value = true
  error.value = false
  try {
    const response = await fetch(props.path, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(30000) })
    const rawName = parseFilename(response.headers.get('Content-Disposition')) || props.fallbackName
    if (!response.ok || !rawName) throw new Error('Record unavailable')
    const name = ensureDownloadExtension(props.path, rawName, response.headers.get('Content-Type'))
    await nativeSave(props.path, name, new Uint8Array(await response.arrayBuffer()))
  } catch {
    error.value = true
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <span class="record-download">
    <a class="button" :href="path" :download="fallbackName ?? ''" :aria-busy="busy" @click="download">{{ label }}</a>
    <small v-if="error" class="hint" role="status">下载失败，请重试。</small>
  </span>
</template>
