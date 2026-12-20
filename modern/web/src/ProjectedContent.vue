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
const ballotOrder = ['yes', 'no', 'abstain'] as const
watch([list, () => props.speakerList?.currentIndex], ([element]) => {
  const active = element?.querySelector('.legacy-row--active')
  if (!element || !active) return
  const row = active.getBoundingClientRect()
  const view = element.getBoundingClientRect()
  if (row.top < view.top || row.bottom > view.bottom) {
    element.scrollTop += row.top - view.top - view.height / 3
  }
}, { flush: 'post' })
</script>

<template>
  <div class="projected-content" :class="{ 'electronic-vote': vote?.method === 'electronic', 'projected-content--vote': vote, 'projected-content--file': file }">
    <div v-if="status" class="screen-status" role="status">
      <span>{{ status }}</span>
      <slot name="status-action" />
    </div>
    <div class="screen-field" :class="{ 'screen-field--vote': vote, 'screen-field--file': file }">
      <TimerFace v-if="timer" :timer="timer" :now="now" projection />
      <FileStage v-else-if="file && meetingId" :meeting-id="meetingId" :file-id="file.fileId" :kind="file.kind" :name="file.name" :page="file.page" :version="file.version" :scroll-ratio="file.scrollRatio" projection />
      <div v-else-if="vote" class="projected-vote-body">
        <ul class="legacy-list projected-queue projected-vote" aria-label="已发布的逐席表决">
          <li v-for="entry in vote.records" :key="entry.name" class="legacy-row vote-record" :data-ballot="entry.ballot ?? 'pending'">
            <span>{{ entry.name }}</span>
            <span class="queue-member-state">{{ entry.ballot ? ballots[entry.ballot] : '未投' }}</span>
          </li>
        </ul>
        <div v-if="vote.records.length" class="projected-vote-progress" aria-hidden="true">
          <span v-for="ballot in ballotOrder" :key="ballot" :data-ballot="ballot"
            :style="{ width: (vote.tally[ballot] * 100 / vote.records.length) + '%' }"></span>
          <span v-if="vote.target !== null && vote.target <= vote.records.length" class="vote-target-marker"
            :style="{ left: (vote.target * 100 / vote.records.length) + '%' }"></span>
        </div>
      </div>
      <ol v-else-if="speakerList?.entries.length" ref="list" class="legacy-list projected-queue" aria-label="已投影发言名单">
        <li v-for="(entry, index) in speakerList.entries" :key="index" class="legacy-row"
          :class="{ 'legacy-row--active': index === speakerList.currentIndex }">
          <span>{{ entry }}</span>
          <span v-if="index === speakerList.currentIndex" class="queue-member-state">当前发言</span>
        </li>
      </ol>
      <div v-else class="screen-brand">Console Lite</div>
    </div>
    <div v-if="committee" class="screen-footer" :class="{ 'screen-footer--speakers': speakerList }">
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
        <span v-if="current" class="screen-current">{{ current }}</span>
        <span v-if="next" class="screen-next">{{ next }}</span>
      </div>
      <div v-else-if="file" class="screen-topic screen-topic--file">
        <span class="material-icons" aria-hidden="true">{{ file.kind === 'markdown' ? 'description' : 'insert_drive_file' }}</span>
        <span class="screen-file-name">{{ file.name }}</span>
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
      <AttendanceStrip v-else :attendance="attendance" />
    </div>
  </div>
</template>
