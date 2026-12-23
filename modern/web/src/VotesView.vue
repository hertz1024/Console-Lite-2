<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { BALLOT_LABELS, VOTE_METHOD_LABELS } from '../../common/i18n.js'
import { getVoteRuleLabel, resolveVoteRuleFromCloud } from '../../common/voting.js'
import { meetingPath, request, type Ballot, type Command, type ControlSnapshot, type VoteFrame, type VoteMethod, type VoteSummary, type VotingMajority } from './api'
import VoteTally from './VoteTally.vue'
import RecordDownload from './RecordDownload.vue'

const props = defineProps<{
  meetingId: string
  votes: VoteSummary[]
  enabled: boolean
  connected: boolean
  published?: VoteFrame
  submit: (command: Command, commandId?: string) => Promise<ControlSnapshot | null>
}>()
const activeId = defineModel<string>('activeId', { required: true })
const vote = computed(() => props.votes.find(({ id }) => id === activeId.value))
const creating = ref(false)
const title = ref('')
const method = ref<VoteMethod>('electronic')
const roundLimit = ref(1)
const threshold = ref('simple')
const fixedTarget = ref(1)
const selectedRound = ref(0)
const round = computed(() => {
  const rounds = vote.value?.rounds ?? []
  return selectedRound.value ? rounds.find((item) => item.round === selectedRound.value) : rounds.at(-1)
})
const editable = computed(() => vote.value?.active?.round === round.value?.round ? vote.value?.active : null)
const canRecord = computed(() => Boolean(editable.value && vote.value?.method === 'roll-call'))
const isPublished = computed(() => Boolean(round.value
  && props.published?.voteId === vote.value?.id && props.published?.round === round.value.round))
const history = shallowRef<VoteFrame | null>(null)
const historyLoading = ref(false)
const historyError = ref(false)
const historyRetry = ref(0)
const records = computed(() => (editable.value ?? history.value)?.records ?? [])
const groupByBallot = ref(false)
const ballotRank: Record<string, number> = { pending: 0, yes: 1, no: 2, abstain: 3 }
const displayedRecords = computed(() => {
  if (!groupByBallot.value) return records.value
  return records.value
    .map((entry, originalIndex) => ({ entry, originalIndex }))
    .sort((a, b) => {
      const rankDiff = (ballotRank[a.entry.ballot ?? 'pending'] ?? 0) - (ballotRank[b.entry.ballot ?? 'pending'] ?? 0)
      return rankDiff !== 0 ? rankDiff : a.originalIndex - b.originalIndex
    })
    .map(({ entry }) => entry)
})
const cursor = ref<number | null>(null)
const rollCall = ref<HTMLElement | null>(null)
const pending = computed(() => {
  if (cursor.value === null || !editable.value) return -1
  return editable.value.records.findIndex(({ ballot }, index) => index >= cursor.value! && ballot === null)
})
const candidate = computed(() => pending.value >= 0 ? editable.value?.records[pending.value] : undefined)
const labels: Record<Ballot, string> = BALLOT_LABELS
const voteRuleText = computed(() => {
  if (!vote.value) return ''
  const rule = resolveVoteRuleFromCloud(vote.value.majority, vote.value.target)
  const label = getVoteRuleLabel(rule)
  return rule === 'fixed' ? `${label} · ${vote.value.target} 票` : label
})
const keys = [
  { key: '1', ballot: 'yes' },
  { key: '2', ballot: 'no' },
  { key: '3', ballot: 'abstain' },
  { key: '0', ballot: 'skip' },
] as const

const MAX_HISTORY_CACHE = 64
const historyCache = new Map<string, VoteFrame>()
let cachedMeetingId = props.meetingId

