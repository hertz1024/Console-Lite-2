<script setup lang="ts">
import { computed, defineAsyncComponent, defineComponent, h, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { ROLE_LABELS } from '../../common/i18n.js'
import { seatInvitePrintHtml } from '../../common/records.js'
import { isPresentStatus } from '../../common/voting.js'
import {
  ApiError, getCachedCapabilities, hasKnownRealtimeMode, loadCapabilities, meetingPath, request,
  type BatchInviteRequest, type BatchInviteResult, type Command, type CommandRequest, type ControlSnapshot, type Device, type Invitation,
  type Ballot, type InvitationDetails, type InvitationRequest, type MeetingAccess, type OwnerAccess, type Role, type ServerCapabilities, type Snapshot,
} from './api'
import { openRealtimeStream, type RealtimeHandle } from './realtime'
import { clearPdfHandoffs } from './pdf'
import type { BrowserLegacyArchive } from './legacy-browser'
import TimerFace from './TimerFace.vue'
import AttendanceStrip from './AttendanceStrip.vue'
import VoteTally from './VoteTally.vue'
import VoterView from './VoterView.vue'
import QrCode from './QrCode.vue'
import { formatClock, speechState } from './speech'

function reloadPage() {
  window.location.reload()
}

function asyncFallback(render: () => ReturnType<typeof h>) {
  return defineComponent({ inheritAttrs: false, setup: () => render })
}

function asyncSectionFallback(title: string, note: string, retryable = false) {
  return asyncFallback(() => h('section', { class: 'view-section' }, [
    h('h1', { class: 'view-title' }, title),
    h('p', { class: 'hint', role: retryable ? 'alert' : 'status' }, note),
    ...(retryable
      ? [h('div', { class: 'actions' }, [
          h('button', { class: 'button', type: 'button', onClick: reloadPage }, '重新加载'),
        ])]
      : []),
  ]))
}

function asyncRecordDownloadFallback(note: string, retryable = false) {
  return asyncFallback(() => h('span', { class: 'record-download' }, [
    h('span', { class: 'hint', role: retryable ? 'alert' : 'status' }, note),
    ...(retryable
      ? [h('button', { class: 'button button--quiet', type: 'button', onClick: reloadPage }, '重试')]
      : []),
  ]))
}

function asyncProjectionFallback(note: string, retryable = false) {
  return asyncFallback(() => h('div', { class: 'projected-content' }, [
    h('div', { class: 'screen-field' }, [
      h('div', { class: 'file-stage-message' }, [
        h('p', { class: 'hint', role: retryable ? 'alert' : 'status' }, note),
        ...(retryable
          ? [h('button', { class: 'button', type: 'button', onClick: reloadPage }, '重新加载')]
          : []),
      ]),
    ]),
  ]))
}

// 懒加载含拼音词典及非首屏核心视图，压缩代表投票端与投影端首屏 JS 体积。
const SeatsView = defineAsyncComponent({
  loader: () => import('./SeatsView.vue'),
  loadingComponent: asyncSectionFallback('席位', '正在载入席位视图…'),
  errorComponent: asyncSectionFallback('席位', '载入失败，请检查网络后重试。', true),
  delay: 0,
})
const SpeakersView = defineAsyncComponent({
  loader: () => import('./SpeakersView.vue'),
  loadingComponent: asyncSectionFallback('发言名单', '正在载入发言名单…'),
  errorComponent: asyncSectionFallback('发言名单', '载入失败，请检查网络后重试。', true),
  delay: 0,
})
const TimersView = defineAsyncComponent({
  loader: () => import('./TimersView.vue'),
  loadingComponent: asyncSectionFallback('计时器', '正在载入计时器…'),
  errorComponent: asyncSectionFallback('计时器', '载入失败，请检查网络后重试。', true),
  delay: 0,
})
const FilesView = defineAsyncComponent({
  loader: () => import('./FilesView.vue'),
  loadingComponent: asyncSectionFallback('文件', '正在载入文件视图…'),
  errorComponent: asyncSectionFallback('文件', '载入失败，请检查网络后重试。', true),
  delay: 0,
})
const VotesView = defineAsyncComponent({
  loader: () => import('./VotesView.vue'),
  loadingComponent: asyncSectionFallback('投票', '正在载入投票视图…'),
  errorComponent: asyncSectionFallback('投票', '载入失败，请检查网络后重试。', true),
  delay: 0,
})
const RecordDownload = defineAsyncComponent({
  loader: () => import('./RecordDownload.vue'),
  loadingComponent: asyncRecordDownloadFallback('载入中…'),
  errorComponent: asyncRecordDownloadFallback('载入失败', true),
  delay: 0,
})
const ProjectedContent = defineAsyncComponent({
  loader: () => import('./ProjectedContent.vue'),
  loadingComponent: asyncProjectionFallback('正在载入投影画面…'),
  errorComponent: asyncProjectionFallback('投影画面载入失败，请检查网络后重试。', true),
  delay: 0,
})

const roles: Record<Role, string> = ROLE_LABELS
const venueClient = (window as Window & { consoleLiteCloud?: boolean }).consoleLiteCloud === true
const sections = [
  { id: 'home', label: '主页', icon: 'home' },
  { id: 'seats', label: '席位', icon: 'event_seat' },
  { id: 'speakers', label: '发言名单', icon: 'record_voice_over' },
  { id: 'timer', label: '计时器', icon: 'timer' },
  { id: 'files', label: '文件', icon: 'folder' },
  { id: 'votes', label: '投票', icon: 'thumbs_up_down' },
  { id: 'projection', label: '投影', icon: 'cast' },
  { id: 'devices', label: '设备与权限', icon: 'devices' },
] as const
const activeSection = ref<(typeof sections)[number]['id'] | 'record'>('home')
const activeVoteId = ref('')
const activeSpeakerListId = ref('')
const activeFileId = ref('')
const hash = new URLSearchParams(location.hash.slice(1))
const inviteToken = ref(hash.get('invite') ?? '')
const meetingId = ref(inviteToken.value ? '' : (hash.get('meeting') ?? ''))
if (inviteToken.value) history.replaceState(null, '', location.pathname)

const snapshot = shallowRef<Snapshot | null>(null)
const connected = ref(false)
const revokedProjector = ref(false)
const mode = ref<'create' | 'recover' | 'import'>('create')
const title = ref('')
type LegacyConferenceSummary = {
  id: string
  name: string
  seatCount: number
  timerCount: number
  speakerListCount: number
  voteCount: number
  fileCount: number
  warnings: string[]
}
const legacyFile = shallowRef<File | null>(null)
const legacyBrowserArchive = shallowRef<BrowserLegacyArchive | null>(null)
const legacyConferences = shallowRef<LegacyConferenceSummary[]>([])
const legacyProgress = ref('')
const capabilities = shallowRef<ServerCapabilities>(getCachedCapabilities())
const selectedLegacyId = ref('')
const legacyBusy = ref(false)
const legacyPicker = ref<HTMLInputElement | null>(null)
const recoveryId = ref(meetingId.value)
const recoveryInput = ref('')
const recoveryKey = ref('')
type RecoveryAttempt = { meetingId: string; key: string; attempt: string }
const pendingRecovery = shallowRef<RecoveryAttempt | null>(null)
const invitation = shallowRef<Invitation | null>(null)
const batchInvitations = shallowRef<BatchInviteResult | null>(null)
const expandedBatchQrId = ref('')
const invites = shallowRef<InvitationDetails[]>([])
const inviteSeat = ref('')
const devices = shallowRef<Device[]>([])
const loadingAccess = ref(false)
const confirmRevoke = ref('')
const confirmInviteRevoke = ref('')
const confirmDeleteMeeting = ref(false)
const deleteConfirmInput = ref('')
const accessBusy = ref(false)
const adminBusy = ref(false)
const commandBusy = ref(false)
const pendingCommand = shallowRef<CommandRequest | null>(null)
const message = ref('')
const problem = ref('')

const clock = ref(performance.now())
let serverAtSample = Date.now()
let sampledAt = clock.value
let stream: RealtimeHandle | null = null
let streamGeneration = 0
let clockTimer: number | undefined
let deviceInterval: number | undefined
let accessLoad = 0
let inviteAttempt = ''

const serverNow = computed(() => serverAtSample + clock.value - sampledAt)
const control = computed(() => snapshot.value?.role === 'owner' || snapshot.value?.role === 'editor' ? snapshot.value : null)
const voter = computed(() => snapshot.value?.role === 'voter' ? snapshot.value : null)
const isOwner = computed(() => control.value?.role === 'owner')
const archivedAt = computed(() => control.value?.archivedAt ?? voter.value?.archivedAt)
const projector = computed(() => snapshot.value?.role === 'projector' || revokedProjector.value)
const published = computed(() => snapshot.value?.published)
const publishedSpeakerList = computed(() => snapshot.value?.publishedSpeakerList)
const publishedVote = computed(() => snapshot.value?.publishedVote)
const publishedFile = computed(() => snapshot.value?.publishedFile)
const openVotes = computed(() => control.value?.votes.filter(vote => vote.active) ?? [])
const closedRounds = computed(() => control.value?.votes.reduce(
  (count, vote) => count + vote.rounds.filter(round => round.closed).length, 0,
) ?? 0)
const activeSpeakerLists = computed(() => (control.value?.speakerLists ?? []).filter(item =>
  item.id === publishedSpeakerList.value?.id
  || speechState(item.speech, serverNow.value).running
  || item.currentIndex < item.entries.length))
const LEGACY_TIMER_ID = '00000000-0000-4000-8000-000000000002'
const MAX_LEGACY_ARCHIVE_BYTES = 100 * 1024 * 1024
const LEGACY_IMPORT_TIMEOUT_MS = 60_000
let legacyController: AbortController | null = null

const activeTimers = computed(() => (control.value?.timers ?? []).filter(item => {
  if (typeof item.deadlineMs === 'number' && item.deadlineMs > serverNow.value) return true
  if (!published.value) return false
  if (published.value.id) return published.value.id === item.id
  return item.id === LEGACY_TIMER_ID
    && published.value.label === item.label
    && published.value.durationMs === item.durationMs
}))
const selectedLegacyConference = computed(() =>
  legacyConferences.value.find(item => item.id === selectedLegacyId.value) ?? null)
const visibleSections = computed(() => sections.filter(section => isOwner.value || section.id !== 'devices'))
const canSend = computed(() => connected.value && !commandBusy.value && !pendingCommand.value)
const canCommand = computed(() => canSend.value && !archivedAt.value)
const canAdmin = computed(() => connected.value && !adminBusy.value && isOwner.value)
const canInvite = computed(() => canAdmin.value && !archivedAt.value)
const retentionNotice = computed(() => {
  const retention = capabilities.value.retention
  if (!retention) return ''
  const parts: string[] = []
  if (retention.inactiveDays) parts.push(`未封存连续 ${retention.inactiveDays} 天无操作`)
  if (retention.archivedDays) parts.push(`封存满 ${retention.archivedDays} 天`)
  if (!parts.length) return ''
  return `云端自动清理：${parts.join('或')}后将自动清除会议与资料，请及时导出备份。`
})
function formatInviteUrl(token: string) {
  const url = new URL(location.pathname, location.origin)
  url.hash = new URLSearchParams({ invite: token }).toString()
  return url.toString()
}
const invitationUrl = computed(() => invitation.value ? formatInviteUrl(invitation.value.token) : '')
const matchingRecovery = computed(() => {
  const pending = pendingRecovery.value
  return pending?.meetingId === recoveryId.value.trim().toLowerCase()
    && pending.key === recoveryInput.value.trim() ? pending : null
})

function newAttempt() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function resetNotice() {
  message.value = ''
  problem.value = ''
}

function report(error: unknown, fallback: string) {
  const explanations: Record<string, string> = {
    ACCESS_REQUIRED: '此设备已失去会议访问权限。',
    FORBIDDEN: '当前设备没有执行此操作的权限。',
    INVITE_INVALID: '邀请已使用、已失效或无效。',
    INVITE_UNAVAILABLE: '邀请已使用、已过期或已撤销，请查看最新列表。',
    RECOVERY_INVALID: '会议 ID 或恢复密钥不正确。',
    STALE_REVISION: '其他设备已更新会议，请确认最新状态后再操作。',
    STALE_ROSTER: '其他设备已更新席位名单。请载入最新名单后再保存。',
    INVALID_REQUEST: '请检查填写的内容。',
    DEVICE_NOT_FOUND: '该设备已移除。',
    VOTE_NOT_FOUND: '未找到此表决。',
    VOTE_ROUND_NOT_FOUND: '未找到该轮表决。',
    VOTE_NO_ATTENDEES: '请先在席位页完成点名。',
    VOTE_ROUND_OPEN: '请先结束当前轮。',
    VOTE_ROUND_NOT_OPEN: '该轮已结束或尚未开启。',
    VOTE_ROUND_LIMIT_REACHED: '已达到预定轮数，确认后方可继续开启下一轮。',
    MEETING_ARCHIVED: '会议已封存，请重新开放后再修改。',
    MEETING_ALREADY_OPEN: '会议已经开放。',
    MEETING_VOTE_OPEN: '请先结束进行中的表决，再封存会议。',
    VOTE_SEAT_NOT_FOUND: '此席位不在本项表决名单内。',
    VOTE_PARTICIPANT_NAME_TAKEN: '表决名单中已有同名席位，请更换席位名称。',
    ELECTRONIC_VOTE_OPEN: '请先结束正在进行的电子表决。',
    ELECTRONIC_BALLOT_REQUIRED: '本轮由代表席位终端提交选票。',
    ABSTAIN_NOT_ALLOWED: '出席并投票的席位不得弃权。',
    STALE_BALLOT: '此席位的选票已更新，请同步后重试。',
    SEAT_NOT_FOUND: '未找到此席位。',
    SEAT_NAME_TAKEN: '已存在同名席位。',
    SPEAKER_LIST_NOT_FOUND: '未找到此发言名单。',
    SPEAKER_LIST_LIMIT: '发言名单数量已达到上限。',
    SPEAKER_LIST_PUBLISHED: '此发言名单正在投影，请先切换或清空投影后再删除。',
    SPEAKER_LIMIT: '发言名单已达到人数上限。',
    SPEAKER_NOT_FOUND: '未找到此发言者。',
    SPEAKER_QUEUE_END: '发言名单已到末尾。',
    SPEECH_TOTAL_EXHAUSTED: '全组发言时间已用完。',
    FILE_NOT_FOUND: '未找到此资料文件。',
    FILE_PUBLISHED: '此资料正在投影，请先切换或清空投影后再删除。',
    FILE_NOT_PUBLISHED: '此资料当前未在投影。',
    FILE_PAGE_OUT_OF_RANGE: '页码超出此文件范围。',
    FILE_LIMIT: '会议资料数量或总容量已达到上限。',
    FILE_TOO_LARGE: '单个资料文件超过允许上限。',
    ARCHIVE_TOO_LARGE: '旧版归档文件不能超过 100 MB。',
    PAYLOAD_TOO_LARGE: '请求体积超出允许上限。',
    FILE_KIND_MISMATCH: '原地替换资料时必须上传相同类型的文件。',
    INVALID_FILE_TYPE: '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。',
    TIMER_NOT_FOUND: '未找到此计时器。',
    TIMER_LIMIT: '计时器数量已达到上限。',
    TIMER_LAST_ONE: '至少需要保留一个计时器。',
    TIMER_RUNNING: '计时器正在运行，请先暂停再修改。',
    TIMER_PUBLISHED: '此计时器正在投影，请先切换或清空投影后再删除。',
    LEGACY_ARCHIVE_INVALID: '无法解析旧版归档，请选择旧版 Console Lite 导出的 .tar 文件。',
    LEGACY_ARCHIVE_EMPTY: '此归档中未找到旧版委员会数据。',
    LEGACY_GZIP_UNSUPPORTED: '当前浏览器不支持 .tar.gz 解压，请先解压为 .tar 后重试。',
    LEGACY_CONFERENCE_NOT_FOUND: '归档中未找到选定的委员会。',
    IMPORT_BUSY: '当前正在处理其他旧版归档导入，请稍后重试。',
    RATE_LIMITED: '操作过于频繁，请稍后再试。',
  }
  problem.value = error instanceof ApiError && error.code ? explanations[error.code] ?? fallback : fallback
}

function applySnapshot(incoming: Snapshot) {
  const previous = snapshot.value
  const sameRole = previous?.role === incoming.role
  const sameGrant = sameRole && (incoming.role === 'projector'
    || (previous.role !== 'projector' && previous.grantId === incoming.grantId))
  if (incoming.meetingId !== meetingId.value || (sameGrant && incoming.revision < previous.revision)) return
  if (previous && !sameGrant) {
    recoveryKey.value = ''
    invitation.value = null
    batchInvitations.value = null
    expandedBatchQrId.value = ''
    devices.value = []
    pendingCommand.value = null
    if (incoming.role !== 'owner' && (activeSection.value === 'devices' || activeSection.value === 'record')) {
      activeSection.value = 'home'
    }
  }
  serverAtSample = incoming.serverNow
  sampledAt = performance.now()
  clock.value = sampledAt
  snapshot.value = incoming
  scheduleClockTick()
}

function stopStream() {
  streamGeneration += 1
  stream?.close()
  stream = null
  connected.value = false
}

function returnHome() {
  stopStream()
  clearClockTimer()
  clearPdfHandoffs()
  legacyController?.abort()
  legacyController = null
  legacyBusy.value = false
  meetingId.value = ''
  inviteToken.value = ''
  inviteAttempt = ''
  snapshot.value = null
  recoveryId.value = ''
  recoveryKey.value = ''
  recoveryInput.value = ''
  pendingRecovery.value = null
  invitation.value = null
  batchInvitations.value = null
  expandedBatchQrId.value = ''
  inviteSeat.value = ''
  devices.value = []
  invites.value = []
  accessLoad += 1
  loadingAccess.value = false
  confirmRevoke.value = ''
  confirmInviteRevoke.value = ''
  confirmDeleteMeeting.value = false
  deleteConfirmInput.value = ''
  pendingCommand.value = null
  activeSection.value = 'home'
  activeVoteId.value = ''
  activeSpeakerListId.value = ''
  activeFileId.value = ''
  revokedProjector.value = false
  legacyFile.value = null
  legacyBrowserArchive.value = null
  legacyConferences.value = []
  selectedLegacyId.value = ''
  legacyProgress.value = ''
  mode.value = 'create'
  history.replaceState(null, '', location.pathname)
  resetNotice()
}

function endAccess() {
  const wasOwner = isOwner.value
  const previousMeetingId = meetingId.value
  const wasProjector = projector.value
  returnHome()
  revokedProjector.value = wasProjector
  if (wasOwner && previousMeetingId) {
    recoveryId.value = previousMeetingId
    mode.value = 'recover'
  }
  problem.value = '此设备已失去会议访问权限。'
}

function connect(id: string) {
  stopStream()
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  const generation = streamGeneration
  let upgradedToWs = false
  const startStream = (mode: 'ws' | 'sse') => {
    if (generation !== streamGeneration || meetingId.value !== id) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    stream?.close()
    stream = openRealtimeStream({
      meetingId: id,
      mode,
      onSnapshot: (incoming) => {
        if (generation !== streamGeneration) return
        applySnapshot(incoming)
      },
      onRevoked: () => {
        if (generation === streamGeneration) endAccess()
      },
      onConnectedChange: (online) => {
        if (generation !== streamGeneration) return
        const wasConnected = connected.value
        connected.value = online
        if (online && !wasConnected && activeSection.value === 'devices') void loadAccess()
      },
      onUpgrade: (nextMode) => {
        // realtime.ts 探活热升级为 WS 时同步回调，确保早于下方 capsPromise.then 置位以避免冗余重连。
        if (generation === streamGeneration && nextMode === 'ws') upgradedToWs = true
      },
      onCapabilitiesUpdated: (updated) => {
        capabilities.value = updated
      },
    })
  }
  const capsPromise = loadCapabilities().then((caps) => {
    capabilities.value = caps
    return caps
  })
  if (hasKnownRealtimeMode()) {
    const initialMode = getCachedCapabilities().realtime
    startStream(initialMode)
    void capsPromise.then((caps) => {
      if (generation !== streamGeneration || meetingId.value !== id) return
      if (initialMode === 'sse' && caps.realtime === 'ws' && !upgradedToWs) {
        startStream('ws')
      }
    })
    return
  }
  void capsPromise.then((caps) => startStream(caps.realtime))
}

function onOffline() {
  // 无条件终止当前流与尚未返回的 loadCapabilities 建连，防止离线状态下继续建立连接
  stopStream()
}

function onOnline() {
  void loadCapabilities().then((caps) => { capabilities.value = caps })
  if (meetingId.value && !connected.value) connect(meetingId.value)
}

function onPageHide() {
  stopStream()
}

function onPageShow(event: PageTransitionEvent) {
  if (event.persisted && meetingId.value && !connected.value) {
    connect(meetingId.value)
  }
}

async function openMeeting(operation: 'create' | 'recover' | 'join') {
  if (accessBusy.value) return
  resetNotice()
  accessBusy.value = true
  let recovery: RecoveryAttempt | undefined
  try {
    let access: MeetingAccess
    if (operation === 'create') {
      access = await request<OwnerAccess>('/api/meetings', 'POST', { title: title.value.trim() })
    } else if (operation === 'recover') {
      recovery = matchingRecovery.value ?? {
        meetingId: recoveryId.value.trim().toLowerCase(), key: recoveryInput.value.trim(), attempt: newAttempt(),
      }
      access = await request<OwnerAccess>(`${meetingPath(recovery.meetingId)}/recover`, 'POST', {
        recoveryKey: recovery.key, attempt: recovery.attempt,
      })
    } else {
      inviteAttempt ||= newAttempt()
      access = await request<MeetingAccess>('/api/invites/redeem', 'POST', { token: inviteToken.value, attempt: inviteAttempt })
    }
    meetingId.value = access.meetingId
    applySnapshot(access.snapshot)
    recoveryKey.value = 'recoveryKey' in access ? (access as OwnerAccess).recoveryKey : ''
    inviteToken.value = ''
    inviteAttempt = ''
    recoveryInput.value = ''
    pendingRecovery.value = null
    legacyFile.value = null
    legacyBrowserArchive.value = null
    legacyConferences.value = []
    selectedLegacyId.value = ''
    legacyProgress.value = ''
    history.replaceState(null, '', `#${new URLSearchParams({ meeting: access.meetingId })}`)
    connect(access.meetingId)
  } catch (error) {
    if (recovery && (!(error instanceof ApiError) || error.status >= 500)) {
      pendingRecovery.value = recovery
    } else {
      if (recovery) pendingRecovery.value = null
      report(error, operation === 'join' ? '未收到加入确认。请留在此窗口，连接恢复后再次确认加入。'
        : '连接中断，未收到操作结果，请检查网络后再试。')
    }
  } finally {
    accessBusy.value = false
  }
}

function switchEntryMode(nextMode: 'create' | 'recover' | 'import') {
  if (accessBusy.value) return
  if (legacyBusy.value) {
    legacyController?.abort()
    legacyController = null
    legacyBusy.value = false
  }
  mode.value = nextMode
  resetNotice()
}

async function handleLegacyArchiveSelect(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const selected = input.files?.[0]
  input.value = ''
  if (!selected || legacyBusy.value || accessBusy.value) return
  resetNotice()
  legacyFile.value = null
  legacyBrowserArchive.value = null
  legacyConferences.value = []
  selectedLegacyId.value = ''
  legacyProgress.value = ''
  if (selected.size > MAX_LEGACY_ARCHIVE_BYTES) {
    problem.value = '旧版归档文件不能超过 100 MB。'
    return
  }
  legacyBusy.value = true
  legacyController?.abort()
  const controller = new AbortController()
  legacyController = controller
  try {
    const caps = await loadCapabilities()
    capabilities.value = caps
    if (legacyController !== controller || snapshot.value || mode.value !== 'import') return
    if (caps.legacyImport === 'client') {
      const { inspectLegacyArchiveInBrowser } = await import('./legacy-browser')
      const result = await inspectLegacyArchiveInBrowser(selected, controller.signal)
      if (legacyController !== controller || snapshot.value || mode.value !== 'import') return
      legacyFile.value = selected
      legacyBrowserArchive.value = result.archive
      legacyConferences.value = result.conferences
      selectedLegacyId.value = result.conferences[0]?.id ?? ''
      return
    }
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, AbortSignal.timeout(LEGACY_IMPORT_TIMEOUT_MS)])
      : controller.signal
    const response = await fetch('/api/meetings/import-legacy?inspect=1', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers: { 'Content-Type': 'application/x-tar' },
      body: await selected.arrayBuffer(),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      throw new ApiError(response.status, payload?.error?.code)
    }
    const result = await response.json() as { conferences: LegacyConferenceSummary[] }
    if (legacyController !== controller || snapshot.value || mode.value !== 'import') return
    legacyFile.value = selected
    legacyConferences.value = result.conferences
    selectedLegacyId.value = result.conferences[0]?.id ?? ''
  } catch (error) {
    if (legacyController === controller && !snapshot.value && mode.value === 'import') {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        problem.value = '解析旧版归档超时，请确认文件大小与网络连接后重试。'
      } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
        report(error, '无法读取旧版 TAR 归档，请检查文件是否完整。')
      }
    }
  } finally {
    if (legacyController === controller) {
      legacyController = null
      legacyBusy.value = false
    }
  }
}

