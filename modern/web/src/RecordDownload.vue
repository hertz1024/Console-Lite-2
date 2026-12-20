<script setup lang="ts">
import { ref } from 'vue'

const props = defineProps<{ path: string; label: string }>()
const busy = ref(false)
const error = ref(false)
type SaveRecord = (path: string, name: string, contents: Uint8Array) => Promise<void>
const nativeSave = (window as Window & { consoleLiteSaveRecord?: SaveRecord }).consoleLiteSaveRecord

async function download(event: MouseEvent) {
  if (!nativeSave) return
  event.preventDefault()
  if (busy.value) return
  busy.value = true
  error.value = false
  try {
    const response = await fetch(props.path, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000) })
    const filename = response.headers.get('Content-Disposition')?.match(/(?:^|;\s*)filename=("[^"]+"|[^;]+)/i)?.[1]
    const name = filename?.trim().replace(/^"|"$/g, '')
    if (!response.ok || !name) throw new Error('Record unavailable')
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
    <a class="button" :href="path" download :aria-busy="busy" @click="download">{{ label }}</a>
    <small v-if="error" class="hint" role="status">下载失败，请重试。</small>
  </span>
</template>
