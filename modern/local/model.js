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

const ATTENDANCE = { pending: '未点名', present: '出席', voting: '出席并投票', absent: '缺席' };
const MAX_TIMER_SECONDS = 24 * 60 * 60 - 1;
const STORAGE_KEY = 'console-lite-local-meeting-v1';
const CHANNEL_KEY = 'console-lite-projector-session';
const MESSAGE_CHANNEL = 'console-lite-stage';

function createClock(duration) {
  return { duration, remainingMs: duration * 1000, deadline: null };
}

function createSpeech(each = 90, total = 0) {
  return { current: createClock(each), total: createClock(total) };
}

function initialMeeting() {
  return {
    version: 3,
    title: '未命名会议',
    subtitle: '',
    detail: '',
    timer: { label: '发言时间', duration: 90, remainingMs: 90_000, deadline: null },
    speech: createSpeech(),
    currentSpeaker: '',
    speakers: [],
    seats: [],
    votes: [],
    selectedVoteId: null,
  };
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
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function canVote(seat) {
  return seat.status === 'present' || seat.status === 'voting';
}

function attendance(seats) {
  const present = seats.filter(canVote).length;
  return {
    present,
    total: seats.length,
    half: Math.floor(present / 2) + 1,
    twoThirds: Math.ceil(present * 2 / 3),
    twentyPercent: Math.ceil(present / 5),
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

function buildScene(meeting, mode, file) {
  const base = { mode, meeting: meeting.title.trim() || '未命名会议', attendance: attendance(meeting.seats) };
  switch (mode) {
    case 'timer':
      return { ...base, timer: { ...meeting.timer } };
    case 'speakers':
      return {
        ...base, speaker: meeting.currentSpeaker, queue: [...meeting.speakers],
        speech: { current: { ...meeting.speech.current }, total: { ...meeting.speech.total } },
      };
    case 'seats': {
      const tally = { pending: 0, present: 0, voting: 0, absent: 0 };
      for (const seat of meeting.seats) tally[seat.status] += 1;
      return { ...base, tally, records: meeting.seats.map(({ name, status }) => ({ name, status })) };
    }
    case 'vote':
      return buildVoteScene(meeting);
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
  const speech = { current: { ...meeting.speech.current }, total: { ...meeting.speech.total } };
  pauseSpeech(speech, now);
  return { ...meeting, speech, timer: { ...meeting.timer, remainingMs: remainingMs(meeting.timer, now), deadline: null } };
}

function readMeeting(value) {
  const invalid = () => { throw new Error('请选择由 Console Lite 本地版导出的会议文件'); };
  const isText = (item, length) => typeof item === 'string' && item.length <= length;
  const isNumber = (item, min, max) => Number.isSafeInteger(item) && item >= min && item <= max;
  if (![1, 2, 3].includes(value?.version) || !isText(value.title, 100) || !isText(value.subtitle, 120)
      || !isText(value.detail, 180) || !isText(value.currentSpeaker, 100)
      || !Array.isArray(value.speakers) || value.speakers.length > 500
      || !value.speakers.every((name) => isText(name, 100) && name.trim())
      || !Array.isArray(value.seats) || value.seats.length > 500) invalid();

  function readClock(clock, minimum) {
    if (!clock || !isNumber(clock.duration, minimum, MAX_TIMER_SECONDS)
        || !isNumber(clock.remainingMs, 0, clock.duration * 1000)
        || (clock.deadline !== null && !isNumber(clock.deadline, 0, Date.now() + 86_400_000))) invalid();
    const { duration, remainingMs, deadline } = clock;
    return { duration, remainingMs, deadline };
  }
  if (!isText(value.timer?.label, 80)) invalid();
  const timer = { ...readClock(value.timer, 1), label: value.timer.label };
  const speech = value.version === 1
    ? createSpeech()
    : { current: readClock(value.speech?.current, 1), total: readClock(value.speech?.total, 0) };
  settleSpeech(speech);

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
  if (value.version === 3) {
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
    // A legacy meeting had one editable vote table and did not store a sealed round.
    votes = hasBallots || target || title !== '动议表决' ? [{
      id: 'imported-vote', title, rule: target === -1 ? 'legacy-two-thirds' : target > 0 ? 'fixed' : 'none',
      target: target > 0 ? target : null,
      rounds: hasBallots ? [{ kind: 'fresh', closed: false, records }] : [],
    }] : [];
    selectedVoteId = votes[0]?.id ?? null;
  }
  return {
    version: 3,
    title: value.title,
    subtitle: value.subtitle,
    detail: value.detail,
    timer,
    speech,
    currentSpeaker: value.currentSpeaker,
    speakers: [...value.speakers],
    seats,
    votes,
    selectedVoteId,
  };
}

export {
  ATTENDANCE, CHANNEL_KEY, MAX_TIMER_SECONDS, MESSAGE_CHANNEL, MODES, MODE_ICONS, STORAGE_KEY,
  attendance, buildScene, buildVoteScene, canStartSpeech, canVote, createClock, createSpeech, exportMeeting, formatTime,
  freezeScene, initialMeeting, pauseSpeech, readMeeting, remainingMs, settleSpeech, speechStopTime, startSpeech,
};
