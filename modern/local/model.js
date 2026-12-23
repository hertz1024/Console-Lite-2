import { formatClock } from '../common/format.js';
import { ATTENDANCE_LABELS } from '../common/i18n.js';
import { canVoteSeat, computeAttendanceCounts } from '../common/voting.js';
import { readVotes, summarizeVoteRound, VOTES } from './votes.js';

const MODES = {
  cover: '首页',
  seats: '席位',
  speakers: '发言名单',
  timer: '计时器',
  files: '文件',
  vote: '投票',
};
const MODE_ICONS = { cover: 'home', seats: 'event_seat', speakers: 'record_voice_over', timer: 'timer', files: 'folder', vote: 'thumbs_up_down' };

const ATTENDANCE = {
  pending: ATTENDANCE_LABELS.pending,
  present: ATTENDANCE_LABELS.present,
  voting: ATTENDANCE_LABELS.voting,
  absent: ATTENDANCE_LABELS.absent,
};
const MAX_TIMER_SECONDS = 24 * 60 * 60 - 1;
const STORAGE_KEY = 'console-lite-local-meeting-v1';
const CHANNEL_KEY = 'console-lite-projector-session';
const MESSAGE_CHANNEL = 'console-lite-stage';
const DEFAULT_TIMER_ID = 'default-timer';
const DEFAULT_SPEAKER_LIST_ID = 'default-speakers';

function createClock(duration) {
  return { duration, remainingMs: duration * 1000, deadline: null };
}

function createSpeech(each = 90, total = 0) {
  return { current: createClock(each), total: createClock(total) };
}

function createTimerItem(label = '发言时间', duration = 90, id = DEFAULT_TIMER_ID) {
  return { id, label, duration, remainingMs: duration * 1000, deadline: null };
}

function createSpeakerListItem(name = '主发言名单', each = 90, total = 0, id = DEFAULT_SPEAKER_LIST_ID) {
  return { id, name, entries: [], currentIndex: -1, speech: createSpeech(each, total) };
}

function activeTimer(meeting) {
  return meeting.timers?.find(({ id }) => id === meeting.selectedTimerId) ?? meeting.timers?.[0] ?? meeting.timer;
}

function activeSpeakerList(meeting) {
  return meeting.speakerLists?.find(({ id }) => id === meeting.selectedSpeakerListId) ?? meeting.speakerLists?.[0];
}

function syncCompatFields(meeting) {
  const timer = activeTimer(meeting);
  if (timer) {
    meeting.timer = {
      label: timer.label,
      duration: timer.duration,
      remainingMs: timer.remainingMs,
      deadline: timer.deadline,
    };
  }
  const list = activeSpeakerList(meeting);
  if (list) {
    meeting.speech = list.speech;
    meeting.currentSpeaker = list.currentIndex >= 0 && list.currentIndex < list.entries.length
      ? list.entries[list.currentIndex] : '';
    meeting.speakers = list.currentIndex < 0
      ? [...list.entries]
      : list.entries.slice(list.currentIndex + 1);
  }
  return meeting;
}

function initialMeeting() {
  const timer = createTimerItem('发言时间', 90, DEFAULT_TIMER_ID);
  const speakerList = createSpeakerListItem('主发言名单', 90, 0, DEFAULT_SPEAKER_LIST_ID);
  return syncCompatFields({
    version: 4,
    title: '未命名会议',
    subtitle: '',
    detail: '',
    timers: [timer],
    selectedTimerId: timer.id,
    timer: { label: timer.label, duration: timer.duration, remainingMs: timer.remainingMs, deadline: null },
    speakerLists: [speakerList],
    selectedSpeakerListId: speakerList.id,
    speech: speakerList.speech,
    currentSpeaker: '',
    speakers: [],
    seats: [],
    votes: [],
    selectedVoteId: null,
  });
}

function remainingMs(timer, now = Date.now()) {
  return timer.deadline === null ? timer.remainingMs : Math.max(0, timer.deadline - now);
}

function speechStopTime(speech) {
  return Math.min(speech.current.deadline ?? Infinity, speech.total.deadline ?? Infinity);
}

function pauseSpeech(speech, now = Date.now()) {
  const at = Math.min(now, speechStopTime(speech));
  for (const clock of [speech.current, speech.total]) {
    clock.remainingMs = remainingMs(clock, at);
    clock.deadline = null;
  }
}

