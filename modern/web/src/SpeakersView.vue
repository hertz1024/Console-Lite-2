<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { createPinyinTrie, resolvePinyinAC } from '../../common/pinyin.js'
import type { Command, ControlSnapshot, Seat, SpeakerList } from './api'
import { formatClock, speechState } from './speech'

let cachedSeatTrie: { key: string; trie: ReturnType<typeof createPinyinTrie> } | null = null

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

const search = ref('')
const filteredLists = computed(() => {
  const query = search.value.trim().toLowerCase()
  if (!query) return props.lists
  return props.lists.filter(item => item.name.toLowerCase().includes(query))
})

const seatNamesKey = computed(() => props.seats.map(seat => seat.name).join('\0'))
const seatTrie = computed(() => {
  const key = seatNamesKey.value
  if (cachedSeatTrie && cachedSeatTrie.key === key) return cachedSeatTrie.trie
  const trie = createPinyinTrie(props.seats.map(seat => seat.name))
  cachedSeatTrie = { key, trie }
  return trie
})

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

// 添加框拼音补全
const speakerName = ref('')
const addAcOpen = ref(false)
const addAcIndex = ref(0)
const addAcItems = computed(() => {
  if (!addAcOpen.value) return []
  const query = speakerName.value.trim()
  return query ? resolvePinyinAC(seatTrie.value, query, 5) : []
})

// 行内改名与拼音补全
const editingEntryIndex = ref<number | null>(null)
const editingOriginalName = ref('')
const editingEntryName = ref('')
const editAcOpen = ref(false)
const editAcIndex = ref(0)
const editAcItems = computed(() => {
  if (!editAcOpen.value) return []
  const query = editingEntryName.value.trim()
  return query ? resolvePinyinAC(seatTrie.value, query, 5) : []
})
const entryEditInput = ref<HTMLInputElement[] | null>(null)

// 拖拽重排状态
const draggingIndex = ref<number | null>(null)
const dragOverIndex = ref<number | null>(null)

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
  addAcOpen.value = false
  draggingIndex.value = null
  dragOverIndex.value = null
  cancelEntryEdit()
})

watch(() => list.value?.entries, (entries) => {
  draggingIndex.value = null
  dragOverIndex.value = null
  if (editingEntryIndex.value !== null && (!entries || entries[editingEntryIndex.value] !== editingOriginalName.value)) {
    cancelEntryEdit()
  }
})

watch(addAcItems, (items) => {
  if (!items.length) addAcIndex.value = 0
  else if (addAcIndex.value >= items.length) addAcIndex.value = items.length - 1
})

watch(editAcItems, (items) => {
  if (!items.length) editAcIndex.value = 0
  else if (editAcIndex.value >= items.length) editAcIndex.value = items.length - 1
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
  if (accepted) {
    speakerName.value = ''
    addAcOpen.value = false
  }
}

function handleAddKeydown(event: KeyboardEvent) {
  if (event.isComposing) return
  if (!addAcItems.value.length) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    addAcIndex.value = (addAcIndex.value + 1) % addAcItems.value.length
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    addAcIndex.value = (addAcIndex.value - 1 + addAcItems.value.length) % addAcItems.value.length
  } else if (event.key === 'Tab') {
    event.preventDefault()
    speakerName.value = addAcItems.value[addAcIndex.value] ?? speakerName.value
    addAcOpen.value = false
  } else if (event.key === 'Escape') {
    addAcOpen.value = false
  }
}

function applyAddAC(entry: string) {
  speakerName.value = entry
  addAcOpen.value = false
}

async function startEntryEdit(index: number, currentName: string) {
  if (!props.enabled) return
  editingEntryIndex.value = index
  editingOriginalName.value = currentName
  editingEntryName.value = currentName
  editAcOpen.value = false
  await nextTick()
  const el = entryEditInput.value?.[0]
  el?.focus()
  el?.select()
}

