<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Command, ControlSnapshot, Seat, SpeakerList } from './api'
import { formatClock, speechState } from './speech'

const props = defineProps<{
  lists: SpeakerList[]
  seats: Seat[]
  publishedListId?: string
  publishedList?: SpeakerList | null
  now: number
  enabled: boolean
  submit: (command: Command, commandId?: string) => Promise<ControlSnapshot | null>
}>()
const activeId = defineModel<string>('activeId', { required: true })

const list = computed(() => props.lists.find(item => item.id === activeId.value))
const state = computed(() => list.value ? speechState(list.value.speech, props.now) : null)
const effectivePublishedId = computed(() => props.publishedList?.id ?? props.publishedListId)
const isPublished = computed(() => Boolean(list.value && effectivePublishedId.value === list.value.id))
const needsRepublish = computed(() => {
  if (!isPublished.value || !list.value || !props.publishedList) return false
  const draft = list.value
  const pub = props.publishedList
  return draft.name !== pub.name
    || draft.speech.current.durationMs !== pub.speech.current.durationMs
    || draft.speech.current.remainingMs !== pub.speech.current.remainingMs
    || draft.speech.current.deadlineMs !== pub.speech.current.deadlineMs
    || draft.speech.total.durationMs !== pub.speech.total.durationMs
    || draft.speech.total.remainingMs !== pub.speech.total.remainingMs
    || draft.speech.total.deadlineMs !== pub.speech.total.deadlineMs
})
const atEnd = computed(() => !list.value || list.value.currentIndex >= list.value.entries.length)

const creating = ref(false)
const newName = ref('')
const newEachMin = ref(1)
const newEachSec = ref(30)
const newTotalMin = ref(0)
const newTotalSec = ref(0)
const createError = ref('')

const editingSettings = ref(false)
const editName = ref('')
const editEachMin = ref(1)
const editEachSec = ref(30)
const editTotalMin = ref(0)
const editTotalSec = ref(0)
const editError = ref('')

const speakerName = ref('')

function listState(item: SpeakerList) {
  return speechState(item.speech, props.now)
}

function durationMsOf(minutes: number, seconds: number) {
  if (!Number.isInteger(minutes) || !Number.isInteger(seconds) || minutes < 0 || seconds < 0 || seconds > 59) {
    return NaN
  }
  return (minutes * 60 + seconds) * 1000
}

function fillSettings(target: SpeakerList) {
  const eachSec = Math.round(target.speech.current.durationMs / 1000)
  const totalSec = Math.round(target.speech.total.durationMs / 1000)
  editName.value = target.name
  editEachMin.value = Math.floor(eachSec / 60)
  editEachSec.value = eachSec % 60
  editTotalMin.value = Math.floor(totalSec / 60)
  editTotalSec.value = totalSec % 60
  editError.value = ''
}

watch(activeId, () => {
  editingSettings.value = false
  editError.value = ''
  speakerName.value = ''
})

function openSettings() {
  if (!list.value) return
  if (editingSettings.value) {
    editingSettings.value = false
    return
  }
  fillSettings(list.value)
  editingSettings.value = true
}

function validateDurations(eachMs: number, totalMs: number): string {
  if (!Number.isInteger(eachMs) || eachMs < 1_000 || eachMs > 86_400_000) {
    return '每位发言时长须为 1 秒至 24 小时。'
  }
  if (!Number.isInteger(totalMs) || totalMs < 0 || totalMs > 86_400_000 || (totalMs > 0 && totalMs < 1_000)) {
    return '全组时长须为 0（不限）或 1 秒至 24 小时。'
  }
  return ''
}

async function createList() {
  const name = newName.value.trim()
  if (!name || !props.enabled) return
  const eachDurationMs = durationMsOf(Number(newEachMin.value), Number(newEachSec.value))
  const totalDurationMs = durationMsOf(Number(newTotalMin.value), Number(newTotalSec.value))
  const invalid = validateDurations(eachDurationMs, totalDurationMs)
  if (invalid) {
    createError.value = invalid
    return
  }
  createError.value = ''
  const id = crypto.randomUUID()
  const accepted = await props.submit({ type: 'speakers.create', name, eachDurationMs, totalDurationMs }, id)
  if (!accepted) return
  const created = accepted.speakerLists.find(item => item.id === id) ?? accepted.speakerLists.at(-1)
  if (created) activeId.value = created.id
  newName.value = ''
  newEachMin.value = 1
  newEachSec.value = 30
  newTotalMin.value = 0
  newTotalSec.value = 0
  creating.value = false
}

async function saveSettings() {
  const target = list.value
  const name = editName.value.trim()
  if (!target || !name || !props.enabled) return
  const eachDurationMs = durationMsOf(Number(editEachMin.value), Number(editEachSec.value))
  const totalDurationMs = durationMsOf(Number(editTotalMin.value), Number(editTotalSec.value))
  const invalid = validateDurations(eachDurationMs, totalDurationMs)
  if (invalid) {
    editError.value = invalid
    return
  }
  editError.value = ''
  const accepted = await props.submit({ type: 'speakers.configure', listId: target.id, name, eachDurationMs, totalDurationMs })
  if (accepted) editingSettings.value = false
}