function canStartSpeech(speech) {
  return speech.current.remainingMs > 0 && (!speech.total.duration || speech.total.remainingMs > 0);
}

function startSpeech(speech, now = Date.now()) {
  if (!canStartSpeech(speech) || speech.current.deadline !== null) return;
  speech.current.deadline = now + speech.current.remainingMs;
  if (speech.total.duration) speech.total.deadline = now + speech.total.remainingMs;
}

function settleSpeech(speech, now = Date.now()) {
  if (speechStopTime(speech) > now) return false;
  pauseSpeech(speech, now);
  return true;
}

function formatTime(ms) {
  return formatClock(ms, 'ceil');
}

function canVote(seat) {
  return canVoteSeat(seat);
}

function attendance(seats) {
  const counts = computeAttendanceCounts(seats);
  return {
    present: counts.presentCount,
    voting: counts.votingCount,
    total: counts.seatCount,
    half: counts.simpleMajority,
    twoThirds: counts.twoThirds,
    twentyPercent: counts.twentyPercent,
  };
}

function buildVoteScene(meeting, voteId = meeting.selectedVoteId, roundNumber) {
  const vote = meeting.votes.find(({ id }) => id === voteId);
  const number = roundNumber ?? vote?.rounds.length;
  const round = vote?.rounds[number - 1];
  if (!round) return null;
  return {
    mode: 'vote', meeting: meeting.title.trim() || '未命名会议', attendance: attendance(meeting.seats),
    voteId, round: number, closed: round.closed, question: vote.title,
    records: round.records.map((record) => ({ ...record })),
    ...summarizeVoteRound(vote, round),
  };
}

function buildScene(meeting, mode, file, options = {}) {
  const base = { mode, meeting: meeting.title.trim() || '未命名会议', attendance: attendance(meeting.seats) };
  switch (mode) {
    case 'timer': {
      const target = (options.timerId
        ? meeting.timers?.find(({ id }) => id === options.timerId)
        : activeTimer(meeting)) ?? meeting.timer;
      if (!target) return null;
      return {
        ...base,
        timerId: target.id ?? DEFAULT_TIMER_ID,
        timer: {
          label: target.label,
          duration: target.duration,
          remainingMs: target.remainingMs,
          deadline: target.deadline,
        },
      };
    }
    case 'speakers': {
      const target = (options.speakerListId
        ? meeting.speakerLists?.find(({ id }) => id === options.speakerListId)
        : activeSpeakerList(meeting));
      if (!target) {
        return {
          ...base,
          speakerListId: DEFAULT_SPEAKER_LIST_ID,
          listName: MODES.speakers,
          spoken: [],
          speaker: meeting.currentSpeaker,
          queue: [...meeting.speakers],
          speech: { current: { ...meeting.speech.current }, total: { ...meeting.speech.total } },
        };
      }
      const isSelected = target.id === meeting.selectedSpeakerListId;
      const sourceSpeech = isSelected && meeting.speech && meeting.speech !== target.speech
        ? meeting.speech : target.speech;
      const speaker = target.currentIndex >= 0 && target.currentIndex < target.entries.length
        ? target.entries[target.currentIndex] : '';
      const spoken = target.currentIndex > 0
        ? target.entries.slice(0, Math.min(target.currentIndex, target.entries.length))
        : [];
      const queue = target.currentIndex < 0
        ? [...target.entries]
        : target.entries.slice(target.currentIndex + 1);
      return {
        ...base,
        speakerListId: target.id,
        listName: target.name,
        spoken,
        speaker,
        queue,
        speech: { current: { ...sourceSpeech.current }, total: { ...sourceSpeech.total } },
      };
    }
    case 'seats': {
      const tally = { pending: 0, present: 0, voting: 0, absent: 0 };
      for (const seat of meeting.seats) tally[seat.status] += 1;
      return { ...base, tally, records: meeting.seats.map(({ name, status }) => ({ name, status })) };
    }
    case 'vote':
      return buildVoteScene(meeting, options.voteId ?? meeting.selectedVoteId, options.round);
    case 'files':
      return { ...base, file: file ?? null };
    default:
      return { ...base, subtitle: meeting.subtitle, detail: meeting.detail };
  }
}

