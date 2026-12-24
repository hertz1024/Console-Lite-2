<script setup lang="ts">
import { computed } from 'vue'
import { countdownRemaining } from '../../common/format.js'
import type { Timer } from './api'
import { formatClock } from './speech'

const props = defineProps<{
  timer: Timer
  now: number
  projection?: boolean
}>()

const remaining = computed(() => countdownRemaining(props.timer.remainingMs, props.timer.deadlineMs, props.now))
const state = computed(() => {
  if (remaining.value === 0) return '时间到'
  if (props.timer.deadlineMs !== null) return '计时中'
  if (props.timer.remainingMs === props.timer.durationMs) return '就绪'
  return '已暂停'
})
const face = computed(() => formatClock(remaining.value))
const faceParts = computed(() => face.value.split(':'))
const duration = computed(() => formatClock(props.timer.durationMs))
const progress = computed(() => props.timer.durationMs > 0 ? Math.min(1, remaining.value / props.timer.durationMs) : 0)
</script>

<template>
  <div class="timer-face" :class="{ 'timer-face--projection': projection }">
    <div class="timer-label">{{ timer.label === 'Timer' ? '计时器' : timer.label }}</div>
    <div class="timer-reading">
      <span v-if="projection" class="timer-digits" role="timer"><template v-for="(part, idx) in faceParts" :key="idx"><span v-if="idx > 0" class="timer-colon">:</span>{{ part }}</template></span>
      <span v-else class="timer-digits" role="timer">{{ face }}</span>
      <span v-if="!projection" class="timer-duration"> / {{ duration }}</span>
    </div>
    <div class="timer-state" :class="{ 'sr-only': projection || remaining > 0, 'timer-state--expired': remaining === 0 }">{{ state }}</div>
    <div v-if="projection" class="timer-progress" :class="{ 'timer-progress--running': timer.deadlineMs !== null && remaining > 0 }" aria-hidden="true">
      <div :style="{ transform: `scaleX(${progress})` }"></div>
    </div>
  </div>
</template>