async function confirmLegacyImport() {
  const file = legacyFile.value
  if (!file || !selectedLegacyId.value || accessBusy.value || legacyBusy.value) return
  if (file.size > MAX_LEGACY_ARCHIVE_BYTES) {
    problem.value = '旧版归档文件不能超过 100 MB。'
    return
  }
  resetNotice()
  accessBusy.value = true
  legacyController?.abort()
  const controller = new AbortController()
  legacyController = controller
  try {
    let imported: OwnerAccess & { warnings?: string[] }
    const browserArchive = legacyBrowserArchive.value
    if (browserArchive) {
      const { importLegacyConferenceFromBrowser } = await import('./legacy-browser')
      legacyProgress.value = '正在创建委员会…'
      imported = await importLegacyConferenceFromBrowser(browserArchive, selectedLegacyId.value, {
        signal: controller.signal,
        onProgress: (uploaded, total, fileName) => {
          if (legacyController === controller) {
            legacyProgress.value = `正在上传资料（${uploaded}/${total}）：${fileName}`
          }
        },
      })
    } else {
      const signal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(LEGACY_IMPORT_TIMEOUT_MS)])
        : controller.signal
      const query = new URLSearchParams({ conferenceId: selectedLegacyId.value })
      const response = await fetch(`/api/meetings/import-legacy?${query}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
        headers: { 'Content-Type': 'application/x-tar' },
        body: await file.arrayBuffer(),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new ApiError(response.status, payload?.error?.code)
      }
      imported = await response.json() as OwnerAccess & { warnings?: string[] }
    }
    if (legacyController !== controller) return
    meetingId.value = imported.meetingId
    applySnapshot(imported.snapshot)
    recoveryKey.value = imported.recoveryKey
    legacyFile.value = null
    legacyBrowserArchive.value = null
    legacyConferences.value = []
    selectedLegacyId.value = ''
    history.replaceState(null, '', `#${new URLSearchParams({ meeting: imported.meetingId })}`)
    connect(imported.meetingId)
    if (imported.warnings?.length) {
      message.value = `已导入旧版委员会（${imported.warnings.length} 条提示：${imported.warnings.join('；')}）。`
    } else {
      message.value = '已从旧版归档导入委员会。'
    }
  } catch (error) {
    if (legacyController === controller && !snapshot.value && mode.value === 'import') {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        problem.value = '导入超时，请检查网络连接后重试。'
      } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
        report(error, '导入旧版委员会失败，请稍后重试。')
      }
    }
  } finally {
    if (legacyController === controller) {
      legacyController = null
      accessBusy.value = false
      legacyProgress.value = ''
    }
  }
}

