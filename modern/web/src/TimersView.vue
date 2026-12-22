<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Command, ControlSnapshot, StandaloneTimer, Timer } from './api'
import TimerFace from './TimerFace.vue'

const props = defineProps<{
  timers: StandaloneTimer[]
  published?: Timer | null
  now: number
  enabled: boolean
  connected: boolean
  submit: (command: Command, commandId?: string) => Promise<ControlSnapshot | null>
}>()

const search = ref('')
const creating = ref(false)
const createLabel = ref('')
const createMinutes = ref(1)
const createSeconds = ref(30)
const createError = ref('')

const editingId = ref('')
const editLabel = ref('')
const editMinutes = ref(1)
const editSeconds = ref(0)
const editError = ref('')

const LEGACY_TIMER_ID = '00000000-0000-4000-8000-000000000002'
const expiredNotices = ref<Array<{ id: string; label: string }>>([])
const previouslyRunning = new Set<string>()
let nextDeadlineMs = Infinity

function isRunning(timer: StandaloneTimer) {
  return typeof timer.deadlineMs === 'number' && timer.deadlineMs > props.now
}

function isFinished(timer: StandaloneTimer) {
  return timer.deadlineMs === null ? timer.remainingMs === 0 : !isRunning(timer)
}

function canResume(timer: StandaloneTimer) {
  return timer.deadlineMs === null && timer.remainingMs < timer.durationMs && !isFinished(timer)
}

function isPublishedTimer(timer: StandaloneTimer) {
  if (!props.published) return false
  if (props.published.id) return props.published.id === timer.id
  return timer.id === LEGACY_TIMER_ID
    && props.published.label === timer.label
    && props.published.durationMs === timer.durationMs
}

function needsRepublish(timer: StandaloneTimer) {
  if (!isPublishedTimer(timer) || !props.published) return false
  return props.published.label !== timer.label
    || props.published.durationMs !== timer.durationMs
    || props.published.deadlineMs !== timer.deadlineMs
    || (props.published.deadlineMs === null && props.published.remainingMs !== timer.remainingMs)
}

const filteredTimers = computed(() => {
  const query = search.value.trim().toLowerCase()
  if (!query) return props.timers
  return props.timers.filter(item => {
    const display = (item.label === 'Timer' ? '计时器' : item.label).toLowerCase()
    return display.includes(query) || item.label.toLowerCase().includes(query)
  })
})

function appendExpiredNotice(
  notices: Array<{ id: string; label: string }>,
  timer: StandaloneTimer,
): Array<{ id: string; label: string }> | null {
  if (notices.some((entry) => entry.id === timer.id)) return null
  const display = timer.label === 'Timer' ? '计时器' : timer.label
  return [...notices, { id: timer.id, label: display }]
}

watch(() => props.timers, (timers) => {
  const liveIds = new Set(timers.map((item) => item.id))
  for (const id of previouslyRunning) {
    if (!liveIds.has(id)) previouslyRunning.delete(id)
  }

  let notices = expiredNotices.value.filter((entry) => {
    const timer = timers.find((item) => item.id === entry.id)
    return Boolean(timer && isFinished(timer))
  })
  let noticesChanged = notices.length !== expiredNotices.value.length
  let earliest = Infinity

  for (const timer of timers) {
    if (isRunning(timer)) {
      previouslyRunning.add(timer.id)
      if (timer.deadlineMs! < earliest) earliest = timer.deadlineMs!
      if (editingId.value === timer.id) cancelEdit()
    } else if (previouslyRunning.has(timer.id)) {
      previouslyRunning.delete(timer.id)
      if (isFinished(timer)) {
        const updated = appendExpiredNotice(notices, timer)
        if (updated) {
          notices = updated
          noticesChanged = true
        }
      }
    }
  }

  nextDeadlineMs = earliest
  if (editingId.value && !liveIds.has(editingId.value)) {
    cancelEdit()
  }
  if (noticesChanged) expiredNotices.value = notices
}, { immediate: true })

watch(() => props.now, (now) => {
  if (previouslyRunning.size === 0 || now < nextDeadlineMs) return
  let notices = expiredNotices.value
  let noticesChanged = false
  let earliest = Infinity

  for (const timer of props.timers) {
    if (typeof timer.deadlineMs === 'number' && timer.deadlineMs > now) {
      if (timer.deadlineMs < earliest) earliest = timer.deadlineMs
    } else if (previouslyRunning.has(timer.id)) {
      previouslyRunning.delete(timer.id)
      if (isFinished(timer)) {
        const updated = appendExpiredNotice(notices, timer)
        if (updated) {
          notices = updated
          noticesChanged = true
        }
      }
    }
  }

  nextDeadlineMs = earliest
  if (noticesChanged) expiredNotices.value = notices
})

