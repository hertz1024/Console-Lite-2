<script setup lang="ts">
import type { VoteRoundSummary } from './api'

defineProps<{ result: VoteRoundSummary }>()
const choices = [
  { key: 'yes', label: '赞成' },
  { key: 'no', label: '反对' },
  { key: 'abstain', label: '弃权' },
  { key: 'pending', label: '未投' },
] as const
</script>

<template>
  <div class="vote-tally" aria-label="票数">
    <span v-for="choice in choices" :key="choice.key" class="vote-count" :data-choice="choice.key">
      {{ choice.label }} <strong>{{ result.tally[choice.key] }}</strong>
    </span>
    <span v-if="result.target !== null" class="vote-count" data-choice="target">门槛 <strong>{{ result.target }}</strong></span>
  </div>
</template>
