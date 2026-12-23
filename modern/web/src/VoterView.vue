<script setup lang="ts">
import type { Ballot, VoterSnapshot } from './api'

defineProps<{ state: VoterSnapshot; connected: boolean; enabled: boolean; pending: boolean; problem: string }>()
const emit = defineEmits<{ vote: [choice: Ballot]; retry: []; cancel: []; leave: [] }>()
const choices = [
  { value: 'yes', label: '赞成' },
  { value: 'no', label: '反对' },
  { value: 'abstain', label: '弃权' },
] as const
</script>

<template>
  <div class="application">
    <main class="workspace voter-workspace">
      <div class="workspace-heading">
        <h1>{{ state.title }}</h1>
        <div class="topbar-tools">
          <span class="status" :data-online="connected" role="status">{{ connected ? '已同步' : '连接中断' }}</span>
          <button class="button button--quiet" @click="emit('leave')">委员会入口</button>
        </div>
      </div>
      <section class="view-section" aria-labelledby="voter-seat">
        <h2 id="voter-seat">{{ state.seat }}</h2>
        <p v-if="problem" class="notice notice--warning" role="status">{{ problem }}</p>
        <div v-if="pending" class="actions">
          <button class="button" :disabled="!connected" @click="emit('retry')">重试提交</button>
          <button class="button button--quiet" @click="emit('cancel')">取消重试</button>
        </div>
        <div v-if="state.activeBallot" class="voter-question">
          <h3>{{ state.activeBallot.title }}</h3>
          <p class="hint">第 {{ state.activeBallot.round }} 轮 · 电子记名表决</p>
          <div class="voter-choices" role="group" aria-label="席位选票">
            <button v-for="choice in choices" :key="choice.value" class="button voter-button"
              :data-ballot="choice.value" :aria-pressed="state.activeBallot.ballot === choice.value"
              :disabled="!enabled || (choice.value === 'abstain' && state.activeBallot.canAbstain === false)"
              @click="emit('vote', choice.value)">
              {{ choice.label }}
            </button>
          </div>
          <p v-if="state.activeBallot.canAbstain === false" class="hint">本席位为「出席并投票」，不得弃权。</p>
          <p class="hint" role="status">{{ state.activeBallot.ballot ? '选票已确认，可在本轮结束前改投。' : '请选择一项。' }}</p>
        </div>
        <p v-else class="hint">{{ state.archivedAt ? '会议已封存。' : '等待主席开启电子表决。' }}</p>
      </section>
    </main>
  </div>
</template>