async function resyncMeeting(id: string, expectedGrantId: string) {
  try {
    const fresh = await request<Snapshot>(meetingPath(id))
    const current = control.value ?? voter.value
    if (meetingId.value !== id || (current && current.grantId !== expectedGrantId)) return
    applySnapshot(fresh)
    if (!connected.value) connect(id)
  } catch (error) {
    const current = control.value ?? voter.value
    if (meetingId.value !== id || (current && current.grantId !== expectedGrantId)) return
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      endAccess()
    } else if (!connected.value) {
      connect(id)
    }
  }
}

async function sendCommand(command?: Command, commandId?: string): Promise<ControlSnapshot | null> {
  const active = control.value ?? voter.value
  if (!active || !connected.value || commandBusy.value || (command && pendingCommand.value)) return null
  if (command && active.role === 'voter' && !active.activeBallot) return null
  let envelope = pendingCommand.value
  if (!envelope) {
    if (!command) return null
    envelope = {
      commandId: commandId ?? crypto.randomUUID(),
      expectedRevision: active.revision,
      ...(active.role === 'voter' ? { expectedBallotVersion: active.activeBallot!.version } : {}),
      command,
    }
  }
  const closingTally = envelope.command.type === 'votes.close' && control.value
    ? (() => {
        const { voteId, round } = envelope.command
        const targetVote = control.value.votes.find(v => v.id === voteId)
        const tally = targetVote?.active?.round === round
          ? targetVote.active.tally
          : targetVote?.rounds.find(r => r.round === round)?.tally
        return tally ? { ...tally } : null
      })()
    : null
  commandBusy.value = true
  resetNotice()
  try {
    const { snapshot: confirmed } = await request<{ snapshot: Snapshot }>(
      `${meetingPath(active.meetingId)}/commands`, 'POST', envelope,
    )
    if ((control.value ?? voter.value)?.grantId !== active.grantId) return null
    applySnapshot(confirmed)
    pendingCommand.value = null
    if (envelope.command.type === 'seats.replace') message.value = '席位名单已保存。'
    if (envelope.command.type === 'seats.rename') message.value = '席位名称已更新，已加入终端保持有效。'
    if (envelope.command.type === 'projection.publish' || envelope.command.type === 'projection.publish-vote'
      || envelope.command.type === 'projection.publish-file') message.value = '已发布到投影。'
    if (envelope.command.type === 'projection.clear') message.value = '已清空现场投影。'
    if (envelope.command.type === 'meeting.reopen') message.value = '会议已重新开放。'
    if (envelope.command.type === 'votes.close' && closingTally && (confirmed.role === 'owner' || confirmed.role === 'editor')) {
      const { voteId, round } = envelope.command
      const closedVote = confirmed.votes.find(v => v.id === voteId)
      const nextTally = closedVote?.rounds.find(r => r.round === round)?.tally
      if (nextTally && (
        nextTally.yes !== closingTally.yes
        || nextTally.no !== closingTally.no
        || nextTally.abstain !== closingTally.abstain
        || nextTally.pending !== closingTally.pending
      )) {
        message.value = '本轮已结束（封票前已计入最新抵达的选票）'
      }
    }
    return confirmed.role === 'owner' || confirmed.role === 'editor' ? confirmed : null
  } catch (error) {
    if ((control.value ?? voter.value)?.grantId !== active.grantId) return null
    const unresolved = !(error instanceof ApiError) || error.status >= 500
    pendingCommand.value = unresolved ? envelope : null
    if (error instanceof ApiError && ['STALE_REVISION', 'STALE_BALLOT', 'STALE_ROSTER'].includes(error.code ?? '')) {
      void resyncMeeting(active.meetingId, active.grantId)
    }
    report(error, unresolved ? '未收到指令确认。连接恢复后可用同一指令重试。' : '服务器未接受这条指令。')
    return null
  } finally {
    commandBusy.value = false
  }
}