async function addSpeaker() {
  const target = list.value
  const trimmed = speakerName.value.trim()
  if (!target || !trimmed || !props.enabled) return
  const accepted = await props.submit({ type: 'speakers.add', listId: target.id, name: trimmed })
  if (accepted) speakerName.value = ''
}

function advance(startTimer: boolean) {
  const target = list.value
  if (!target || !props.enabled || atEnd.value) return
  void props.submit({ type: 'speakers.advance', listId: target.id, ...(startTimer ? { startTimer: true } : {}) })
}

function resetQueue() {
  const target = list.value
  if (!target || !props.enabled) return
  if (window.confirm('重置名单顺序并恢复个人与全组时长？')) {
    void props.submit({ type: 'speakers.reset', listId: target.id })
  }
}

async function deleteList() {
  const target = list.value
  if (!target || !props.enabled || isPublished.value) return
  if (!window.confirm(`确定删除发言名单「${target.name}」？`)) return
  const accepted = await props.submit({ type: 'speakers.delete', listId: target.id })
  if (accepted) activeId.value = ''
}

function listSummary(item: SpeakerList) {
  if (!item.entries.length) return '无席位'
  const current = item.entries[item.currentIndex]
  if (current) return `当前：${current}`
  return `已完成 ${item.entries.length} 席`
}
</script>

