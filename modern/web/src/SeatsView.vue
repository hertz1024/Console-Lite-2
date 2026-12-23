<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ATTENDANCE_LABELS } from '../../common/i18n.js'
import { sortSeatNamesByPinyin } from '../../common/pinyin.js'
import { computeAttendanceCounts, isPresentStatus } from '../../common/voting.js'
import type { Command, ControlSnapshot, Seat } from './api'

const props = defineProps<{
  seats: Seat[]
  rosterRevision: number
  enabled: boolean
  submit: (command: Command) => Promise<ControlSnapshot | null>
}>()
const editing = ref(!props.seats.length)
const draft = ref<{ text: string; revision: number } | null>(null)
const error = ref('')
const renamingId = ref('')
const renameInput = ref('')
const renameError = ref('')

const currentNames = computed(() => props.seats.map(seat => seat.name))
const counts = computed(() => computeAttendanceCounts(props.seats))
const statusLabels = ATTENDANCE_LABELS
const roster = computed({
  get: () => draft.value?.text ?? currentNames.value.join('\n'),
  set: text => {
    draft.value = { text, revision: draft.value?.revision ?? props.rosterRevision }
    error.value = ''
  },
})
const names = computed(() => roster.value.split(/\r?\n/).map(name => name.trim()).filter(Boolean))
const changed = computed(() => draft.value !== null && (names.value.length !== currentNames.value.length
  || names.value.some((name, index) => name !== currentNames.value[index])))
const stale = computed(() => changed.value && draft.value?.revision !== props.rosterRevision)
const removed = computed(() => {
  const retained = new Set(names.value)
  return currentNames.value.filter(name => !retained.has(name))
})

function loadLatest() {
  draft.value = null
  error.value = ''
}

function sortByPinyin() {
  if (!props.enabled || !names.value.length) return
  roster.value = sortSeatNamesByPinyin(names.value).join('\n')
}

watch(() => props.rosterRevision, () => {
  if (draft.value && !changed.value) {
    loadLatest()
    editing.value = false
  }
  if (renamingId.value && !props.seats.some(seat => seat.id === renamingId.value)) {
    cancelRename()
  }
})

function saveSeats() {
  if (!props.enabled || !draft.value || !changed.value || stale.value) return
  const updated = names.value
  if (new Set(updated).size !== updated.length || updated.length > 200 || updated.some(name => name.length > 120)) {
    error.value = '席位名须唯一且不超过 120 字，最多保存 200 个席位。'
    return
  }
  void props.submit({ type: 'seats.replace', names: updated, rosterRevision: draft.value.revision })
}

function togglePresent(seat: Seat) {
  void props.submit({
    type: 'seats.set',
    seatId: seat.id,
    status: isPresentStatus(seat.status) ? 'unmarked' : 'present',
  })
}

function toggleVoting(seat: Seat) {
  void props.submit({
    type: 'seats.set',
    seatId: seat.id,
    status: seat.status === 'voting' ? 'present' : 'voting',
  })
}

function toggleAbsent(seat: Seat) {
  void props.submit({
    type: 'seats.set',
    seatId: seat.id,
    status: seat.status === 'absent' ? 'unmarked' : 'absent',
  })
}

function startRename(seat: Seat) {
  renamingId.value = seat.id
  renameInput.value = seat.name
  renameError.value = ''
}

function cancelRename() {
  renamingId.value = ''
  renameInput.value = ''
  renameError.value = ''
}

async function confirmRename(seat: Seat) {
  if (!props.enabled) return
  const nextName = renameInput.value.trim()
  if (!nextName || nextName.length > 120) {
    renameError.value = '席位名须为 1 至 120 字。'
    return
  }
  if (props.seats.some(item => item.id !== seat.id && item.name === nextName)) {
    renameError.value = '已存在同名席位。'
    return
  }
  if (nextName === seat.name) {
    cancelRename()
    return
  }
  const accepted = await props.submit({ type: 'seats.rename', seatId: seat.id, name: nextName })
  if (accepted) cancelRename()
}
</script>

