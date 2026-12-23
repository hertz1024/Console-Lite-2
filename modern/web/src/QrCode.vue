<script setup lang="ts">
import { computed } from 'vue'
import { buildQrSvgPath, encodeQrMatrix, type QrEcLevel } from '../../common/qrcode.js'

const props = withDefaults(defineProps<{
  value: string
  ecLevel?: QrEcLevel
  quietZone?: number
  size?: number
  label?: string
}>(), {
  ecLevel: 'M',
  quietZone: 4,
  size: 120,
  label: undefined,
})

const svgData = computed(() => {
  try {
    const matrix = encodeQrMatrix(props.value, { ecLevel: props.ecLevel })
    return buildQrSvgPath(matrix, props.quietZone)
  } catch {
    return null
  }
})
</script>

<template>
  <svg
    v-if="svgData"
    xmlns="http://www.w3.org/2000/svg"
    :viewBox="`0 0 ${svgData.viewSize} ${svgData.viewSize}`"
    :width="size"
    :height="size"
    shape-rendering="crispEdges"
    class="qr-code"
    :role="label ? 'img' : undefined"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
  >
    <rect :width="svgData.viewSize" :height="svgData.viewSize" fill="#fff" />
    <path :d="svgData.path" fill="#111" />
  </svg>
  <span v-else class="hint">链接过长，无法生成二维码</span>
</template>