watch(activeId, () => { selectedRound.value = 0 })
watch(method, (value) => {
  if (value === 'electronic' && threshold.value === 'substantive') threshold.value = 'two-thirds'
})
watch([activeId, () => editable.value?.round], () => { cursor.value = null })
watch([() => props.meetingId, activeId, () => round.value?.round, () => Boolean(round.value?.closed), historyRetry],
  ([meeting, id, number, closed, retry], previous, onCleanup) => {
    const prevRetry = previous?.[4]
    const retryChanged = prevRetry !== undefined && retry !== prevRetry
    if (meeting !== cachedMeetingId || retryChanged) {
      historyCache.clear()
      cachedMeetingId = meeting
    }
    history.value = null
    historyLoading.value = false
    historyError.value = false
    if (!id || !number || !closed) return
    const cacheKey = `${meeting}:${id}:${number}`
    const cached = historyCache.get(cacheKey)
    if (cached) {
      historyCache.delete(cacheKey)
      historyCache.set(cacheKey, cached)
      history.value = cached
      return
    }
    const controller = new AbortController()
    let current = true
    onCleanup(() => {
      current = false
      controller.abort()
    })
    historyLoading.value = true
    void request<VoteFrame>(
      `${meetingPath(meeting)}/votes/${encodeURIComponent(id)}/rounds/${number}`,
      'GET',
      undefined,
      { signal: controller.signal },
    ).then((result) => {
      if (!current) return
      historyCache.delete(cacheKey)
      while (historyCache.size >= MAX_HISTORY_CACHE) {
        const oldest = historyCache.keys().next().value
        if (oldest === undefined) break
        historyCache.delete(oldest)
      }
      historyCache.set(cacheKey, result)
      history.value = result
    }).catch(() => {
      if (current && !controller.signal.aborted) historyError.value = true
    }).finally(() => {
      if (current) historyLoading.value = false
    })
  }, { immediate: true })

async function createVote() {
  const name = title.value.trim()
  if (!name || !props.enabled) return
  const target = threshold.value === 'substantive' ? -1 : threshold.value === 'fixed' ? fixedTarget.value : 0
  const majority: VotingMajority | undefined = (
    threshold.value === 'simple'
    || threshold.value === 'two-thirds'
    || threshold.value === 'present-simple'
    || threshold.value === 'present-two-thirds'
  ) ? threshold.value : undefined
  const id = crypto.randomUUID()
  const accepted = await props.submit({ type: 'votes.create', title: name, roundLimit: roundLimit.value, target, method: method.value, majority }, id)
  if (!accepted) return
  const created = accepted.votes.find(item => item.id === id) ?? accepted.votes.at(-1)
  if (created) activeId.value = created.id
  title.value = ''
  creating.value = false
}

async function startRound() {
  const selected = vote.value
  if (!selected || !props.enabled) return
  const exceeded = Boolean(selected.roundLimit && selected.rounds.length >= selected.roundLimit)
  if (exceeded && !window.confirm('已达到预定轮数，继续开启下一轮？')) return
  if (await props.submit({ type: 'votes.start', voteId: selected.id, ...(exceeded ? { allowExceed: true } : {}) })) {
    selectedRound.value = 0
  }
}

function closeRound() {
  const open = editable.value
  if (!open || !props.enabled) return
  if (open.tally.pending && !window.confirm(`仍有 ${open.tally.pending} 席未投，结束本轮？`)) return
  void props.submit({ type: 'votes.close', voteId: open.voteId, round: open.round })
}

function record(seat: string, ballot: Ballot | null) {
  const open = editable.value
  if (open && canRecord.value && props.enabled) {
    void props.submit({ type: 'votes.record', voteId: open.voteId, round: open.round, seat, ballot })
  }
}

function changeBallot(entry: VoteFrame['records'][number], event: Event) {
  const input = event.currentTarget as HTMLSelectElement
  const ballot = (input.value || null) as Ballot | null
  input.value = entry.ballot ?? ''
  record(entry.name, ballot)
}

async function beginRollCall() {
  cursor.value = 0
  await nextTick()
  rollCall.value?.focus()
}

function rollCallChoice(ballot: Ballot | 'skip') {
  if (!candidate.value || !props.enabled) return
  if (ballot === 'abstain' && candidate.value.canAbstain === false) return
  if (ballot === 'skip') cursor.value = pending.value + 1
  else record(candidate.value.name, ballot)
  rollCall.value?.focus()
}

function rollCallKey(event: KeyboardEvent) {
  if (event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key === 'Escape') {
    cursor.value = null
    return
  }
  const choice = keys.find(({ key }) => key === event.key)
  if (choice) {
    event.preventDefault()
    rollCallChoice(choice.ballot)
  }
}
</script>