function changeLifecycle() {
  if (!isOwner.value || !canSend.value) return
  if (archivedAt.value) {
    if (window.confirm('重新开放后，已授权的设备可以继续操作。确认重新开放？')) {
      void sendCommand({ type: 'meeting.reopen' })
    }
  } else if (!openVotes.value.length) {
    const retentionDays = capabilities.value.retention?.archivedDays
    const archivePrompt = retentionDays
      ? `封存会暂停计时并撤销未使用的邀请。已发布的画面仍可查看，封存满 ${retentionDays} 天后将自动清理。确认封存？`
      : '封存会暂停计时并撤销未使用的邀请。已发布的画面仍可查看。确认封存？'
    if (window.confirm(archivePrompt)) {
      void sendCommand({ type: 'meeting.archive' })
    }
  }
}

async function deleteCurrentMeeting() {
  const active = control.value
  if (!active || !isOwner.value || !canAdmin.value) return
  if (deleteConfirmInput.value.trim() !== active.title) return
  resetNotice()
  adminBusy.value = true
  try {
    await request(meetingPath(active.meetingId), 'DELETE')
    returnHome()
    message.value = '会议已永久删除。'
  } catch (error) {
    report(error, '删除会议失败，请稍后重试。')
  } finally {
    adminBusy.value = false
  }
}

function submitBallot(ballot: Ballot) {
  const active = voter.value?.activeBallot
  if (active) void sendCommand({ type: 'votes.cast', voteId: active.voteId, round: active.round, ballot })
}

async function loadAccess(): Promise<boolean> {
  const active = control.value
  if (!active || !isOwner.value || !connected.value) return false
  const requestNumber = ++accessLoad
  const stillCurrent = () => requestNumber === accessLoad && control.value?.grantId === active.grantId
  loadingAccess.value = true
  const path = meetingPath(active.meetingId)
  try {
    const [joined, unused] = await Promise.all([
      request<{ devices: Device[] }>(`${path}/devices`),
      active.archivedAt
        ? Promise.resolve<{ invites: InvitationDetails[] }>({ invites: [] })
        : request<{ invites: InvitationDetails[] }>(`${path}/invites`),
    ])
    if (!stillCurrent()) return false
    devices.value = joined.devices
    invites.value = unused.invites
    if (invitation.value && !unused.invites.some(({ id }) => id === invitation.value?.id)) invitation.value = null
    return true
  } catch (error) {
    if (stillCurrent()) report(error, '暂时无法更新设备与邀请。')
    return false
  } finally {
    if (stillCurrent()) loadingAccess.value = false
  }
}

async function createInvite(input: InvitationRequest) {
  await updateInvite('create', input)
}