function toDurationMs(min: number, sec: number) {
  if (!Number.isInteger(min) || !Number.isInteger(sec) || min < 0 || sec < 0 || sec > 59) return NaN
  return (min * 60 + sec) * 1000
}

async function createTimer() {
  const label = createLabel.value.trim()
  const durationMs = toDurationMs(Number(createMinutes.value), Number(createSeconds.value))
  if (!label || !Number.isInteger(durationMs) || durationMs < 1_000 || durationMs > 86_400_000) {
    createError.value = '请填写显示名，时长须为 1 秒至 24 小时。'
    return
  }
  createError.value = ''
  const accepted = await props.submit({ type: 'timers.create', label, durationMs }, crypto.randomUUID())
  if (!accepted) return
  createLabel.value = ''
  createMinutes.value = 1
  createSeconds.value = 30
  creating.value = false
}

function startEdit(timer: StandaloneTimer) {
  if (isRunning(timer)) return
  editingId.value = timer.id
  editLabel.value = timer.label === 'Timer' ? '计时器' : timer.label
  const totalSec = Math.round(timer.durationMs / 1000)
  editMinutes.value = Math.floor(totalSec / 60)
  editSeconds.value = totalSec % 60
  editError.value = ''
}

function cancelEdit() {
  editingId.value = ''
  editError.value = ''
}

async function saveEdit(timer: StandaloneTimer) {
  const label = editLabel.value.trim()
  const durationMs = toDurationMs(Number(editMinutes.value), Number(editSeconds.value))
  if (!label || !Number.isInteger(durationMs) || durationMs < 1_000 || durationMs > 86_400_000) {
    editError.value = '请填写显示名，时长须为 1 秒至 24 小时。'
    return
  }
  editError.value = ''
  const accepted = await props.submit({ type: 'timers.update', timerId: timer.id, label, durationMs })
  if (accepted) cancelEdit()
}

async function deleteTimer(timer: StandaloneTimer) {
  if (!props.enabled || isPublishedTimer(timer)) return
  const display = timer.label === 'Timer' ? '计时器' : timer.label
  if (!window.confirm(`确定删除计时器「${display}」？`)) return
  const accepted = await props.submit({ type: 'timers.delete', timerId: timer.id })
  if (accepted && editingId.value === timer.id) cancelEdit()
}
</script>