function freezeScene(scene, now = Date.now()) {
  if (scene.mode === 'timer') {
    return { ...scene, timer: { ...scene.timer, remainingMs: remainingMs(scene.timer, now), deadline: null } };
  }
  if (scene.mode === 'speakers' && scene.speech) {
    const speech = { current: { ...scene.speech.current }, total: { ...scene.speech.total } };
    pauseSpeech(speech, now);
    return { ...scene, speech };
  }
  return scene;
}

function exportMeeting(meeting, now = Date.now()) {
  const timers = (meeting.timers?.length ? meeting.timers : [{ id: DEFAULT_TIMER_ID, ...meeting.timer }]).map((item) => ({
    ...item,
    remainingMs: remainingMs(item, now),
    deadline: null,
  }));
  const speakerLists = (meeting.speakerLists?.length
    ? meeting.speakerLists
    : [{
      id: DEFAULT_SPEAKER_LIST_ID,
      name: '主发言名单',
      entries: meeting.currentSpeaker ? [meeting.currentSpeaker, ...meeting.speakers] : [...meeting.speakers],
      currentIndex: meeting.currentSpeaker ? 0 : -1,
      speech: meeting.speech,
    }]).map((list) => {
    const baseSpeech = list.id === meeting.selectedSpeakerListId && meeting.speech && meeting.speech !== list.speech
      ? meeting.speech : list.speech;
    const speech = { current: { ...baseSpeech.current }, total: { ...baseSpeech.total } };
    pauseSpeech(speech, now);
    return { ...list, entries: [...list.entries], speech };
  });
  return syncCompatFields({
    ...meeting,
    version: 4,
    timers,
    selectedTimerId: timers.some(({ id }) => id === meeting.selectedTimerId) ? meeting.selectedTimerId : timers[0].id,
    speakerLists,
    selectedSpeakerListId: speakerLists.some(({ id }) => id === meeting.selectedSpeakerListId)
      ? meeting.selectedSpeakerListId : speakerLists[0].id,
    seats: meeting.seats.map((seat) => ({ ...seat })),
    votes: meeting.votes.map((vote) => ({
      ...vote,
      rounds: vote.rounds.map((round) => ({
        ...round,
        records: round.records.map((record) => ({ ...record })),
      })),
    })),
  });
}