<template>
  <section class="view-section" aria-labelledby="seats-title">
    <div class="section-heading">
      <div class="title-with-action">
        <h1 id="seats-title" class="view-title">席位</h1>
        <button class="button button--embedded" type="button" :aria-expanded="editing" aria-controls="roster-editor"
          :disabled="!enabled" @click="editing = !editing">
          编辑名单 <span class="material-icons" aria-hidden="true">edit</span>
        </button>
      </div>
      <p v-if="seats.length" class="hint seats-summary">
        出席 {{ counts.presentCount }}<template v-if="counts.votingCount > 0">（含出席并投票 {{ counts.votingCount }}）</template> · 缺席 {{ counts.absentCount }} · 未点名 {{ counts.unmarkedCount }}
      </p>
    </div>
    <form v-show="editing" id="roster-editor" class="roster-form" @submit.prevent="saveSeats">
      <label>编辑席位名单
        <textarea v-model="roster" rows="4" spellcheck="false" placeholder="每行一个席位名" :disabled="!enabled"></textarea>
      </label>
      <p v-if="stale" class="notice notice--warning" role="alert">
        其他设备已更新席位名单。载入最新名单会替换当前草稿。
      </p>
      <p v-else-if="changed && removed.length" class="roster-changes notice notice--warning">
        将移除 {{ removed.join('、') }}。这些席位的终端授权也会撤销。
      </p>
      <p v-if="error" class="notice notice--warning" role="alert">{{ error }}</p>
      <div class="actions roster-actions">
        <button class="button button--quiet" type="button" :disabled="!enabled || names.length < 2 || stale" @click="sortByPinyin">
          按拼音排序
        </button>
        <button v-if="stale" class="button" type="button" :disabled="!enabled" @click="loadLatest">载入最新名单</button>
        <button class="button button--primary" type="submit" :disabled="!enabled || !changed || stale">
          保存席位 <span class="material-icons" aria-hidden="true">keyboard_arrow_right</span>
        </button>
      </div>
    </form>
    <ul v-if="seats.length" class="legacy-list" aria-label="席位名单">
      <li v-for="seat in seats" :key="seat.id">
        <div v-if="renamingId === seat.id" class="legacy-row seat-rename-row">
          <form class="seat-rename-form" @submit.prevent="confirmRename(seat)">
            <label class="sr-only" :for="`rename-${seat.id}`">新席位名称</label>
            <input :id="`rename-${seat.id}`" v-model="renameInput" maxlength="120" required :disabled="!enabled">
            <button class="button button--primary" type="submit" :disabled="!enabled || !renameInput.trim()">确认</button>
            <button class="button button--quiet" type="button" @click="cancelRename">取消</button>
            <p v-if="renameError" class="hint seat-rename-error" role="alert">{{ renameError }}</p>
            <p v-else class="hint seat-rename-note">改名不会影响已加入终端。</p>
          </form>
        </div>
        <div v-else class="legacy-row seat-row" :class="{ 'legacy-row--active': isPresentStatus(seat.status) }" :data-status="seat.status">
          <label class="attendance-main">
            <input class="attendance-checkbox" type="checkbox" :checked="isPresentStatus(seat.status)" :disabled="!enabled" :aria-label="`${seat.name} 出席`"
              @click.prevent="togglePresent(seat)">
            <span>{{ seat.name }}</span>
            <span class="attendance-status" :class="{ 'sr-only': seat.status !== 'absent' && seat.status !== 'voting' }">{{ statusLabels[seat.status] }}</span>
          </label>
          <div class="seat-row-actions">
            <button class="button button--quiet seat-voting-toggle" type="button" :aria-pressed="seat.status === 'voting'"
              :aria-label="`${seat.name} 出席并投票`" title="标记为出席并投票（不得弃权）" :disabled="!enabled" @click="toggleVoting(seat)">并投票</button>
            <button class="button button--quiet" type="button" :aria-pressed="seat.status === 'absent'"
              :aria-label="`${seat.name} 缺席`" :disabled="!enabled" @click="toggleAbsent(seat)">缺席</button>
            <button class="button button--quiet" type="button" :aria-label="`修改 ${seat.name} 名称`"
              :disabled="!enabled" @click="startRename(seat)">改名</button>
          </div>
        </div>
      </li>
    </ul>
    <p v-else class="hint">无席位</p>
  </section>
</template>