<template>
  <section class="view-section" aria-labelledby="timer-title">
    <div class="section-heading">
      <div class="title-with-action">
        <h1 id="timer-title" class="view-title">计时器</h1>
        <button class="button button--embedded" type="button" :disabled="!enabled" :aria-expanded="creating" @click="creating = !creating; createError = ''">
          添加计时器 <span class="material-icons" aria-hidden="true">add</span>
        </button>
      </div>
      <div v-if="timers.length > 1 || search" class="search-bar search-bar--inline" role="search">
        <span class="material-icons" aria-hidden="true">search</span>
        <input v-model="search" type="search" aria-label="搜索计时器" placeholder="搜索计时器" @keydown.esc="search = ''">
        <button v-if="search" class="button button--quiet icon-button" type="button" aria-label="清除搜索" @click="search = ''">
          <span class="material-icons" aria-hidden="true">close</span>
        </button>
      </div>
    </div>

    <div v-if="expiredNotices.length" class="notice timer-expired-banner" role="status">
      <span>计时结束：{{ expiredNotices.map((item) => item.label).join('、') }}</span>
      <button class="button button--quiet" type="button" @click="expiredNotices = []">知道了</button>
    </div>

    <form v-if="creating" class="timer-form timer-create-form" aria-label="创建计时器" @submit.prevent="createTimer">
      <label class="timer-form-label">显示名<input v-model="createLabel" maxlength="120" required placeholder="例如：自由磋商" :disabled="!enabled"></label>
      <label>分钟<input v-model.number="createMinutes" type="number" min="0" max="1440" step="1" required :disabled="!enabled"></label>
      <label>秒<input v-model.number="createSeconds" type="number" min="0" max="59" step="1" required :disabled="!enabled"></label>
      <div class="actions">
        <button class="button button--primary" type="submit" :disabled="!enabled || !createLabel.trim()">
          创建 <span class="material-icons" aria-hidden="true">keyboard_arrow_right</span>
        </button>
        <button class="button button--quiet" type="button" @click="creating = false">取消</button>
      </div>
      <p v-if="createError" class="notice notice--warning timer-form-error" role="alert">{{ createError }}</p>
    </form>

    <p v-if="!connected" class="hint">上次确认状态，剩余时间为估算值。</p>

    <ul v-if="filteredTimers.length" class="legacy-list timer-list" aria-label="计时器列表">
      <li v-for="timer in filteredTimers" :key="timer.id">
        <div class="legacy-row timer-row" :class="{ 'legacy-row--active': isRunning(timer) || isPublishedTimer(timer), 'draft-face--offline': !connected }">
          <TimerFace :timer="timer" :now="now" />
          <div class="actions timer-actions" :aria-label="`${timer.label === 'Timer' ? '计时器' : timer.label} 操作`">
            <button v-if="isRunning(timer)" class="button icon-button" type="button" title="暂停" :disabled="!enabled"
              @click="submit({ type: 'timers.pause', timerId: timer.id })">
              <span class="material-icons" aria-hidden="true">pause</span><span class="sr-only">暂停</span>
            </button>
            <button v-else class="button icon-button" type="button" :title="canResume(timer) ? '继续' : isFinished(timer) ? '重新开始' : '开始'" :disabled="!enabled"
              @click="submit({ type: 'timers.start', timerId: timer.id })">
              <span class="material-icons" aria-hidden="true">play_arrow</span><span class="sr-only">{{ canResume(timer) ? '继续' : isFinished(timer) ? '重新开始' : '开始' }}</span>
            </button>
            <button class="button icon-button" type="button" title="重置" :disabled="!enabled"
              @click="submit({ type: 'timers.reset', timerId: timer.id })">
              <span class="material-icons" aria-hidden="true">replay</span><span class="sr-only">重置</span>
            </button>
            <button class="button icon-button" type="button" :title="`编辑 ${timer.label === 'Timer' ? '计时器' : timer.label}`" :disabled="!enabled || isRunning(timer)"
              :aria-label="`编辑 ${timer.label === 'Timer' ? '计时器' : timer.label}`" @click="startEdit(timer)">
              <span class="material-icons" aria-hidden="true">edit</span>
            </button>
            <button class="button icon-button" :class="{ 'icon-button--active': isPublishedTimer(timer) && !needsRepublish(timer) }" type="button"
              :title="needsRepublish(timer) ? '重新发布' : isPublishedTimer(timer) ? '正在投影' : '发布计时器'"
              :disabled="!enabled || (isPublishedTimer(timer) && !needsRepublish(timer))"
              @click="submit({ type: 'projection.publish', mode: 'timer', timerId: timer.id })">
              <span class="material-icons" aria-hidden="true">{{ isPublishedTimer(timer) && !needsRepublish(timer) ? 'cast_connected' : 'cast' }}</span>
              <span class="sr-only">{{ needsRepublish(timer) ? '重新发布' : isPublishedTimer(timer) ? '正在投影' : '发布计时器' }}</span>
            </button>
            <button v-if="timers.length > 1" class="button icon-button icon-button--subtle button--danger" type="button"
              :title="`删除 ${timer.label === 'Timer' ? '计时器' : timer.label}`"
              :disabled="!enabled || isPublishedTimer(timer)"
              :aria-label="`删除 ${timer.label === 'Timer' ? '计时器' : timer.label}`" @click="deleteTimer(timer)">
              <span class="material-icons" aria-hidden="true">delete_outline</span>
            </button>
          </div>
        </div>
        <form v-if="editingId === timer.id" class="timer-form timer-edit-form" @submit.prevent="saveEdit(timer)">
          <label class="timer-form-label">显示名<input v-model="editLabel" maxlength="120" required :disabled="!enabled"></label>
          <label>分钟<input v-model.number="editMinutes" type="number" min="0" max="1440" step="1" required :disabled="!enabled"></label>
          <label>秒<input v-model.number="editSeconds" type="number" min="0" max="59" step="1" required :disabled="!enabled"></label>
          <div class="actions">
            <button class="button button--primary" type="submit" :disabled="!enabled || !editLabel.trim()">
              应用设置 <span class="material-icons" aria-hidden="true">keyboard_arrow_right</span>
            </button>
            <button class="button button--quiet" type="button" @click="cancelEdit">取消</button>
          </div>
          <p v-if="editError" class="notice notice--warning timer-form-error" role="alert">{{ editError }}</p>
        </form>
      </li>
    </ul>
    <p v-else class="hint">{{ search ? '无搜索结果' : '无计时器' }}</p>
  </section>
</template>