<template>
  <section v-if="!vote" class="view-section" aria-labelledby="votes-title">
    <div class="section-heading">
      <div class="title-with-action">
        <h1 id="votes-title" class="view-title">投票</h1>
        <button class="button button--embedded" :disabled="!enabled" :aria-expanded="creating" @click="creating = !creating">
          新建投票 <span class="material-icons" aria-hidden="true">add</span>
        </button>
      </div>
    </div>
    <form v-if="creating" class="vote-form" @submit.prevent="createVote">
      <label>表决议题<input v-model="title" maxlength="120" required :disabled="!enabled"></label>
      <div class="vote-form-options">
        <label for="vote-method">表决方式
          <select id="vote-method" v-model="method" :disabled="!enabled">
            <option value="electronic">电子记名表决</option>
            <option value="roll-call">逐席唱票</option>
          </select>
        </label>
        <label>预定轮数 <span class="hint">0 表示不限，超轮时需确认</span>
          <input v-model.number="roundLimit" type="number" min="0" max="100" step="1" required :disabled="!enabled">
        </label>
        <label>通过门槛
          <select v-model="threshold" :disabled="!enabled">
            <option value="none">仅计票（不设门槛）</option>
            <option value="simple">出席并投票者过半数</option>
            <option value="two-thirds">出席并投票者三分之二</option>
            <option value="present-simple">按出席席位过半数</option>
            <option value="present-two-thirds">按出席席位三分之二</option>
            <option value="fixed">指定赞成票数</option>
            <option v-if="method === 'roll-call'" value="substantive">旧规则：不计弃权三分之二</option>
          </select>
        </label>
        <label v-if="threshold === 'fixed'">赞成票数
          <input v-model.number="fixedTarget" type="number" min="1" max="200" step="1" required :disabled="!enabled">
        </label>
      </div>
      <div class="actions">
        <button type="submit" class="button button--primary" :disabled="!enabled || !title.trim()">创建投票</button>
        <button type="button" class="button button--quiet" @click="creating = false">取消</button>
      </div>
    </form>
    <ul v-if="votes.length" class="legacy-list">
      <li v-for="item in votes" :key="item.id">
        <button type="button" class="legacy-row summary-row" :class="{ 'legacy-row--active': item.active }" @click="activeId = item.id">
          <span>{{ item.title }}</span>
          <span class="hint">{{ item.active ? `第 ${item.active.round} 轮进行中` : item.rounds.length ? `已完成 ${item.rounds.length} 轮` : '未开始' }}</span>
        </button>
      </li>
    </ul>
    <p v-else class="hint">无投票</p>
  </section>

  <section v-else class="view-section vote-detail" aria-labelledby="vote-title">
    <div class="section-heading vote-heading">
      <div class="title-with-back">
        <button class="button icon-button back-icon" type="button" title="返回投票列表" @click="activeId = ''">
          <span class="material-icons" aria-hidden="true">keyboard_arrow_left</span>
          <span class="sr-only">投票列表</span>
        </button>
        <div class="vote-title-cluster">
          <h1 id="vote-title" class="view-title">{{ vote.title }}</h1>
          <span class="hint vote-method-note">{{ VOTE_METHOD_LABELS[vote.method] }} · {{ voteRuleText }}</span>
        </div>
      </div>
      <div v-if="!round" class="actions">
        <button v-if="!vote.active" class="button" :disabled="!enabled" @click="startRound">开始第 {{ vote.rounds.length + 1 }} 轮</button>
      </div>
    </div>
    <p v-if="!round" class="hint">开始首轮时按当前点名确定表决名单。</p>
    <template v-else>
      <div class="vote-round-toolbar">
        <div class="vote-round-picker">
          <label for="vote-round">轮次</label>
          <select id="vote-round" v-model.number="selectedRound">
            <option :value="0">最新轮次</option>
            <option v-for="item in vote.rounds" :key="item.round" :value="item.round">第 {{ item.round }} 轮</option>
          </select>
        </div>
        <span class="vote-round-state" :data-open="!round.closed">第 {{ round.round }} 轮 · {{ round.closed ? '已结束' : '进行中' }}</span>
        <div class="actions vote-detail-actions">
          <RecordDownload v-if="connected && round.closed"
            :path="`${meetingPath(meetingId)}/votes/${encodeURIComponent(vote.id)}/rounds/${round.round}/ballots.csv`" label="下载本轮 CSV" />
          <button v-if="canRecord && editable && cursor === null" class="button" :disabled="!enabled || !editable.tally.pending"
            @click="beginRollCall">逐席计票</button>
          <button v-if="!vote.active" class="button" :disabled="!enabled" @click="startRound">开始第 {{ vote.rounds.length + 1 }} 轮</button>
          <button v-if="editable" class="button" :disabled="!enabled" @click="closeRound">
            <span class="material-icons" aria-hidden="true">done</span> 结束本轮
          </button>
          <button class="button icon-button" :class="{ 'icon-button--active': isPublished }" type="button"
            :title="isPublished ? '正在投影' : '发布本轮'" :disabled="!enabled || isPublished"
            @click="submit({ type: 'projection.publish-vote', voteId: vote.id, round: round.round })">
            <span class="material-icons" aria-hidden="true">{{ isPublished ? 'cast_connected' : 'cast' }}</span>
            <span class="sr-only">{{ isPublished ? '正在投影' : '发布本轮' }}</span>
          </button>
        </div>
      </div>
      <div class="vote-summary-bar">
        <VoteTally :result="round" />
        <button v-if="records.length" class="button button--quiet vote-sort-btn" type="button" :aria-pressed="groupByBallot" @click="groupByBallot = !groupByBallot">
          {{ groupByBallot ? '当前：按票态分组（未投→赞→反→弃）' : '按票态分组排序' }}
        </button>
      </div>
      <div v-if="canRecord && editable && cursor !== null" ref="rollCall" tabindex="0" class="vote-roll-call legacy-row legacy-row--active"
        role="group" aria-label="逐席计票" @keydown="rollCallKey">
        <div>
          <span v-if="candidate">
            请唱票 <strong class="roll-call-name" aria-live="polite">{{ candidate.name }}</strong>
            <span v-if="candidate.canAbstain === false" class="hint">（出席并投票 · 不得弃权）</span>
          </span>
          <span v-else-if="editable.tally.pending">已到名单末尾，剩余 {{ editable.tally.pending }} 席未投。</span>
          <span v-else>已完成逐席计票</span>
        </div>
        <div class="actions">
          <template v-if="candidate">
            <button v-for="choice in keys" :key="choice.key" class="button button--quiet"
              :disabled="!enabled || (choice.ballot === 'abstain' && candidate.canAbstain === false)"
              :title="choice.ballot === 'abstain' && candidate.canAbstain === false ? '出席并投票的席位不得弃权' : undefined"
              @click="rollCallChoice(choice.ballot)">{{ choice.ballot === 'skip' ? '暂过' : labels[choice.ballot] }} <kbd>{{ choice.key }}</kbd></button>
          </template>
          <button v-else-if="editable.tally.pending" class="button button--quiet" :disabled="!enabled" @click="beginRollCall">补录未投席位</button>
          <button class="button button--quiet" @click="cursor = null">退出逐席计票</button>
        </div>
      </div>
      <p v-if="historyLoading" class="hint" role="status">正在读取该轮结果…</p>
      <button v-if="historyError" type="button" class="button button--quiet" @click="historyRetry++">重试读取该轮结果</button>
      <ul v-if="displayedRecords.length" class="legacy-list vote-records" :class="{ 'electronic-vote': vote.method === 'electronic' }" aria-label="逐席结果">
        <li v-for="entry in displayedRecords" :key="entry.name" class="legacy-row vote-record" :data-ballot="entry.ballot ?? 'pending'">
          <span>{{ entry.name }}</span>
          <select v-if="canRecord" class="quiet-select" :aria-label="`${entry.name} 的投票`" :value="entry.ballot ?? ''" :disabled="!enabled"
            @change="changeBallot(entry, $event)">
            <option value="">未投</option>
            <option v-for="(label, value) in labels" :key="value" :value="value"
              :disabled="value === 'abstain' && entry.canAbstain === false">
              {{ value === 'abstain' && entry.canAbstain === false ? `${label}（不得弃权）` : label }}
            </option>
          </select>
          <span v-else class="hint">{{ entry.ballot ? labels[entry.ballot] : '未投' }}</span>
        </li>
      </ul>
    </template>
  </section>
</template>