function cancelEntryEdit() {
  editingEntryIndex.value = null
  editingOriginalName.value = ''
  editingEntryName.value = ''
  editAcOpen.value = false
}

function handleEditKeydown(event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    if (editAcItems.value.length) {
      editAcOpen.value = false
    } else {
      cancelEntryEdit()
    }
    return
  }
  if (!editAcItems.value.length) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    editAcIndex.value = (editAcIndex.value + 1) % editAcItems.value.length
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    editAcIndex.value = (editAcIndex.value - 1 + editAcItems.value.length) % editAcItems.value.length
  } else if (event.key === 'Tab') {
    event.preventDefault()
    editingEntryName.value = editAcItems.value[editAcIndex.value] ?? editingEntryName.value
    editAcOpen.value = false
  }
}

async function commitEntryEdit(index: number) {
  const target = list.value
  if (!target || !props.enabled || editingEntryIndex.value !== index) return
  const nextName = editingEntryName.value.trim()
  const original = target.entries[index]
  if (!nextName) {
    const accepted = await props.submit({ type: 'speakers.remove', listId: target.id, index })
    if (accepted) cancelEntryEdit()
    return
  }
  if (nextName === original) {
    cancelEntryEdit()
    return
  }
  const accepted = await props.submit({ type: 'speakers.edit', listId: target.id, index, name: nextName })
  if (accepted) cancelEntryEdit()
}

function onDragStart(index: number, event: DragEvent) {
  if (!props.enabled) return
  cancelEntryEdit()
  draggingIndex.value = index
  dragOverIndex.value = index
  event.dataTransfer?.setData('text/plain', String(index))
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}

function onDragOver(index: number, event: DragEvent) {
  if (draggingIndex.value === null) return
  event.preventDefault()
  dragOverIndex.value = index
}

function onDrop(targetIndex: number) {
  const fromIndex = draggingIndex.value
  draggingIndex.value = null
  dragOverIndex.value = null
  if (fromIndex === null || fromIndex === targetIndex || !list.value || !props.enabled) return
  void props.submit({ type: 'speakers.reorder', listId: list.value.id, fromIndex, toIndex: targetIndex })
}

function onDragEnd() {
  draggingIndex.value = null
  dragOverIndex.value = null
}