async function createBatchInvites(input: BatchInviteRequest) {
  if (!canInvite.value) return
  const grantId = control.value!.grantId
  resetNotice()
  adminBusy.value = true
  let submitted = false
  try {
    if (!await loadAccess()) return
    const active = control.value
    if (!active || active.grantId !== grantId || !isOwner.value || !connected.value || active.archivedAt) return
    const joinedSeatIds = new Set(devices.value.filter(d => d.role === 'voter' && d.seatId).map(d => d.seatId!))
    const joinedSeatNames = new Set(devices.value.filter(d => d.role === 'voter' && d.seat).map(d => d.seat!))
    const targetSeats = active.seats.filter((seat) => {
      if (input.scope === 'present' && !isPresentStatus(seat.status)) return false
      if (input.scope === 'selected' && !input.seatIds?.includes(seat.id)) return false
      if (input.skipJoined !== false && (joinedSeatIds.has(seat.id) || joinedSeatNames.has(seat.name))) return false
      return true
    })
    const targetSeatIds = new Set(targetSeats.map(seat => seat.id))
    const targetSeatNames = new Set(targetSeats.map(seat => seat.name))
    const hasOverwrittenInvites = invites.value.some((item) => item.role === 'voter' && (
      (item.seatId && targetSeatIds.has(item.seatId)) || targetSeatNames.has(item.seat)
    ))
    if (hasOverwrittenInvites && !window.confirm('部分目标席位存在未使用的邀请，批量生成将覆盖并使旧邀请失效，确认继续？')) {
      return
    }
    const path = `${meetingPath(active.meetingId)}/invites/batch`
    accessLoad += 1
    submitted = true
    const result = await request<BatchInviteResult>(path, 'POST', input)
    if (control.value?.grantId !== grantId) return
    batchInvitations.value = result
    invitation.value = null
    if (!result.invitations.length) {
      message.value = result.skippedJoined ? `没有需要新发邀请的席位（已跳过 ${result.skippedJoined} 个已入场席位）。` : '没有符合条件的席位。'
    } else {
      message.value = result.skippedJoined
        ? `已生成 ${result.invitations.length} 条独立席位邀请（跳过 ${result.skippedJoined} 个已入场席位）。`
        : `已生成 ${result.invitations.length} 条独立席位邀请。`
    }
  } catch (error) {
    if (control.value?.grantId === grantId) report(error, '批量生成席位邀请失败，请查看邀请列表。')
  } finally {
    adminBusy.value = false
    if (submitted && control.value?.grantId === grantId) void loadAccess()
  }
}

function batchInviteText(result: BatchInviteResult) {
  return result.invitations.map(item => `${item.role === 'voter' ? item.seat : roles[item.role]}\t${formatInviteUrl(item.token)}`).join('\n')
}