<template>
  <section v-if="!list" class="view-section" aria-labelledby="speakers-title">
    <div class="section-heading">
      <h2 id="speakers-title">发言名单</h2>
      <button class="button" :disabled="!enabled" :aria-expanded="creating" @click="creating = !creating; createError = ''">
        <span class="material-icons" aria-hidden="true">add</span> 新建发言名单
      </button>
    </div>
    <form v-if="creating" class="speaker-list-form" @submit.prevent="createList">
      <label>名单名称<input v-model="newName" maxlength="120" required :disabled="!enabled" placeholder="例如：主发言名单"></label>
      <div class="speaker-duration-fields">
        <fieldset class="duration-group">
          <legend>每位发言</legend>
          <label>分钟<input v-model.number="newEachMin" type="number" min="0" max="1440" step="1" required :disabled="!enabled"></label>
          <label>秒<input v-model.number="newEachSec" type="number" min="0" max="59" step="1" required :disabled="!enabled"></label>
        </fieldset>
        <fieldset class="duration-group">
          <legend>全组时长 <span class="hint">0 表示不限</span></legend>
          <label>分钟<input v-model.number="newTotalMin" type="number" min="0" max="1440" step="1" required :disabled="!enabled"></label>
          <label>秒<input v-model.number="newTotalSec" type="number" min="0" max="59" step="1" required :disabled="!enabled"></label>
        </fieldset>
      </div>
      <p v-if="createError" class="notice notice--warning" role="alert">{{ createError }}</p>
      <div class="actions">
        <button type="submit" class="button button--primary" :disabled="!enabled || !newName.trim()">创建名单</button>
        <button type="button" class="button button--quiet" @click="creating = false">取消</button>
      </div>
    </form>
    <ul v-if="lists.length" class="legacy-list" aria-label="发言名单列表">
      <li v-for="item in lists" :key="item.id">
        <button type="button" class="legacy-row summary-row"
          :class="{ 'legacy-row--active': item.id === effectivePublishedId || listState(item).running }"
          @click="activeId = item.id">
          <span>{{ item.name }}</span>
          <span class="queue-member-state">{{ listSummary(item) }}</span>
          <span v-if="listState(item).running" class="queue-member-state">计时中</span>
          <span v-if="item.id === effectivePublishedId" class="queue-member-state">正在投影</span>
        </button>
      </li>
    </ul>
    <p v-else class="hint">无发言名单</p>
  </section>

  <section v-else class="view-section speaker-detail" aria-labelledby="speaker-list-title">
    <button class="button button--quiet vote-back" @click="activeId = ''">
      <span class="material-icons" aria-hidden="true">keyboard_arrow_left</span> 发言名单列表
    </button>
    <div class="section-heading speaker-heading">
      <div>
        <h2 id="speaker-list-title">{{ list.name }}</h2>
        <p v-if="isPublished" class="hint speaker-status-note">
          {{ needsRepublish ? '正在投影（名单配置或计时已修改，重新发布即可更新投影）' : '正在投影' }}
        </p>
      </div>
      <div v-if="state" class="speech-clocks" aria-label="发言计时">
        <span class="speech-clock" :class="{ 'speech-clock--expired': state.currentExpired }" title="个人剩余">
          <span class="material-icons" aria-hidden="true">person</span>
          <strong role="timer" aria-label="个人剩余">{{ formatClock(state.currentMs) }}</strong>
          <small>/ {{ formatClock(list.speech.current.durationMs) }}</small>
        </span>
        <span class="speech-clock" :class="{ 'speech-clock--expired': state.totalExpired }" title="全组剩余">
          <span class="material-icons" aria-hidden="true">access_time</span>
          <strong v-if="state.totalMs !== null" role="timer" aria-label="全组剩余">{{ formatClock(state.totalMs) }}</strong>
          <strong v-else aria-label="全组剩余">不限</strong>
          <small v-if="state.hasTotal">/ {{ formatClock(list.speech.total.durationMs) }}</small>
        </span>
      </div>
    </div>

    <div v-if="state" class="speaker-toolbar">
      <div class="actions speaker-actions">
        <button v-if="state.running" class="button" :disabled="!enabled"
          @click="submit({ type: 'speakers.pause', listId: list.id })">
          <span class="material-icons" aria-hidden="true">pause</span> 暂停
        </button>
        <button v-else class="button" :disabled="!enabled || atEnd || state.totalExpired"
          @click="submit({ type: 'speakers.start', listId: list.id })">
          <span class="material-icons" aria-hidden="true">play_arrow</span> {{ state.canResume ? '继续' : '开始' }}
        </button>
        <button class="button" :disabled="!enabled || atEnd" @click="advance(false)">
          <span class="material-icons" aria-hidden="true">skip_next</span> 下一位
        </button>
        <button class="button" :disabled="!enabled || atEnd || state.totalExpired" @click="advance(true)">
          下一位并计时
        </button>
        <button class="button" :disabled="!enabled"
          @click="submit({ type: 'speakers.reset-current', listId: list.id })">
          <span class="material-icons" aria-hidden="true">replay</span> 重置个人
        </button>
        <button class="button" :disabled="!enabled" :aria-expanded="editingSettings" @click="openSettings">
          <span class="material-icons" aria-hidden="true">edit</span> 修改时长
        </button>
      </div>
      <button class="button button--primary speaker-publish" :disabled="!enabled || (isPublished && !needsRepublish)"
        @click="submit({ type: 'projection.publish', mode: 'speakers', listId: list.id })">
        <span class="material-icons" aria-hidden="true">cast</span>
        {{ needsRepublish ? '重新发布发言名单' : isPublished ? '正在投影' : '发布发言名单' }}
      </button>
    </div>

    <form v-if="editingSettings" class="speaker-list-form speaker-settings-form" @submit.prevent="saveSettings">
      <label>名单名称<input v-model="editName" maxlength="120" required :disabled="!enabled"></label>
      <div class="speaker-duration-fields">
        <fieldset class="duration-group">
          <legend>每位发言</legend>
          <label>分钟<input v-model.number="editEachMin" type="number" min="0" max="1440" step="1" required :disabled="!enabled"></label>
          <label>秒<input v-model.number="editEachSec" type="number" min="0" max="59" step="1" required :disabled="!enabled"></label>
        </fieldset>
        <fieldset class="duration-group">
          <legend>全组时长 <span class="hint">0 表示不限</span></legend>
          <label>分钟<input v-model.number="editTotalMin" type="number" min="0" max="1440" step="1" required :disabled="!enabled"></label>
          <label>秒<input v-model.number="editTotalSec" type="number" min="0" max="59" step="1" required :disabled="!enabled"></label>
        </fieldset>
      </div>
      <p v-if="editError" class="notice notice--warning" role="alert">{{ editError }}</p>
      <div class="actions">
        <button type="submit" class="button button--primary" :disabled="!enabled || !editName.trim()">应用并重置计时</button>
        <button type="button" class="button button--quiet" @click="editingSettings = false">取消</button>
      </div>
    </form>

    <p v-if="state?.totalExpired" class="hint speech-expired-hint">全组发言时间已用完。</p>

    <ol v-if="list.entries.length" class="legacy-list speaker-queue-list" aria-label="发言顺序">
      <li v-for="(entry, index) in list.entries" :key="index" class="legacy-row"
        :class="{ 'legacy-row--active': index === list.currentIndex }">
        <span>{{ entry }}</span>
        <span v-if="index === list.currentIndex" class="queue-member-state">当前发言</span>
        <span v-else-if="index < list.currentIndex" class="queue-member-state">已发言</span>
        <span v-else class="queue-member-state">待发言</span>
        <button class="button button--quiet" :disabled="!enabled"
          @click="submit({ type: 'speakers.remove', listId: list.id, index })">移除</button>
      </li>
    </ol>
    <p v-else class="hint speaker-empty">无发言席位</p>

    <form class="speaker-form" @submit.prevent="addSpeaker">
      <label>发言席位<input v-model="speakerName" list="speaker-seats" maxlength="120" required :disabled="!enabled"></label>
      <datalist id="speaker-seats"><option v-for="seat in seats" :key="seat.name" :value="seat.name"></option></datalist>
      <button class="button button--primary" type="submit" :disabled="!enabled || !speakerName.trim()">
        <span class="material-icons" aria-hidden="true">add</span> 添加发言席位
      </button>
    </form>

    <div class="actions queue-actions speaker-secondary-actions">
      <button class="button button--quiet" :disabled="!enabled || (!list.entries.length && !state?.canResume)" @click="resetQueue">重置名单与计时</button>
      <button class="button button--quiet button--danger" :disabled="!enabled || isPublished" @click="deleteList">删除名单</button>
      <span v-if="isPublished" class="hint">正在投影的名单不可删除。</span>
    </div>
  </section>
</template>
