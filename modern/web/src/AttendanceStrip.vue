<script setup lang="ts">
import type { Attendance } from './api'

defineProps<{ attendance?: Attendance }>()
</script>

<template>
  <div class="attendance-strip" aria-label="席位与多数">
    <div class="attendance-count" :title="attendance?.votingCount ? `含出席并投票 ${attendance.votingCount} 席` : undefined">
      <span class="material-icons" aria-hidden="true">person</span>
      <span class="sr-only">出席席位</span>
      <strong>{{ attendance?.presentCount ?? 0 }}</strong>
      <span class="attendance-divider">/</span>
      <span>{{ attendance?.seatCount ?? 0 }}</span>
    </div>
    <div class="threshold"><span>简单多数</span><strong>{{ attendance?.simpleMajority ?? 1 }}</strong></div>
    <div class="threshold"><span>三分之二多数</span><strong>{{ attendance?.twoThirds ?? 0 }}</strong></div>
    <div class="threshold"><span>20%数</span><strong>{{ attendance?.twentyPercent ?? 0 }}</strong></div>
  </div>
</template>