function moveEntry(fromIndex: number, offset: number) {
  const target = list.value
  const toIndex = fromIndex + offset
  if (!target || !props.enabled || toIndex < 0 || toIndex >= target.entries.length) return
  void props.submit({ type: 'speakers.reorder', listId: target.id, fromIndex, toIndex })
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
      <div class="title-with-action">
        <h1 id="speakers-title" class="view-title">发言名单</h1>
        <button class="button button--embedded" :disabled="!enabled" :aria-expanded="creating" @click="creating = !creating; createError = ''">
          新建发言名单 <span class="material-icons" aria-hidden="true">add</span>
        </button>
      </div>
      <div v-if="lists.length > 1 || search" class="search-bar search-bar--inline" role="search">
        <span class="material-icons" aria-hidden="true">search</span>
        <input v-model="search" type="search" aria-label="搜索发言名单" placeholder="搜索名单名称" @keydown.esc="search = ''">
        <button v-if="search" class="button button--quiet icon-button" type="button" aria-label="清除搜索" @click="search = ''">
          <span class="material-icons" aria-hidden="true">close</span>
        </button>
      </div>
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
    <ul v-if="filteredLists.length" class="legacy-list" aria-label="发言名单列表">
      <li v-for="item in filteredLists" :key="item.id">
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
    <p v-else class="hint">{{ search ? '无搜索结果' : '无发言名单' }}</p>
  </section>

  <section v-else class="view-section speaker-detail" aria-labelledby="speaker-list-title">
    <div class="section-heading speaker-heading">
      <div class="title-with-back">
        <button class="button icon-button back-icon" type="button" title="返回发言名单列表" @click="activeId = ''">
          <span class="material-icons" aria-hidden="true">keyboard_arrow_left</span>
          <span class="sr-only">发言名单列表</span>
        </button>
        <div>
          <h1 id="speaker-list-title" class="view-title">{{ list.name }}</h1>
          <p v-if="isPublished" class="hint speaker-status-note">
            {{ needsRepublish ? '正在投影（已修改，重新发布即可更新）' : '正在投影' }}
          </p>
        </div>
      </div>
      <div v-if="state" class="speaker-head-right">
        <div class="speech-clocks" aria-label="发言计时">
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
        <div class="actions speaker-actions">
          <button class="button icon-button" type="button" title="修改时长" :disabled="!enabled" :aria-expanded="editingSettings" @click="openSettings">
            <span class="material-icons" aria-hidden="true">edit</span><span class="sr-only">修改时长</span>
          </button>
          <button v-if="state.running" class="button icon-button" type="button" title="暂停" :disabled="!enabled"
            @click="submit({ type: 'speakers.pause', listId: list.id })">
            <span class="material-icons" aria-hidden="true">pause</span><span class="sr-only">暂停</span>
          </button>
          <button v-else class="button icon-button" type="button" :title="state.canResume ? '继续' : '开始'" :disabled="!enabled || atEnd || state.totalExpired"
            @click="submit({ type: 'speakers.start', listId: list.id })">
            <span class="material-icons" aria-hidden="true">play_arrow</span><span class="sr-only">{{ state.canResume ? '继续' : '开始' }}</span>
          </button>
          <button class="button icon-button" type="button" title="下一位" :disabled="!enabled || atEnd" @click="advance(false)">
            <span class="material-icons" aria-hidden="true">skip_next</span><span class="sr-only">下一位</span>
          </button>
          <button class="button button--embedded" type="button" :disabled="!enabled || atEnd || state.totalExpired" @click="advance(true)">
            下一位并计时
          </button>
          <button class="button icon-button" type="button" title="重置个人" :disabled="!enabled"
            @click="submit({ type: 'speakers.reset-current', listId: list.id })">
            <span class="material-icons" aria-hidden="true">replay</span><span class="sr-only">重置个人</span>
          </button>
          <button class="button icon-button" :class="{ 'icon-button--active': isPublished && !needsRepublish }" type="button"
            :title="needsRepublish ? '重新发布发言名单' : isPublished ? '正在投影' : '发布发言名单'"
            :disabled="!enabled || (isPublished && !needsRepublish)"
            @click="submit({ type: 'projection.publish', mode: 'speakers', listId: list.id })">
            <span class="material-icons" aria-hidden="true">{{ isPublished && !needsRepublish ? 'cast_connected' : 'cast' }}</span>
            <span class="sr-only">{{ needsRepublish ? '重新发布发言名单' : isPublished ? '正在投影' : '发布发言名单' }}</span>
          </button>
        </div>
      </div>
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
      <li v-for="(entry, index) in list.entries" :key="`${index}-${entry}`"
        class="legacy-row speaker-entry-row"
        :class="{
          'legacy-row--active': index === list.currentIndex,
          'speaker-entry-row--spoken': index < list.currentIndex,
          'speaker-entry-row--dragging': draggingIndex === index,
          'speaker-entry-row--drop-target': dragOverIndex === index && draggingIndex !== null && draggingIndex !== index,
        }"
        :draggable="enabled && editingEntryIndex !== index"
        @dragstart="onDragStart(index, $event)"
        @dragover="onDragOver(index, $event)"
        @drop.prevent="onDrop(index)"
        @dragend="onDragEnd">
        <form v-if="editingEntryIndex === index" class="speaker-inline-edit" @submit.prevent="commitEntryEdit(index)">
          <div class="ac-field">
            <input ref="entryEditInput" v-model="editingEntryName" maxlength="120" aria-label="修改发言席位"
              placeholder="留空提交即移除" :disabled="!enabled"
              @input="editAcOpen = true" @blur="editAcOpen = false"
              @keydown="handleEditKeydown">
            <ul v-if="editAcItems.length" class="ac-menu" role="listbox" aria-label="席位拼音补全">
              <li v-for="(item, acIdx) in editAcItems" :key="item" role="option" :aria-selected="acIdx === editAcIndex">
                <button type="button" class="ac-option" :class="{ 'ac-option--active': acIdx === editAcIndex }"
                  @mousedown.prevent="editingEntryName = item; editAcOpen = false">
                  <span>{{ item }}</span>
                  <span v-if="acIdx === editAcIndex" class="ac-tab-hint">Tab</span>
                </button>
              </li>
            </ul>
          </div>
          <button class="button button--primary" type="submit" :disabled="!enabled">确认</button>
          <button class="button button--quiet" type="button" @click="cancelEntryEdit">取消</button>
        </form>
        <template v-else>
          <button type="button" class="speaker-entry-name" :disabled="!enabled" :title="enabled ? '点击修改席位名称，可拖拽调整顺序' : undefined"
            @click="startEntryEdit(index, entry)">{{ entry }}</button>
          <span v-if="index === list.currentIndex" class="sr-only">当前发言</span>
          <span v-else-if="index < list.currentIndex" class="sr-only">已发言</span>
          <span v-else class="sr-only">待发言</span>
          <div class="speaker-entry-actions">
            <button class="button button--quiet" type="button" :disabled="!enabled || index === 0"
              :aria-label="`上移 ${entry}`" @click="moveEntry(index, -1)">↑</button>
            <button class="button button--quiet" type="button" :disabled="!enabled || index === list.entries.length - 1"
              :aria-label="`下移 ${entry}`" @click="moveEntry(index, 1)">↓</button>
            <button class="button button--quiet" type="button" :disabled="!enabled"
              @click="submit({ type: 'speakers.remove', listId: list.id, index })">移除</button>
          </div>
        </template>
      </li>
    </ol>
    <p v-else class="hint speaker-empty">无发言席位</p>

    <form class="speaker-form" @submit.prevent="addSpeaker">
      <div class="ac-field">
        <label class="sr-only" for="cloud-speaker-input">发言席位</label>
        <input id="cloud-speaker-input" v-model="speakerName" maxlength="120" required autocomplete="off"
          placeholder="添加发言席位（支持拼音，Tab 补全）" :disabled="!enabled"
          @input="addAcOpen = true" @focus="addAcOpen = true" @blur="addAcOpen = false"
          @keydown="handleAddKeydown">
        <ul v-if="addAcItems.length" class="ac-menu" role="listbox" aria-label="拼音补全候选">
          <li v-for="(item, acIdx) in addAcItems" :key="item" role="option" :aria-selected="acIdx === addAcIndex">
            <button type="button" class="ac-option" :class="{ 'ac-option--active': acIdx === addAcIndex }"
              @mousedown.prevent="applyAddAC(item)">
              <span>{{ item }}</span>
              <span v-if="acIdx === addAcIndex" class="ac-tab-hint">Tab</span>
            </button>
          </li>
        </ul>
      </div>
      <button class="button button--embedded" type="submit" :disabled="!enabled || !speakerName.trim()">
        <span class="material-icons" aria-hidden="true">add</span> 添加发言席位
      </button>
    </form>

    <div class="actions queue-actions speaker-secondary-actions">
      <button class="button button--quiet" :disabled="!enabled || (!list.entries.length && !state?.canResume && !state?.totalExpired && !(list.speech.total.durationMs > 0 && list.speech.total.remainingMs < list.speech.total.durationMs))" @click="resetQueue">重置名单与计时</button>
      <button class="button button--quiet button--danger" :disabled="!enabled || isPublished" @click="deleteList">删除名单</button>
      <span v-if="isPublished" class="hint">正在投影的名单不可删除。</span>
    </div>
  </section>
</template>