function downloadBatchInvites(result: BatchInviteResult) {
  const contents = `Console Lite 逐席独立邀请清单\n\n${batchInviteText(result)}\n`
  const url = URL.createObjectURL(new Blob([contents], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'console-lite-seat-invites.txt'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function downloadPrintablePasses(items: Invitation[], filename = 'console-lite-seat-passes.html') {
  const activeTitle = control.value?.title || 'Console Lite'
  const html = seatInvitePrintHtml(
    activeTitle,
    items.map((item) => ({
      seat: item.role === 'voter' ? item.seat : roles[item.role],
      url: formatInviteUrl(item.token),
      expiresAt: item.expiresAt,
    })),
  )
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  message.value = '已下载可打印席位入场单 (HTML)，打开后按 Ctrl+P / ⌘P 即可按 A4 裁切打印。'
}

function toggleBatchQr(id: string) {
  expandedBatchQrId.value = expandedBatchQrId.value === id ? '' : id
}

async function updateInvite(action: 'create' | 'reissue' | 'revoke', input: InvitationRequest | InvitationDetails) {
  if (!canInvite.value) return
  const active = control.value!
  const path = `${meetingPath(active.meetingId)}/invites`
  resetNotice()
  adminBusy.value = true
  accessLoad += 1
  try {
    if (action === 'create') {
      const issued = await request<Invitation>(path, 'POST', input)
      if (control.value?.grantId === active.grantId) invitation.value = issued
    } else if ('id' in input) {
      const target = `${path}/${encodeURIComponent(input.id)}`
      if (action === 'reissue') {
        const issued = await request<Invitation>(`${target}/reissue`, 'POST')
        if (control.value?.grantId !== active.grantId) return
        invitation.value = issued
        message.value = '新邀请已生成，旧链接已失效。'
      } else {
        await request(target, 'DELETE')
        if (control.value?.grantId !== active.grantId) return
        if (invitation.value?.id === input.id) invitation.value = null
        message.value = '已撤销未使用的邀请。'
      }
    }
  } catch (error) {
    if (control.value?.grantId === active.grantId) report(error, '未收到操作确认，请查看邀请列表。')
  } finally {
    adminBusy.value = false
    if (control.value?.grantId === active.grantId) {
      confirmInviteRevoke.value = ''
      void loadAccess()
    }
  }
}

function openVenueProjector() {
  if (venueClient && invitation.value?.role === 'projector') window.open(invitationUrl.value, 'console-lite-projector')
}

async function revokeDevice(device: Device) {
  if (!canAdmin.value || device.current) return
  const active = control.value!
  resetNotice()
  adminBusy.value = true
  try {
    await request(`${meetingPath(active.meetingId)}/devices/${encodeURIComponent(device.id)}`, 'DELETE')
    if (control.value?.grantId !== active.grantId) return
    devices.value = devices.value.filter(item => item.id !== device.id)
    message.value = '已撤销该设备的访问权限。'
  } catch (error) {
    if (control.value?.grantId === active.grantId) report(error, '未收到撤销确认，请查看设备列表。')
  } finally {
    if (control.value?.grantId === active.grantId) {
      confirmRevoke.value = ''
      void loadAccess()
    }
    adminBusy.value = false
  }
}

async function copy(value: string, label: string) {
  resetNotice()
  try {
    await navigator.clipboard.writeText(value)
    message.value = `已复制${label}。`
  } catch {
    problem.value = '浏览器禁止了自动复制。请选择内容手动复制。'
  }
}

function downloadRecovery() {
  const contents = `Console Lite 会议恢复凭据\n会议 ID：${meetingId.value}\n恢复密钥：${recoveryKey.value}\n`
  const url = URL.createObjectURL(new Blob([contents], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'console-lite-recovery.txt'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function dateTime(timestamp: number) {
  return new Date(timestamp).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
}

const CLOCK_SMOOTH_INTERVAL_MS = 100
const CLOCK_BOUNDARY_BUFFER_MS = 8

function clearClockTimer() {
  if (clockTimer !== undefined) {
    window.clearTimeout(clockTimer)
    clockTimer = undefined
  }
}

function collectClockDelay(displayedNow: number, liveNow: number): number | null {
  if (typeof document !== 'undefined' && document.hidden) return null
  const current = snapshot.value
  if (!current) return null

  const viewingProjection = current.role === 'projector' || revokedProjector.value
    || ((current.role === 'owner' || current.role === 'editor') && activeSection.value === 'projection')

  const nextTransitions: number[] = []
  let smooth = false

  const pushDeadline = (deadlineMs: number | null | undefined) => {
    if (typeof deadlineMs !== 'number' || deadlineMs <= displayedNow) return
    const rem = deadlineMs - liveNow
    if (rem <= 0) {
      nextTransitions.push(0)
      return
    }
    const mod = rem % 1000
    nextTransitions.push((mod === 0 ? 1000 : mod) + CLOCK_BOUNDARY_BUFFER_MS)
  }

  const pushSpeechClock = (deadlineMs: number | null, stopAt: number) => {
    if (deadlineMs === null || stopAt <= displayedNow) return
    const stopRem = stopAt - liveNow
    if (stopRem <= 0) {
      nextTransitions.push(0)
      return
    }
    const clockRem = deadlineMs - liveNow
    const mod = clockRem % 1000
    const nextSecond = clockRem <= 0 ? 0 : (mod === 0 ? 1000 : mod)
    nextTransitions.push(Math.min(nextSecond, stopRem) + CLOCK_BOUNDARY_BUFFER_MS)
  }

  const pushSpeech = (speech: { current: { deadlineMs: number | null }; total: { deadlineMs: number | null } }) => {
    const cur = speech.current.deadlineMs
    const tot = speech.total.deadlineMs
    if (cur === null && tot === null) return
    const stopAt = Math.min(cur ?? Infinity, tot ?? Infinity)
    if (stopAt <= displayedNow) return
    pushSpeechClock(cur, stopAt)
    pushSpeechClock(tot, stopAt)
  }

  if (viewingProjection) {
    const pubDeadline = current.published?.deadlineMs
    if (typeof pubDeadline === 'number' && pubDeadline > displayedNow) {
      smooth = true
      const rem = pubDeadline - liveNow
      nextTransitions.push(rem <= 0 ? 0 : Math.min(CLOCK_SMOOTH_INTERVAL_MS, rem + CLOCK_BOUNDARY_BUFFER_MS))
    }
    if (current.publishedSpeakerList) {
      pushSpeech(current.publishedSpeakerList.speech)
    }
  } else if (current.role === 'owner' || current.role === 'editor') {
    const section = activeSection.value
    if (section === 'home' || section === 'timer') {
      for (const timer of current.timers) {
        pushDeadline(timer.deadlineMs)
      }
    }
    if (section === 'home' || section === 'speakers') {
      for (const list of current.speakerLists) {
        pushSpeech(list.speech)
      }
    }
  }

  if (!nextTransitions.length) return null
  const delay = Math.min(...nextTransitions)
  return smooth ? Math.min(delay, CLOCK_SMOOTH_INTERVAL_MS) : delay
}

function scheduleClockTick() {
  clearClockTimer()
  const perfNow = performance.now()
  const displayedNow = serverAtSample + clock.value - sampledAt
  const liveNow = serverAtSample + perfNow - sampledAt
  const delay = collectClockDelay(displayedNow, liveNow)
  if (delay === null) return
  clockTimer = window.setTimeout(() => {
    clockTimer = undefined
    clock.value = performance.now()
    scheduleClockTick()
  }, Math.max(0, Math.ceil(delay)))
}

function syncClockNow() {
  clock.value = performance.now()
  scheduleClockTick()
}

function onVisibilityChange() {
  if (document.hidden) {
    clearClockTimer()
    return
  }
  syncClockNow()
  if (activeSection.value === 'devices' && !adminBusy.value && !loadingAccess.value && isOwner.value && connected.value) {
    void loadAccess()
  }
}

onMounted(() => {
  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)
  document.addEventListener('visibilitychange', onVisibilityChange)
  void loadCapabilities().then((caps) => { capabilities.value = caps })
  if (meetingId.value && navigator.onLine !== false) connect(meetingId.value)
  syncClockNow()
  deviceInterval = window.setInterval(() => {
    if (
      activeSection.value === 'devices'
      && !adminBusy.value
      && !document.hidden
      && !loadingAccess.value
      && isOwner.value
      && connected.value
    ) {
      void loadAccess()
    }
  }, 7000)
})

watch(activeSection, section => {
  syncClockNow()
  if (section === 'devices') void loadAccess()
  if (section !== 'record') {
    confirmDeleteMeeting.value = false
    deleteConfirmInput.value = ''
  }
})

watch(archivedAt, value => {
  if (!value) return
  invitation.value = null
  batchInvitations.value = null
  invites.value = []
  confirmInviteRevoke.value = ''
  accessLoad += 1
  loadingAccess.value = false
})

watch(() => control.value?.rosterRevision, () => {
  if (activeSection.value === 'devices' && !adminBusy.value) void loadAccess()
})

watch(() => control.value?.files, files => {
  if (activeFileId.value && !files?.some(item => item.id === activeFileId.value)) {
    activeFileId.value = ''
  }
})

watch(() => control.value?.speakerLists, lists => {
  if (activeSpeakerListId.value && !lists?.some(item => item.id === activeSpeakerListId.value)) {
    activeSpeakerListId.value = ''
  }
})

onUnmounted(() => {
  stopStream()
  legacyController?.abort()
  legacyController = null
  window.removeEventListener('online', onOnline)
  window.removeEventListener('offline', onOffline)
  window.removeEventListener('pagehide', onPageHide)
  window.removeEventListener('pageshow', onPageShow)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  clearClockTimer()
  window.clearInterval(deviceInterval)
})
</script>

<template>
  <VoterView v-if="voter" :state="voter" :connected="connected" :enabled="canCommand"
    :pending="Boolean(pendingCommand)" :problem="problem" @vote="submitBallot" @retry="sendCommand()"
    @cancel="pendingCommand = null; resetNotice()" @leave="returnHome" />
  <main v-else-if="projector" class="projector">
    <ProjectedContent :meeting-id="snapshot?.meetingId" :committee="snapshot?.title" :timer="published"
      :speaker-list="publishedSpeakerList" :vote="publishedVote" :file="publishedFile" :now="serverNow" :attendance="snapshot?.attendance"
      :status="connected ? undefined : revokedProjector ? '设备访问权限已撤销'
        : snapshot ? '连接中断 · 显示上次确认画面' : '正在等待会议连接'">
      <template v-if="revokedProjector" #status-action>
        <button class="button button--quiet" @click="returnHome">返回首页</button>
      </template>
    </ProjectedContent>
  </main>

  <div v-else class="application">
    <main v-if="control" class="workspace">
      <div class="workspace-heading" :class="{ 'workspace-heading--compact': activeSection !== 'home' }">
        <h1 v-if="activeSection === 'home'" class="view-title">{{ control.title }}</h1>
        <div class="topbar-tools">
          <span>{{ roles[control.role] }}</span>
          <span class="status" :data-online="connected" role="status">{{ connected ? '已同步' : '连接中断' }}</span>
          <button v-if="isOwner" class="button button--quiet" :aria-pressed="activeSection === 'record'"
            @click="activeSection = activeSection === 'record' ? 'home' : 'record'">会议记录</button>
          <button class="button button--quiet" @click="returnHome">委员会入口</button>
        </div>
      </div>

      <section v-if="isOwner && recoveryKey" class="recovery" aria-labelledby="recovery-title">
        <div>
          <component :is="activeSection === 'home' ? 'h2' : 'p'" id="recovery-title" class="recovery-title">保存恢复密钥</component>
          <p>新设备可用委员会 ID 和此密钥恢复管理。关闭前请妥善保存。</p>
        </div>
        <div class="meeting-id">
          <span>委员会 ID</span>
          <code>{{ meetingId }}</code>
          <button class="button button--quiet" @click="copy(meetingId, '委员会 ID')">复制</button>
        </div>
        <input class="secret" aria-label="恢复密钥" readonly :value="recoveryKey" @focus="($event.target as HTMLInputElement).select()">
        <div class="actions">
          <button class="button" @click="copy(recoveryKey, '恢复密钥')">复制密钥</button>
          <button class="button" @click="downloadRecovery">下载恢复凭据</button>
          <button class="button button--primary" @click="recoveryKey = ''">已保存</button>
        </div>
      </section>
      <div class="notices" aria-live="polite">
        <p v-if="!connected" class="notice notice--warning">连接中断，正在尝试重新同步。会议操作暂不可用。</p>
        <p v-if="archivedAt" class="notice notice--readonly">已封存 · 当前会议为只读状态</p>
        <p v-if="problem" class="notice notice--warning">{{ problem }}</p>
        <p v-if="message" class="notice">{{ message }}</p>
        <div v-if="pendingCommand" class="actions retry">
          <button class="button" :disabled="!connected || commandBusy" @click="sendCommand()">重试指令</button>
          <button class="button button--quiet" @click="pendingCommand = null; resetNotice()">关闭提示</button>
        </div>
      </div>

      <div v-if="activeSection === 'home'" class="view-section home-view">
        <section>
          <h2><button class="summary-heading" @click="activeSection = 'speakers'; activeSpeakerListId = ''">活跃发言名单</button></h2>
          <template v-if="activeSpeakerLists.length">
            <button v-for="item in activeSpeakerLists" :key="item.id" class="legacy-row summary-row legacy-row--active"
              @click="activeSpeakerListId = item.id; activeSection = 'speakers'">
              <span>{{ item.name }}</span>
              <span v-if="item.entries[item.currentIndex]" class="queue-member-state">{{ item.entries[item.currentIndex] }}</span>
              <span class="home-speech-time">
                {{ formatClock(speechState(item.speech, serverNow).currentMs) }}
                <template v-if="item.speech.total.durationMs > 0">
                  / {{ formatClock(speechState(item.speech, serverNow).totalMs ?? 0) }}
                </template>
              </span>
            </button>
          </template>
          <p v-else class="hint">无活跃发言名单</p>
        </section>
        <section>
          <h2><button class="summary-heading" @click="activeSection = 'timer'">活跃计时器</button></h2>
          <template v-if="activeTimers.length">
            <button v-for="timer in activeTimers" :key="timer.id" class="legacy-row summary-row legacy-row--active" @click="activeSection = 'timer'">
              <TimerFace :timer="timer" :now="serverNow" />
            </button>
          </template>
          <p v-else class="hint">无活跃计时器</p>
        </section>
        <section>
          <h2><button class="summary-heading" @click="activeSection = 'votes'; activeVoteId = ''">活跃投票</button></h2>
          <template v-if="openVotes.length">
            <button v-for="vote in openVotes" :key="vote.id" class="legacy-row summary-row legacy-row--active"
              @click="activeVoteId = vote.id; activeSection = 'votes'">
              <span>{{ vote.title }}</span>
              <VoteTally v-if="vote.active" :result="vote.active" />
            </button>
          </template>
          <p v-else class="hint">无活跃投票</p>
        </section>
      </div>

      <TimersView v-else-if="activeSection === 'timer'" :timers="control.timers" :published="published"
        :now="serverNow" :enabled="canCommand" :connected="connected" :submit="sendCommand" />

      <SeatsView v-else-if="activeSection === 'seats'" :key="control.grantId" :enabled="canCommand"
        :seats="control.seats" :roster-revision="control.rosterRevision" :submit="sendCommand" />
      <SpeakersView v-else-if="activeSection === 'speakers'" v-model:active-id="activeSpeakerListId"
        :enabled="canCommand" :seats="control.seats ?? []" :lists="control.speakerLists"
        :published-list-id="publishedSpeakerList?.id" :published-list="publishedSpeakerList" :now="serverNow" :submit="sendCommand" />
      <FilesView v-else-if="activeSection === 'files'" v-model:active-id="activeFileId"
        :meeting-id="control.meetingId" :files="control.files" :published-file="publishedFile"
        :enabled="canCommand" :connected="connected" :submit="sendCommand" :on-uploaded="applySnapshot" />
      <VotesView v-else-if="activeSection === 'votes'" v-model:active-id="activeVoteId" :meeting-id="control.meetingId"
        :votes="control.votes" :published="publishedVote" :enabled="canCommand" :connected="connected" :submit="sendCommand" />

      <section v-else-if="activeSection === 'record' && isOwner" class="view-section meeting-record" aria-labelledby="record-title">
        <div class="section-heading record-heading">
          <div>
            <h1 id="record-title" class="view-title">会议记录</h1>
            <p class="hint">{{ archivedAt ? '封存于 ' + dateTime(archivedAt) : '会议开放中' }}</p>
          </div>
          <button class="button record-action" :disabled="!canSend || (!archivedAt && !!openVotes.length)" @click="changeLifecycle">
            {{ archivedAt ? '重新开放' : '封存会议' }}
          </button>
        </div>
        <p v-if="openVotes.length" class="hint">请先结束进行中的表决，再封存会议。</p>
        <p v-if="retentionNotice" class="hint">{{ retentionNotice }}</p>
        <ul class="legacy-list record-exports" aria-label="可导出的会议记录">
          <li class="legacy-row">
            <div><strong>完整记录</strong><p class="hint">出席、发言名单和已结束的表决</p></div>
            <RecordDownload v-if="connected" :path="`${meetingPath(control.meetingId)}/record/meeting.html`" label="下载 HTML" />
          </li>
          <li class="legacy-row">
            <div><strong>逐席表决</strong><p class="hint">{{ closedRounds ? closedRounds + ' 轮已结束' : '暂无已结束的表决' }}</p></div>
            <RecordDownload v-if="connected && closedRounds" :path="`${meetingPath(control.meetingId)}/record/ballots.csv`" label="下载 CSV" />
          </li>
          <li class="legacy-row">
            <div><strong>整场备份</strong><p class="hint">不含密钥的完整 JSON 状态快照</p></div>
            <RecordDownload v-if="connected" :path="`${meetingPath(control.meetingId)}/record/backup.json`" label="下载 JSON" />
          </li>
          <li class="legacy-row">
            <div><strong>永久删除会议</strong><p class="hint">清除本场会议的全部数据、授权与资料，无法恢复</p></div>
            <button class="button button--danger" type="button" :disabled="!canAdmin || confirmDeleteMeeting"
              @click="confirmDeleteMeeting = true; deleteConfirmInput = ''">永久删除会议</button>
          </li>
        </ul>
        <form v-if="confirmDeleteMeeting" class="roster-form" aria-label="确认永久删除会议" @submit.prevent="deleteCurrentMeeting">
          <label>请输入委员会名称「{{ control.title }}」以确认永久删除
            <input v-model="deleteConfirmInput" :placeholder="control.title" autocomplete="off" :disabled="!canAdmin">
          </label>
          <div class="actions">
            <button class="button button--danger" type="submit"
              :disabled="!canAdmin || deleteConfirmInput.trim() !== control.title">确认永久删除</button>
            <button class="button button--quiet" type="button" :disabled="adminBusy"
              @click="confirmDeleteMeeting = false; deleteConfirmInput = ''">取消</button>
          </div>
        </form>
      </section>

      <section v-else-if="activeSection === 'projection'" class="view-section" aria-labelledby="projection-title">
        <div class="section-heading">
          <h1 id="projection-title" class="view-title">现场投影</h1>
          <button class="button" :disabled="!canCommand || (!published && !publishedSpeakerList && !publishedVote && !publishedFile)" @click="sendCommand({ type: 'projection.clear' })">
            <span class="material-icons" aria-hidden="true">layers_clear</span> 清空投影
          </button>
        </div>
        <div class="projection-preview" aria-label="现场投影预览">
          <ProjectedContent :meeting-id="control.meetingId" :committee="control.title" :timer="published"
            :speaker-list="publishedSpeakerList" :vote="publishedVote" :file="publishedFile"
            :now="serverNow" :attendance="snapshot?.attendance" />
        </div>
      </section>

      <section v-else-if="activeSection === 'devices' && isOwner" class="view-section devices" aria-labelledby="devices-title">
        <div class="section-heading access-toolbar">
          <h1 id="devices-title" class="view-title">设备与权限</h1>
          <div class="actions">
            <button class="button" :disabled="!canInvite" @click="createInvite({ role: 'editor' })">创建编辑邀请</button>
            <button class="button" :disabled="!canInvite" @click="createInvite({ role: 'projector' })">创建投影邀请</button>
          </div>
        </div>
        <form v-if="control.seats.length" class="seat-invite-form"
          @submit.prevent="createInvite({ role: 'voter', seatId: inviteSeat })">
          <label for="invite-seat">席位终端</label>
          <select id="invite-seat" v-model="inviteSeat" :disabled="!canInvite">
            <option value="" disabled>选择席位</option>
            <option v-for="seat in control.seats" :key="seat.id" :value="seat.id">{{ seat.name }}</option>
          </select>
          <button class="button" type="submit" :disabled="!canInvite || !control.seats.some(seat => seat.id === inviteSeat)">创建席位邀请</button>
          <button class="button" type="button" :disabled="!canInvite || !control.seats.some(seat => isPresentStatus(seat.status))"
            @click="createBatchInvites({ scope: 'present', skipJoined: true })">批量生成出席席位邀请</button>
          <button class="button button--quiet" type="button" :disabled="!canInvite"
            @click="createBatchInvites({ scope: 'all', skipJoined: true })">批量生成全部未入场邀请</button>
        </form>
        <div v-if="batchInvitations && batchInvitations.invitations.length" class="batch-invitations" aria-label="批量席位邀请清单">
          <div class="section-heading">
            <p class="hint">已生成 {{ batchInvitations.invitations.length }} 条逐席独立邀请<template v-if="batchInvitations.skippedJoined">（跳过 {{ batchInvitations.skippedJoined }} 个已入场席位）</template></p>
            <div class="actions">
              <button class="button button--primary" type="button" @click="downloadPrintablePasses(batchInvitations.invitations)">下载打印入场单 (HTML)</button>
              <button class="button" type="button" @click="copy(batchInviteText(batchInvitations), '邀请清单')">复制全部清单</button>
              <button class="button" type="button" @click="downloadBatchInvites(batchInvitations)">下载文本清单</button>
              <button class="button button--quiet" type="button" @click="batchInvitations = null; expandedBatchQrId = ''">关闭</button>
            </div>
          </div>
          <ul class="legacy-list batch-invite-list">
            <li v-for="item in batchInvitations.invitations" :key="item.id" class="legacy-row batch-invite-row">
              <strong>{{ item.role === 'voter' ? item.seat : roles[item.role] }}</strong>
              <input class="secret" readonly :aria-label="`${item.role === 'voter' ? item.seat : roles[item.role]} 邀请链接`"
                :value="formatInviteUrl(item.token)" @focus="($event.target as HTMLInputElement).select()">
              <button class="button button--quiet" type="button" :aria-expanded="expandedBatchQrId === item.id"
                @click="toggleBatchQr(item.id)">{{ expandedBatchQrId === item.id ? '收起码' : '二维码' }}</button>
              <button class="button button--quiet" type="button"
                @click="copy(formatInviteUrl(item.token), (item.role === 'voter' ? item.seat : roles[item.role]) + '邀请链接')">复制</button>
              <div v-if="expandedBatchQrId === item.id" class="batch-invite-qr">
                <QrCode :value="formatInviteUrl(item.token)" :size="136" :label="`${item.role === 'voter' ? item.seat : roles[item.role]} 入场二维码`" />
                <span class="hint">扫码直接加入（仅限一次）</span>
              </div>
            </li>
          </ul>
        </div>
        <div v-if="invitation" class="invitation">
          <div class="invite-qr-wrap">
            <QrCode :value="invitationUrl" :size="112" :label="`${invitation.role === 'voter' ? invitation.seat : roles[invitation.role]} 入场二维码`" />
          </div>
          <div class="invite-details">
            <div class="invite-link">
              <label for="invite-url">{{ roles[invitation.role] }}邀请链接</label>
              <input id="invite-url" class="secret" readonly :value="invitationUrl" @focus="($event.target as HTMLInputElement).select()">
            </div>
            <div class="actions">
              <button class="button button--primary" @click="copy(invitationUrl, '邀请链接')">复制链接</button>
              <button class="button" type="button" @click="downloadPrintablePasses([invitation], 'console-lite-invite-pass.html')">下载入场单</button>
              <button v-if="venueClient && invitation.role === 'projector'" class="button" @click="openVenueProjector">打开会场投影</button>
              <button class="button button--quiet" @click="invitation = null">关闭</button>
            </div>
            <p v-if="invitation.role === 'voter'" class="hint">授权席位：{{ invitation.seat }}</p>
            <p class="hint">仅限一次加入，有效期至 {{ dateTime(invitation.expiresAt) }}</p>
          </div>
        </div>
        <div class="access-lists">
          <section aria-labelledby="pending-invites-heading">
            <h2 id="pending-invites-heading" class="access-heading">未使用邀请</h2>
            <ul v-if="invites.length" class="legacy-list invite-list" aria-label="未使用邀请">
              <li v-for="item in invites" :key="item.id" class="legacy-row device-row">
                <div>
                  <strong>{{ item.role === 'voter' ? item.seat : roles[item.role] + '邀请' }}</strong>
                  <small>有效期至 {{ dateTime(item.expiresAt) }}</small>
                </div>
                <div class="actions device-actions">
                  <template v-if="confirmInviteRevoke === item.id">
                    <button class="button button--danger" :disabled="!canAdmin" @click="updateInvite('revoke', item)">确认撤销邀请</button>
                    <button class="button button--quiet" @click="confirmInviteRevoke = ''">取消</button>
                  </template>
                  <template v-else>
                    <button class="button button--quiet" :title="'生成新链接并撤销旧链接'" :disabled="!canAdmin" @click="updateInvite('reissue', item)">换发链接</button>
                    <button class="button button--quiet" :disabled="!canAdmin" @click="confirmInviteRevoke = item.id">撤销邀请</button>
                  </template>
                </div>
              </li>
            </ul>
            <p v-else class="hint">{{ loadingAccess ? '正在更新邀请…' : '没有未使用的邀请。' }}</p>
          </section>
          <section aria-labelledby="joined-devices-heading">
            <h2 id="joined-devices-heading" class="access-heading">已加入设备</h2>
            <ul v-if="devices.length" class="legacy-list device-list" aria-label="已加入设备">
              <li v-for="device in devices" :key="device.id" class="legacy-row device-row" :class="{ 'legacy-row--active': device.current }">
                <div>
                  <strong>{{ device.current ? '当前设备' : device.seat || `设备 ${device.id.slice(-8)}` }}</strong>
                  <small>{{ roles[device.role] }} · {{ dateTime(device.createdAt) }}</small>
                </div>
                <div class="actions device-actions">
                  <template v-if="!device.current && confirmRevoke === device.id">
                    <button class="button button--danger" :disabled="!canAdmin" @click="revokeDevice(device)">确认撤销</button>
                    <button class="button button--quiet" @click="confirmRevoke = ''">取消</button>
                  </template>
                  <button v-else-if="!device.current" class="button button--quiet" :disabled="!canAdmin" @click="confirmRevoke = device.id">撤销访问</button>
                </div>
              </li>
            </ul>
            <p v-else class="hint">{{ loadingAccess ? '正在读取设备列表…' : '等待设备列表同步。' }}</p>
          </section>
        </div>
      </section>
    </main>

    <footer v-if="control" class="action-bar">
      <div class="action-bar-inner">
        <AttendanceStrip :attendance="control.attendance" />
        <nav class="view-nav" aria-label="主席台">
          <button v-for="section in visibleSections" :key="section.id" class="button nav-button" :title="section.label" :aria-pressed="activeSection === section.id"
            @click="activeSection = section.id">
            <span class="material-icons" aria-hidden="true">{{ section.icon }}</span>
            <span class="nav-label">{{ section.label }}</span>
          </button>
        </nav>
      </div>
    </footer>

    <main v-else class="entry">
      <div class="brand">Console Lite</div>
      <section class="entry-panel">
        <template v-if="meetingId">
          <h1>正在连接会议</h1>
          <p>正在检查此设备的会议权限。</p>
          <button class="button button--quiet" @click="returnHome">返回首页</button>
        </template>
        <template v-else-if="inviteToken">
          <h1>接受邀请</h1>
          <p>确认后，将在此设备使用邀请授予的会议权限。</p>
          <p v-if="problem" class="notice notice--warning" role="alert">{{ problem }}</p>
          <div class="actions">
            <button class="button button--primary" :disabled="accessBusy" @click="openMeeting('join')">{{ accessBusy ? '正在加入…' : '确认加入' }}</button>
            <button class="button" :disabled="accessBusy" @click="returnHome">取消</button>
          </div>
        </template>
        <template v-else>
          <h1>委员会</h1>
          <div class="mode-switch mode-switch--three" role="group" aria-label="委员会入口">
            <button class="button" :aria-pressed="mode === 'create'" :disabled="accessBusy" @click="switchEntryMode('create')">
              <span class="material-icons" aria-hidden="true">add</span> 创建委员会
            </button>
            <button class="button" :aria-pressed="mode === 'recover'" :disabled="accessBusy" @click="switchEntryMode('recover')">
              <span class="material-icons" aria-hidden="true">vpn_key</span> 恢复管理
            </button>
            <button class="button" :aria-pressed="mode === 'import'" :disabled="accessBusy" @click="switchEntryMode('import')">
              <span class="material-icons" aria-hidden="true">archive</span> 导入旧版
            </button>
          </div>
          <p v-if="mode === 'recover' && matchingRecovery && !accessBusy" class="notice notice--warning" role="alert">
            未收到恢复确认。请保留此窗口，连接恢复后在五分钟内重试。
          </p>
          <p v-else-if="problem" class="notice notice--warning" role="alert">{{ problem }}</p>
          <p v-else-if="message" class="notice" role="status">{{ message }}</p>
          <form v-if="mode === 'create'" class="entry-form" @submit.prevent="openMeeting('create')">
            <label>委员会名<input v-model="title" required maxlength="120" :disabled="accessBusy"></label>
            <p v-if="retentionNotice" class="hint">{{ retentionNotice }}</p>
            <button class="button button--primary" :disabled="accessBusy || !title.trim()">
              {{ accessBusy ? '正在创建…' : '创建委员会' }} <span class="material-icons" aria-hidden="true">keyboard_arrow_right</span>
            </button>
          </form>
          <form v-else-if="mode === 'recover'" class="entry-form" @submit.prevent="openMeeting('recover')">
            <label>委员会 ID<input v-model="recoveryId" required maxlength="100" autocomplete="off" spellcheck="false" :disabled="accessBusy"></label>
            <label>恢复密钥<input v-model="recoveryInput" type="password" required autocomplete="off" :disabled="accessBusy"></label>
            <p class="hint recovery-impact">恢复会更换密钥，并撤销现有设备和未使用的邀请。请准备重新邀请会场投影和协作设备。</p>
            <button class="button button--primary" :disabled="accessBusy || !recoveryId.trim() || !recoveryInput.trim()">
              {{ accessBusy ? '正在恢复…' : matchingRecovery ? '重试恢复' : '恢复管理' }}
            </button>
          </form>
          <form v-else class="entry-form" @submit.prevent="confirmLegacyImport">
            <p class="hint">选择旧版 Console Lite 导出的 .tar 归档，将完整迁移席位、计时器、发言名单、表决与支持放映的资料。</p>
            <div>
              <button class="button legacy-file-picker" type="button" :disabled="accessBusy || legacyBusy" @click="legacyPicker?.click()">
                <span class="material-icons" aria-hidden="true">folder_open</span>
                <span class="legacy-file-label">{{ legacyBusy ? '正在解析归档…' : legacyFile ? legacyFile.name : '选择旧版 .tar 归档' }}</span>
              </button>
              <input ref="legacyPicker" class="sr-only" type="file" aria-label="选择旧版 TAR 归档"
                accept=".tar,.tgz,.tar.gz,application/x-tar,application/gzip" @change="handleLegacyArchiveSelect">
            </div>
            <label v-if="legacyConferences.length" for="legacy-conference-select">选择要导入的委员会
              <select id="legacy-conference-select" v-model="selectedLegacyId" :disabled="accessBusy">
                <option v-for="conf in legacyConferences" :key="conf.id" :value="conf.id">
                  {{ conf.name }}（{{ conf.seatCount }} 席 · {{ conf.timerCount }} 计时 · {{ conf.speakerListCount }} 名单 · {{ conf.fileCount }} 资料）
                </option>
              </select>
            </label>
            <ul v-if="selectedLegacyConference?.warnings.length" class="hint legacy-warnings" aria-label="导入预检提示">
              <li v-for="(warning, idx) in selectedLegacyConference.warnings" :key="idx">{{ warning }}</li>
            </ul>
            <p v-if="retentionNotice" class="hint">{{ retentionNotice }}</p>
            <p v-if="legacyProgress" class="hint" role="status">{{ legacyProgress }}</p>
            <button class="button button--primary" type="submit" :disabled="accessBusy || legacyBusy || !selectedLegacyId">
              {{ accessBusy ? '正在导入…' : '导入并创建委员会' }} <span class="material-icons" aria-hidden="true">keyboard_arrow_right</span>
            </button>
          </form>
        </template>
      </section>
    </main>
  </div>
</template>