function readMeeting(value) {
  const invalid = () => { throw new Error('请选择由 Console Lite 本地版导出的会议文件'); };
  const isText = (item, length) => typeof item === 'string' && item.length <= length;
  const isNumber = (item, min, max) => Number.isSafeInteger(item) && item >= min && item <= max;
  const isId = (item) => typeof item === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(item);
  if (![1, 2, 3, 4].includes(value?.version) || !isText(value.title, 100) || !isText(value.subtitle, 120)
      || !isText(value.detail, 180)
      || !Array.isArray(value.seats) || value.seats.length > 500) invalid();

  function readClock(clock, minimum) {
    if (!clock || !isNumber(clock.duration, minimum, MAX_TIMER_SECONDS)
        || !isNumber(clock.remainingMs, 0, clock.duration * 1000)
        || (clock.deadline !== null && !isNumber(clock.deadline, 0, Date.now() + 86_400_000))) invalid();
    const { duration, remainingMs: left, deadline } = clock;
    return { duration, remainingMs: left, deadline };
  }

  let timers;
  let selectedTimerId;
  if (value.version === 4 && Array.isArray(value.timers) && value.timers.length > 0) {
    if (value.timers.length > 100) invalid();
    const ids = new Set();
    timers = value.timers.map((item) => {
      if (!item || !isId(item.id) || ids.has(item.id) || !isText(item.label, 80)) invalid();
      ids.add(item.id);
      return { id: item.id, label: item.label, ...readClock(item, 1) };
    });
    selectedTimerId = isId(value.selectedTimerId) && ids.has(value.selectedTimerId) ? value.selectedTimerId : timers[0].id;
  } else {
    if (!isText(value.timer?.label, 80)) invalid();
    const baseTimer = { id: DEFAULT_TIMER_ID, label: value.timer.label, ...readClock(value.timer, 1) };
    timers = [baseTimer];
    selectedTimerId = baseTimer.id;
  }

  let speakerLists;
  let selectedSpeakerListId;
  if (value.version === 4 && Array.isArray(value.speakerLists) && value.speakerLists.length > 0) {
    if (value.speakerLists.length > 50) invalid();
    const ids = new Set();
    speakerLists = value.speakerLists.map((list) => {
      if (!list || !isId(list.id) || ids.has(list.id) || !isText(list.name, 100) || !list.name.trim()
          || !Array.isArray(list.entries) || list.entries.length > 500
          || !list.entries.every((name) => isText(name, 100) && name.trim())
          || !isNumber(list.currentIndex, -1, list.entries.length)) invalid();
      ids.add(list.id);
      const speech = { current: readClock(list.speech?.current, 1), total: readClock(list.speech?.total, 0) };
      settleSpeech(speech);
      return {
        id: list.id,
        name: list.name.trim(),
        entries: list.entries.map((name) => name.trim()),
        currentIndex: list.currentIndex,
        speech,
      };
    });
    selectedSpeakerListId = isId(value.selectedSpeakerListId) && ids.has(value.selectedSpeakerListId)
      ? value.selectedSpeakerListId : speakerLists[0].id;
  } else {
    if (!isText(value.currentSpeaker, 100) || !Array.isArray(value.speakers) || value.speakers.length > 500
        || !value.speakers.every((name) => isText(name, 100) && name.trim())) invalid();
    const speech = value.version === 1
      ? createSpeech()
      : { current: readClock(value.speech?.current, 1), total: readClock(value.speech?.total, 0) };
    settleSpeech(speech);
    const hasCurrent = Boolean(value.currentSpeaker.trim());
    const entries = (hasCurrent ? [value.currentSpeaker.trim(), ...value.speakers.map((s) => s.trim())]
      : value.speakers.map((s) => s.trim())).slice(0, 500);
    speakerLists = [{
      id: DEFAULT_SPEAKER_LIST_ID,
      name: '主发言名单',
      entries,
      currentIndex: hasCurrent ? 0 : -1,
      speech,
    }];
    selectedSpeakerListId = DEFAULT_SPEAKER_LIST_ID;
  }

  const names = new Set();
  const seats = value.seats.map((seat) => {
    if (!isText(seat?.name, 100) || !seat.name.trim() || names.has(seat.name.trim())
        || !Object.hasOwn(ATTENDANCE, seat.status)) invalid();
    const name = seat.name.trim();
    names.add(name);
    return { name, status: seat.status };
  });
  let votes;
  let selectedVoteId;
  if (value.version >= 3) {
    votes = readVotes(value.votes, invalid);
    selectedVoteId = value.selectedVoteId;
    if (selectedVoteId !== null && !votes.some(({ id }) => id === selectedVoteId)) invalid();
  } else {
    const target = value.voteTarget ?? 0;
    if (!isText(value.voteTitle, 120) || !isNumber(target, -1, 500)
        || value.seats.some(({ vote }) => !Object.hasOwn(VOTES, vote))) invalid();
    const title = value.voteTitle.trim() || '动议表决';
    const records = seats.flatMap((seat, index) => canVote(seat)
      ? [{ name: seat.name, status: value.seats[index].vote }] : []);
    const hasBallots = records.some(({ status }) => status !== 'pending');
    votes = hasBallots || target || title !== '动议表决' ? [{
      id: 'imported-vote', title, rule: target === -1 ? 'legacy-two-thirds' : target > 0 ? 'fixed' : 'none',
      target: target > 0 ? target : null,
      rounds: hasBallots ? [{ kind: 'fresh', closed: false, records }] : [],
    }] : [];
    selectedVoteId = votes[0]?.id ?? null;
  }
  return syncCompatFields({
    version: 4,
    title: value.title,
    subtitle: value.subtitle,
    detail: value.detail,
    timers,
    selectedTimerId,
    speakerLists,
    selectedSpeakerListId,
    seats,
    votes,
    selectedVoteId,
  });
}

export {
  ATTENDANCE, CHANNEL_KEY, DEFAULT_SPEAKER_LIST_ID, DEFAULT_TIMER_ID, MAX_TIMER_SECONDS, MESSAGE_CHANNEL, MODES, MODE_ICONS, STORAGE_KEY,
  activeSpeakerList, activeTimer, attendance, buildScene, buildVoteScene, canStartSpeech, canVote, createClock, createSpeakerListItem,
  createSpeech, createTimerItem, exportMeeting, formatTime, freezeScene, initialMeeting, pauseSpeech, readMeeting, remainingMs,
  settleSpeech, speechStopTime, startSpeech, syncCompatFields,
};
