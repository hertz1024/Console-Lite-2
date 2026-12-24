<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Attendance, Ballot, PublishedFile, SpeakerList, Timer, VoteFrame } from './api'
import { formatClock, speechState } from './speech'
import AttendanceStrip from './AttendanceStrip.vue'
import FileStage from './FileStage.vue'
import TimerFace from './TimerFace.vue'
import VoteTally from './VoteTally.vue'

const props = defineProps<{
  meetingId?: string
  committee?: string
  timer?: Timer | null
  speakerList?: SpeakerList
  vote?: VoteFrame
  file?: PublishedFile
  now: number
  attendance?: Attendance
  status?: string
}>()
const list = ref<HTMLOListElement | null>(null)
const current = computed(() => props.speakerList?.entries[props.speakerList.currentIndex])
const next = computed(() => props.speakerList?.entries[props.speakerList.currentIndex + 1])
const speech = computed(() => props.speakerList ? speechState(props.speakerList.speech, props.now) : null)
const ballots: Record<Ballot, string> = { yes: '赞成', no: '反对', abstain: '弃权' }
function shortFileName(name: string) {
  return name.replace(/\.(?:pdf|md|markdown|png|jpe?g|gif|webp|bmp)$/i, '').trim() || name
}
const voteProgressMetrics = computed(() => {
  const frame = props.vote
  if (!frame || !frame.records.length) return null
  const total = frame.records.length
  const yes = (frame.tally.yes / total) * 100
  const no = (frame.tally.no / total) * 100
  const abstain = (frame.tally.abstain / total) * 100
  const target = frame.target !== null && frame.target > 0 && frame.target <= total ? (frame.target / total) * 100 : null
  return { yes, no, abstain, target }
})
function onQueueWheel(event: WheelEvent) {
  const el = event.currentTarget as HTMLElement | null
  if (!el) return
  if (el.scrollWidth > el.clientWidth && el.scrollHeight <= el.clientHeight + 1 && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    el.scrollLeft += event.deltaY
    event.preventDefault()
  }
}
watch(
  [list, () => props.speakerList?.id, () => props.speakerList?.currentIndex, () => props.speakerList?.entries.length],
  ([element, id], [, prevId]) => {
    if (!element) return
    if (id !== prevId) {
      element.scrollLeft = 0
      element.scrollTop = 0
    }
    const active = element.querySelector('.legacy-row--active')
    if (!active) return
    const row = active.getBoundingClientRect()
    const view = element.getBoundingClientRect()
    if (row.left < view.left || row.right > view.right) {
      element.scrollLeft += row.left - view.left - view.width / 3
    }
    if (row.top < view.top || row.bottom > view.bottom) {
      element.scrollTop += row.top - view.top - view.height / 3
    }
  },
  { flush: 'post' },
)
</script>

<template>
  <div class="projected-content" :class="{ 'electronic-vote': vote?.method === 'electronic', 'projected-content--vote': vote }">
    <div v-if="status" class="screen-status" role="status">
      <span>{{ status }}</span>
      <slot name="status-action" />
    </div>
    <div class="screen-field" :class="{ 'screen-field--vote': vote, 'screen-field--file': file, 'screen-field--speakers': speakerList }">
      <TimerFace v-if="timer" :timer="timer" :now="now" projection />
      <FileStage v-else-if="file && meetingId" :meeting-id="meetingId" :file-id="file.fileId" :kind="file.kind" :name="file.name" :page="file.page" :version="file.version" :scroll-ratio="file.scrollRatio" projection />
      <div v-else-if="vote" class="projected-vote-body">
        <ul class="legacy-list projected-queue projected-vote" aria-label="已发布的逐席表决" @wheel="onQueueWheel">
          <li v-for="entry in vote.records" :key="entry.name" class="legacy-row vote-record" :data-ballot="entry.ballot ?? 'pending'">
            <span>{{ entry.name }}</span>
            <span class="sr-only">{{ entry.ballot ? ballots[entry.ballot] : '未投' }}</span>
          </li>
        </ul>
        <div v-if="voteProgressMetrics" class="projected-vote-progress" aria-hidden="true">
          <div class="projected-vote-track">
            <span class="projected-vote-bar" data-ballot="yes" :style="{ width: voteProgressMetrics.yes + '%' }"></span>
            <span class="projected-vote-bar" data-ballot="no" :style="{ width: voteProgressMetrics.no + '%', right: voteProgressMetrics.abstain + '%' }"></span>
            <span class="projected-vote-bar" data-ballot="abstain" :style="{ width: voteProgressMetrics.abstain + '%' }"></span>
          </div>
          <span v-if="voteProgressMetrics.target !== null" class="vote-target-marker"
            :style="{ left: voteProgressMetrics.target + '%' }"></span>
        </div>
      </div>
      <ol v-else-if="speakerList?.entries.length" ref="list" class="legacy-list projected-queue" aria-label="已投影发言名单" @wheel="onQueueWheel">
        <li v-for="(entry, index) in speakerList.entries" :key="index" class="legacy-row"
          :class="{ 'legacy-row--active': index === speakerList.currentIndex, 'projected-speaker--spoken': index < speakerList.currentIndex }">
          <span>{{ entry }}</span>
          <span v-if="index === speakerList.currentIndex" class="sr-only">当前发言</span>
        </li>
      </ol>
      <div v-else class="screen-brand">Console Lite 2</div>
    </div>
    <div v-if="committee" class="screen-footer">
      <div v-if="vote" class="screen-topic screen-topic--vote">
        <span class="material-icons" aria-hidden="true">thumbs_up_down</span>
        <div class="screen-vote-title">
          <span>{{ vote.title }}</span>
          <span class="screen-vote-round">第 {{ vote.round }} 轮 · {{ vote.closed ? '已结束' : '进行中' }}</span>
        </div>
      </div>
      <div v-else-if="speakerList" class="screen-topic screen-topic--speakers">
        <span class="material-icons" aria-hidden="true">record_voice_over</span>
        <span class="screen-list-name">{{ speakerList.name }}</span>
        <span v-if="current || next" class="screen-speaker-focus">
          <span v-if="current" class="screen-current">{{ current }}</span>
          <span v-if="next" class="screen-next">{{ next }}</span>
        </span>
      </div>
      <div v-else-if="file" class="screen-topic screen-topic--file">
        <span class="material-icons" aria-hidden="true">{{ file.kind === 'markdown' ? 'description' : 'insert_drive_file' }}</span>
        <span class="screen-file-name" :title="file.name">{{ shortFileName(file.name) }}</span>
        <span v-if="file.kind === 'pdf'" class="screen-file-page">第 {{ file.page }} / {{ file.pageCount }} 页</span>
      </div>
      <span v-else class="screen-topic">{{ committee }}</span>
      <VoteTally v-if="vote" :result="vote" />
      <div v-else-if="speakerList && speech" class="projected-speech-clocks" aria-label="发言倒计时">
        <span class="projected-speech-clock" :class="{ 'projected-speech-clock--expired': speech.currentExpired }">
          <span class="material-icons" aria-hidden="true">person</span>
          <span role="timer">{{ formatClock(speech.currentMs) }}</span>
        </span>
        <span v-if="speech.totalMs !== null" class="projected-speech-clock"
          :class="{ 'projected-speech-clock--expired': speech.totalExpired }">
          <span class="material-icons" aria-hidden="true">access_time</span>
          <span role="timer">{{ formatClock(speech.totalMs) }}</span>
        </span>
      </div>
      <AttendanceStrip v-else-if="!file" :attendance="attendance" />
    </div>
  </div>
</template>
