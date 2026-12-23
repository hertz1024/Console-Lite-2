import {
  ATTENDANCE, CHANNEL_KEY, MAX_TIMER_SECONDS, MESSAGE_CHANNEL, MODES, MODE_ICONS, STORAGE_KEY,
  activeSpeakerList, activeTimer, attendance, buildScene, buildVoteScene, canStartSpeech, canVote,
  createClock, createSpeakerListItem, createSpeech, createTimerItem, exportMeeting, formatTime,
  freezeScene, initialMeeting, pauseSpeech, readMeeting, remainingMs, settleSpeech, speechStopTime,
  startSpeech, syncCompatFields,
} from './model.js';
import { clearPdfPageCache, openPdf, renderPdfPage } from './pdf.js';
import { startVoteRound, summarizeVoteRound, VOTES, VOTE_RULES } from './votes.js';
import { createPinyinTrie, resolvePinyinAC, sortSeatNamesByPinyin } from '../common/pinyin.js';
import { decodeMarkdownBytes, isValidMarkdownBytes, renderSafeMarkdown } from '../common/markdown.js';
import { parseDurationInput } from '../common/format.js';
import { ballotCsv, buildLocalMeetingRecord, buildLocalRecordedRound, meetingRecordHtml } from '../common/records.js';

const byId = (id) => document.getElementById(id);
const desktop = window.consoleLite;
if (desktop) document.body.dataset.desktop = '';
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 10 * 1024 * 1024;
const MAX_IMPORT_JSON_BYTES = 16 * 1024 * 1024;

function matchesMagic(bytes, declaredType, kind) {
  if (kind === 'pdf') {
    if (bytes.length < 7) return false;
    const head = String.fromCharCode(...bytes.subarray(0, 8));
    return /^%PDF-[12]\.\d/.test(head);
  }
  if (kind === 'markdown') {
    return isValidMarkdownBytes(bytes);
  }
  if (declaredType === 'image/png') {
    return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (declaredType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (declaredType === 'image/gif') {
    if (bytes.length < 6) return false;
    const head = String.fromCharCode(...bytes.subarray(0, 6));
    return head === 'GIF87a' || head === 'GIF89a';
  }
  if (declaredType === 'image/webp') {
    return bytes.length >= 12
      && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
  }
  if (declaredType === 'image/bmp') {
    return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d;
  }
  return false;
}

function detectLocalFileKind(source) {
  const lower = (source.name || '').toLowerCase();
  if (source.type === 'application/pdf' || lower.endsWith('.pdf')) {
    return { kind: 'pdf', type: 'application/pdf' };
  }
  if (source.type === 'text/markdown' || source.type === 'text/x-markdown' || lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return { kind: 'markdown', type: 'text/markdown' };
  }
  if (/^image\/(png|jpeg|gif|webp|bmp)$/.test(source.type)) {
    return { kind: 'image', type: source.type };
  }
  if (!source.type) {
    if (lower.endsWith('.png')) return { kind: 'image', type: 'image/png' };
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return { kind: 'image', type: 'image/jpeg' };
    if (lower.endsWith('.gif')) return { kind: 'image', type: 'image/gif' };
    if (lower.endsWith('.webp')) return { kind: 'image', type: 'image/webp' };
    if (lower.endsWith('.bmp')) return { kind: 'image', type: 'image/bmp' };
  }
  return null;
}

function element(tag, content = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = content;
  if (className) node.className = className;
  return node;
}

function icon(name) {
  const node = element('i', name, 'material-icons');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function renderQuorum(target, counts) {
  target.classList.add('counter-group');
  const counter = element('div', '', 'counter');
  counter.append(element('div', counts.present, 'present'), element('div', '/', 'separator'), element('div', counts.total, 'all'));
  if (counts.voting > 0) counter.title = `含出席并投票 ${counts.voting} 席`;
  target.replaceChildren(icon('person'), counter);
  for (const [label, count] of [
    ['简单多数', counts.half], ['三分之二多数', counts.twoThirds], ['20%数', counts.twentyPercent],
  ]) {
    const item = element('div', '', 'counter-indicator');
    item.append(element('span', label, 'counter-indicator-hint'), element('span', count, 'counter-indicator-value'));
    target.append(item);
  }
}

function shortFileName(name = '') {
  return name.replace(/\.(?:pdf|md|markdown|png|jpe?g|gif|webp|bmp)$/i, '').trim() || name;
}

function addStageRecords(body, records, vote = false) {
  const list = element('ul', '', 'stage-records');
  for (const record of records) {
    const row = element('li');
    row.append(element('span', record.name));
    if (vote) row.append(element('span', VOTES[record.status], 'sr-only'));
    row.dataset.status = record.status ?? '';
    list.append(row);
  }
  list.addEventListener('wheel', (event) => {
    if (list.scrollWidth > list.clientWidth && list.scrollHeight <= list.clientHeight + 1 && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      list.scrollLeft += event.deltaY;
      event.preventDefault();
    }
  }, { passive: false });
  body.classList.add('stage-record-body');
  body.append(list);
}

function setTally(container, labels, order, counts, target) {
  const entries = order.map((key) => [key, labels[key], counts[key]]);
  if (target != null) entries.push(['target', '门槛', target]);
  container.replaceChildren(...entries.map(([key, label, value]) => {
    const item = element('span', '', 'tally-item');
    item.dataset.choice = key;
    item.append(element('span', label), element('strong', value));
    return item;
  }));
}

function voteProgress(scene) {
  const progress = element('div', '', 'stage-vote-progress');
  progress.setAttribute('aria-hidden', 'true');
  const total = scene.records.length;
  const track = element('div', '', 'stage-vote-track');
  const yesPct = total ? (scene.tally.yes / total) * 100 : 0;
  const noPct = total ? (scene.tally.no / total) * 100 : 0;
  const abstainPct = total ? (scene.tally.abstain / total) * 100 : 0;
  const yesBar = element('span', '', 'stage-vote-bar');
  yesBar.dataset.status = 'yes';
  yesBar.style.width = `${yesPct}%`;
  const noBar = element('span', '', 'stage-vote-bar');
  noBar.dataset.status = 'no';
  noBar.style.width = `${noPct}%`;
  noBar.style.right = `${abstainPct}%`;
  const abstainBar = element('span', '', 'stage-vote-bar');
  abstainBar.dataset.status = 'abstain';
  abstainBar.style.width = `${abstainPct}%`;
  track.append(yesBar, noBar, abstainBar);
  progress.append(track);
  if (scene.target && scene.target <= total) {
    const marker = element('span', '', 'stage-vote-target');
    marker.style.left = `${(scene.target / total) * 100}%`;
    progress.append(marker);
  }
  return progress;
}

function appendSpeechClocks(target, speech) {
  const clocks = element('div', '', 'stage-speaker-clocks');
  for (const [key, glyph, label] of [['current', 'person', '个人剩余'], ['total', 'schedule', '全组剩余']]) {
    if (!speech[key].duration) continue;
    const group = element('span');
    const digits = element('strong');
    digits.dataset.speechClock = key;
    group.setAttribute('aria-label', label);
    group.append(icon(glyph), digits);
    clocks.append(group);
  }
  target.append(clocks);
  updateSpeechClocks(clocks, speech);
}

function updateSpeechClocks(target, speech, now = Date.now()) {
  const at = Math.min(now, speechStopTime(speech));
  for (const digits of target.querySelectorAll('[data-speech-clock]')) {
    const clock = speech[digits.dataset.speechClock];
    const ms = remainingMs(clock, at);
    const reading = clock.duration ? formatTime(ms) : '不限';
    if (digits.textContent !== reading) digits.textContent = reading;
    digits.dataset.expired = String(clock.duration > 0 && ms === 0);
  }
}

function isSameMarkdownFrame(prev, next) {
  return prev?.mode === 'files' && next?.mode === 'files'
    && prev.file?.kind === 'markdown' && next.file?.kind === 'markdown'
    && Boolean(prev.file.key) && prev.file.key === next.file.key
    && (prev.file.version ?? 1) === (next.file.version ?? 1)
    && prev.file.name === next.file.name;
}

function applyMarkdownScroll(stage, ratio) {
  const container = stage.querySelector('.stage-file-markdown');
  if (!container) return;
  const clamped = Math.max(0, Math.min(1, typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : 0));
  container.dataset.scrollRatio = String(clamped);
  const max = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTop = Math.round(max * clamped);
}

function renderStage(stage, scene) {
  stage.replaceChildren();
  stage.dataset.mode = scene?.mode ?? 'waiting';
  if (scene?.mode === 'dark') return;

  const body = element('div', '', 'stage-body');
  const footer = element('div', '', 'stage-footer');
  const titleStrip = element('div', '', 'stage-strip-title');
  const counters = element('div', '', 'quorum');
  stage.append(body, footer);
  footer.append(titleStrip, counters);
  renderQuorum(counters, scene?.attendance ?? attendance([]));
  let title = scene?.meeting ?? '';
  let glyph = null;
  if (!scene) {
    body.append(element('p', 'Console Lite', 'stage-brand'));
  } else if (scene.mode === 'cover') {
    const heading = element('h2', scene.meeting);
    heading.dataset.long = String(scene.meeting.length > 24);
    body.classList.add('stage-cover');
    body.append(heading);
    if (scene.subtitle.trim()) body.append(element('p', scene.subtitle, 'subtitle'));
    if (scene.detail.trim()) body.append(element('p', scene.detail, 'detail'));
    title = '';
  } else if (scene.mode === 'timer') {
    body.classList.add('stage-timer');
    const heading = element('h2', scene.timer.label.trim() || MODES.timer, 'stage-title');
    heading.dataset.long = String(heading.textContent.length > 28);
    const progress = element('div', '', 'stage-progress');
    progress.append(element('div', '', 'stage-progress-fill'));
    body.append(heading, element('p', '', 'stage-time'), progress);
    updateStageTime(stage, scene);
  } else if (scene.mode === 'speakers') {
    title = scene.listName || MODES.speakers;
    glyph = MODE_ICONS.speakers;
    const records = [
      ...(scene.spoken ?? []).map((name) => ({ name, status: 'spoken' })),
      ...(scene.speaker ? [{ name: scene.speaker, status: 'current' }] : []),
      ...scene.queue.map((name) => ({ name })),
    ];
    addStageRecords(body, records);
    titleStrip.append(icon(glyph), element('h2', title));
    const active = element('div', '', 'stage-speaker-context');
    active.append(element('strong', scene.speaker || '等待发言'));
    if (scene.queue.length) active.append(element('span', scene.queue[0]));
    counters.replaceWith(active);
    if (scene.speech) appendSpeechClocks(footer, scene.speech);
    return;
  } else if (scene.mode === 'files') {
    glyph = scene.file?.kind === 'markdown' ? 'description' : 'insert_drive_file';
    title = scene.file?.name ? shortFileName(scene.file.name) : '文件';
    if (scene.file?.page) title += ` · ${scene.file.page} / ${scene.file.pageCount}`;
    body.classList.add('stage-file');
    counters.remove();
    if (scene.file?.kind === 'markdown') {
      const container = element('div', '', 'stage-file-markdown');
      container.dataset.mdKey = `${scene.file.key ?? ''}:${scene.file.version ?? 1}`;
      const ratio = Math.max(0, Math.min(1, typeof scene.file.scrollRatio === 'number' && Number.isFinite(scene.file.scrollRatio) ? scene.file.scrollRatio : 0));
      container.dataset.scrollRatio = String(ratio);
      // nosemgrep: console-lite-no-raw-html-dom (html 来自 renderSafeMarkdown 净化输出)
      container.innerHTML = scene.file.html || '';
      body.append(container);
      requestAnimationFrame(() => {
        if (container.isConnected) applyMarkdownScroll(stage, Number(container.dataset.scrollRatio));
      });
    } else if (scene.file) {
      const image = element('img');
      image.src = scene.file.src;
      image.alt = scene.file.page ? `${scene.file.name} 第 ${scene.file.page} 页` : scene.file.name;
      body.append(image);
    } else {
      body.append(element('p', '请选择投影文件', 'stage-meta'));
    }
  } else {
    const voting = scene.mode === 'vote';
    glyph = MODE_ICONS[scene.mode];
    title = voting ? scene.question : '点名结果';
    addStageRecords(body, scene.records, voting);
    if (voting && scene.records.length) body.append(voteProgress(scene));
    const tally = element('div', '', 'stage-tally');
    const labels = voting ? VOTES : ATTENDANCE;
    const order = voting ? ['yes', 'no', 'abstain', 'pending'] : ['present', 'voting', 'absent', 'pending'];
    setTally(tally, labels, order, scene.tally, voting && scene.target ? scene.target : null);
    counters.replaceWith(tally);
  }
  if (glyph) titleStrip.append(icon(glyph));
  if (title) titleStrip.append(element('h2', title));
  if (scene?.mode === 'vote' && scene.round) {
    const status = scene.closed ? ['已封票', scene.result].filter(Boolean).join(' · ') : '进行中';
    titleStrip.append(element('span', `第 ${scene.round} 轮 · ${status}`, 'stage-vote-round'));
  }
}

function updateStageTime(stage, scene) {
  if (scene?.mode === 'speakers' && scene.speech) {
    updateSpeechClocks(stage, scene.speech);
    return;
  }
  if (scene?.mode !== 'timer') return;
  const digits = stage.querySelector('.stage-time');
  const ms = remainingMs(scene.timer);
  const formatted = formatTime(ms);
  if (digits.textContent !== formatted) {
    const parts = formatted.split(':');
    const nodes = [];
    parts.forEach((part, idx) => {
      if (idx > 0) nodes.push(element('span', ':', 'stage-time-separator'));
      nodes.push(part);
    });
    digits.replaceChildren(...nodes);
  }
  const progress = stage.querySelector('.stage-progress');
  progress.dataset.active = String(scene.timer.deadline !== null && ms > 0);
  progress.firstElementChild.style.transform = `scaleX(${ms / (scene.timer.duration * 1000)})`;
}

function expectedOrigin(event) {
  return location.protocol === 'file:'
    ? event.origin === 'null' || event.origin === 'file://'
    : event.origin === location.origin;
}

function sendMessage(target, token, type, payload) {
  const origin = location.protocol === 'file:' ? '*' : location.origin;
  target.postMessage({ channel: MESSAGE_CHANNEL, token, type, payload }, origin);
}

function storedSession(key) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function setSession(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // 浏览器禁用 sessionStorage 时仍可通过窗口消息通讯
  }
}

function projectorApp(token) {
  const stage = byId('projection');
  const status = byId('projector-connection');
  const fullscreen = byId('fullscreen');
  const controls = byId('projector-controls');
  const owner = window.opener;
  let frame = null;
  let revision = null;
  let lastReply = 0;

  document.title = 'Console Lite · 投影';
  byId('projector').hidden = false;
  renderStage(stage, frame);

  async function toggleFullscreen() {
    if (desktop) {
      desktop.fullscreen();
      return;
    }
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      status.textContent = '请使用浏览器的全屏功能';
    }
  }

  fullscreen.addEventListener('click', toggleFullscreen);
  document.addEventListener('keydown', (event) => {
    if (['f', 'f11'].includes(event.key.toLowerCase()) && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      toggleFullscreen();
    }
  });
  setInterval(() => updateStageTime(stage, frame), 150);
  if (desktop) {
    desktop.onFrame((value) => {
      status.textContent = '';
      if (value?.kind === 'markdown-scroll') {
        if (frame?.mode === 'files' && frame.file?.kind === 'markdown'
            && Boolean(frame.file.key) && frame.file.key === value.key
            && (frame.file.version ?? 1) === (value.version ?? 1)) {
          frame = { ...frame, file: { ...frame.file, scrollRatio: value.scrollRatio } };
          applyMarkdownScroll(stage, value.scrollRatio);
        }
        return;
      }
      const prev = frame;
      frame = value;
      if (isSameMarkdownFrame(prev, frame)) {
        applyMarkdownScroll(stage, frame.file.scrollRatio);
        return;
      }
      renderStage(stage, frame);
    });
    desktop.onFullscreen((fs) => { controls.hidden = fs; });
    desktop.ready();
    return;
  }
  document.addEventListener('fullscreenchange', () => { controls.hidden = !!document.fullscreenElement; });
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!owner || event.source !== owner || !expectedOrigin(event) || message?.channel !== MESSAGE_CHANNEL
        || message.token !== token || !['frame', 'scroll', 'status'].includes(message.type)) return;
    lastReply = Date.now();
    if (status.textContent) status.textContent = '';
    if (message.type === 'scroll') {
      const payload = message.payload;
      const ratio = typeof payload?.scrollRatio === 'number' && Number.isFinite(payload.scrollRatio)
        ? Math.max(0, Math.min(1, payload.scrollRatio))
        : null;
      if (ratio !== null && payload.prevRevision === revision && frame?.mode === 'files'
          && frame.file?.kind === 'markdown'
          && Boolean(frame.file.key) && frame.file.key === payload.key
          && (frame.file.version ?? 1) === (payload.version ?? 1)) {
        revision = payload.revision;
        frame = { ...frame, file: { ...frame.file, scrollRatio: ratio } };
        applyMarkdownScroll(stage, ratio);
      } else if (owner && !owner.closed) {
        sendMessage(owner, token, 'hello', revision);
      }
      return;
    }
    if (message.type === 'frame' && message.payload.revision !== revision) {
      revision = message.payload.revision;
      const prev = frame;
      frame = message.payload.scene;
      if (isSameMarkdownFrame(prev, frame)) {
        applyMarkdownScroll(stage, frame.file.scrollRatio);
        return;
      }
      renderStage(stage, frame);
    }
  });
  const ping = () => {
    if (owner && !owner.closed) sendMessage(owner, token, 'hello', revision);
    if (Date.now() - lastReply > 3500) {
      const text = owner && !owner.closed ? '正在等待控制台' : '请从控制台打开投屏窗口';
      if (status.textContent !== text) status.textContent = text;
    }
  };
  ping();
  setInterval(ping, 1000);
}

async function consoleApp() {
  const preview = byId('preview');
  const stageKey = 'console-lite-published-stage-v2';
  let meeting = initialMeeting();
  let storageIssue = false;
  let mode = 'cover';
  let scene = null;
  const files = [];
  let selectedFile = null;
  let publishedFile = null;
  let published = null;
  let frozen = null;
  let blackout = false;
  let linked = false;
  let projector = null;
  let nativeConnected = false;
  let lastHello = 0;
  let revision = Date.now();
  let lastSentRevision = null;
  let lastSentMarkdownKey = '';
  let token = desktop ? null : storedSession(CHANNEL_KEY);
  if (!desktop && !token) {
    token = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, '0')).join('');
    setSession(CHANNEL_KEY, token);
  }

  let seatTrie = null;
  let seatTrieKey = '';
  let seatTrieDirty = true;

  function getSeatTrie() {
    if (seatTrieDirty || !seatTrie) {
      seatTrie = createPinyinTrie(meeting.seats.map(({ name }) => name));
      seatTrieDirty = false;
    }
    return seatTrie;
  }
  let timerSearch = '';
  let speakerListSearch = '';
  let fileSearch = '';
  let voteGroupByBallot = false;
  let editingSpeakerIndex = null;
  let draggingSpeakerIndex = null;
  let replaceTargetFile = null;

  const recovered = desktop ? await desktop.restore() : null;
  if (!desktop) {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) meeting = readMeeting(JSON.parse(saved));
    } catch {
      storageIssue = true;
    }
    try {
      const air = JSON.parse(storedSession(stageKey));
      if (air) ({ published, frozen, blackout, linked } = air);
    } catch {
      // 无上次投影缓存时从空白开始
    }
  }
  let dirty = Boolean(recovered?.dirty);
  let editCount = 0;
  let recoveryTimer = null;
  let localSaveTimer = null;
  let lastRecovery = Promise.resolve();
  let pauseRecovery = false;
  let fileWrites = Promise.resolve();
  let prepareSeq = 0;

  function report(message = '', error = false) {
    const status = byId('feedback');
    status.textContent = message;
    status.dataset.error = String(error);
  }

  function showStorageStatus() {
    const status = byId('save-status');
    status.textContent = storageIssue ? '无法自动保存，请导出会议' : '保存在此浏览器';
    status.dataset.error = String(storageIssue);
  }

  function snapshot() {
    return {
      meeting: exportMeeting(meeting), mode, selected: selectedFile?.id ?? null,
      files: files.map(({ id, name, type, page }) => ({ id, name, type, page })),
    };
  }

  function reportDocumentError(error) {
    report(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''), true);
  }

  function writeRecovery() {
    clearTimeout(recoveryTimer);
    lastRecovery = desktop.recover(snapshot(), dirty);
    return lastRecovery;
  }

  function flushLocalSave() {
    if (desktop || localSaveTimer === null) return;
    clearTimeout(localSaveTimer);
    localSaveTimer = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(meeting));
      storageIssue = false;
    } catch {
      storageIssue = true;
    }
    showStorageStatus();
  }

  function save(edited = true) {
    syncCompatFields(meeting);
    if (desktop) {
      if (edited) {
        editCount += 1;
        dirty = true;
      }
      if (!pauseRecovery) {
        clearTimeout(recoveryTimer);
        recoveryTimer = setTimeout(() => writeRecovery().catch(reportDocumentError), 250);
      }
      return;
    }
    clearTimeout(localSaveTimer);
    localSaveTimer = setTimeout(flushLocalSave, 250);
  }

  function previewScene() {
    return mode === 'vote' ? buildVoteScene(meeting, meeting.selectedVoteId, viewedRound)
      : buildScene(meeting, mode, selectedFile?.frame);
  }

  function updatePreview() {
    const prev = scene;
    scene = previewScene();
    if (isSameMarkdownFrame(prev, scene)) {
      applyMarkdownScroll(preview, scene.file.scrollRatio);
    } else {
      renderStage(preview, scene);
    }
    byId('publish').disabled = !scene || mode === 'files' && (!selectedFile?.frame || selectedFile.loading);
  }

  function renderHomeClocks() {
    const activeLists = meeting.speakerLists.filter((list) => {
      const running = list.speech.current.deadline !== null;
      const hasPending = list.currentIndex < list.entries.length - 1 || (list.currentIndex >= 0 && list.currentIndex < list.entries.length);
      return running || hasPending;
    });
    const speakerLines = activeLists.map((list) => {
      const current = list.currentIndex >= 0 && list.currentIndex < list.entries.length
        ? list.entries[list.currentIndex] : list.entries[0] ?? '';
      const ms = remainingMs(list.speech.current, Math.min(Date.now(), speechStopTime(list.speech)));
      const prefix = meeting.speakerLists.length > 1 ? `${list.name} · ` : '';
      return `${prefix}${current}  ${formatTime(ms)}`;
    });
    homeRow('home-speaker', speakerLines.length > 0, speakerLines.length ? speakerLines.join('\n') : '无活跃发言名单');

    const activeTimers = meeting.timers.filter((timer) =>
      timer.deadline !== null || (timer.remainingMs > 0 && timer.remainingMs < timer.duration * 1000));
    const timerLines = activeTimers.map((timer) =>
      `${timer.label || '计时器'}  ${formatTime(remainingMs(timer))} / ${formatTime(timer.duration * 1000)}`);
    homeRow('home-timer', timerLines.length > 0, timerLines.length ? timerLines.join('\n') : '无活跃计时器');
  }

  function homeRow(id, active, text) {
    const row = byId(id);
    if (row.textContent !== text) row.textContent = text;
    row.style.whiteSpace = 'pre-line';
    row.dataset.active = String(Boolean(active));
  }

  function renderHome() {
    renderHomeClocks();
    const active = meeting.votes.find((vote) => vote.rounds.at(-1)?.closed === false);
    const vote = active ? buildVoteScene(meeting, active.id) : null;
    document.querySelector('[data-navigate="vote"]').dataset.voteId = active?.id ?? '';
    const voteRow = byId('home-vote');
    voteRow.dataset.active = String(Boolean(vote));
    if (vote) {
      voteRow.setAttribute('aria-label', `${vote.question}，赞成 ${vote.tally.yes}，反对 ${vote.tally.no}，弃权 ${vote.tally.abstain}`);
      voteRow.replaceChildren(
        element('span', vote.question, 'home-vote-title'),
        element('span', ' '),
        element('span', String(vote.tally.yes), 'home-vote-yes'),
        element('span', ' / ', 'home-vote-sep'),
        element('span', String(vote.tally.no), 'home-vote-no'),
        element('span', ' / ', 'home-vote-sep'),
        element('span', String(vote.tally.abstain)),
      );
    } else {
      voteRow.removeAttribute('aria-label');
      voteRow.textContent = '无活跃投票';
    }
    renderQuorum(byId('quorum'), attendance(meeting.seats));
  }

  function meetingChanged(liveMode, edited = true, liveTargetId = null) {
    save(edited);
    renderHome();
    updatePreview();
    if (linked && published && liveMode) {
      if (published.mode === liveMode) {
        if (liveMode === 'timer') {
          const targetId = liveTargetId ?? activeTimer(meeting)?.id;
          if (published.timerId && targetId && published.timerId !== targetId) return false;
          const update = buildScene(meeting, 'timer', null, { timerId: published.timerId ?? targetId });
          if (!update) return false;
          published = { ...update, meeting: published.meeting };
        } else if (liveMode === 'speakers') {
          const targetId = liveTargetId ?? activeSpeakerList(meeting)?.id;
          if (published.speakerListId && targetId && published.speakerListId !== targetId) return false;
          const update = buildScene(meeting, 'speakers', null, { speakerListId: published.speakerListId ?? targetId });
          if (!update) return false;
          published = { ...update, meeting: published.meeting };
        } else {
          const update = liveMode === 'vote'
            ? buildVoteScene(meeting, published.voteId ?? '', published.round)
            : buildScene(meeting, liveMode);
          if (!update) return false;
          published = { ...update, meeting: published.meeting };
        }
      } else if (liveMode === 'seats') {
        published = { ...published, attendance: attendance(meeting.seats) };
      } else return false;
      airChanged();
      return true;
    }
    return false;
  }

  function selectMode(nextMode, remember = true) {
    if (nextMode !== 'vote' && rollCallSeat) stopRollCall();
    mode = nextMode;
    byId('editor-label').textContent = mode === 'cover' ? meeting.title.trim() || '未命名会议' : MODES[mode];
    byId('edit-cover').hidden = mode !== 'cover';
    for (const button of byId('modes').children) button.setAttribute('aria-current', String(button.dataset.mode === mode));
    for (const editor of document.querySelectorAll('[data-editor]')) editor.hidden = editor.dataset.editor !== mode;
    updatePreview();
    if (desktop && remember) save(false);
  }

  for (const [key, label] of Object.entries(MODES)) {
    const button = element('button', '', 'action');
    button.type = 'button';
    button.dataset.mode = key;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(icon(MODE_ICONS[key]));
    button.addEventListener('click', () => selectMode(key));
    byId('modes').append(button);
  }
  for (const button of document.querySelectorAll('[data-navigate]')) {
    button.addEventListener('click', () => {
      if (button.dataset.voteId) {
        meeting.selectedVoteId = button.dataset.voteId;
        changeVoteView();
      }
      selectMode(button.dataset.navigate);
    });
  }

  function onAirScene() {
    return blackout ? { mode: 'dark' } : (frozen ?? published);
  }

  function markdownFrameKey(frameScene) {
    if (frameScene?.mode !== 'files' || frameScene.file?.kind !== 'markdown' || !frameScene.file.key) return '';
    return `${frameScene.file.key}:${frameScene.file.version ?? 1}`;
  }

  function sendFrame(scrollMeta = null) {
    const mdKey = scrollMeta ? `${scrollMeta.key}:${scrollMeta.version}` : '';
    if (desktop) {
      if (scrollMeta && !blackout && !frozen && lastSentMarkdownKey === mdKey) {
        desktop.publish({
          kind: 'markdown-scroll',
          key: scrollMeta.key,
          version: scrollMeta.version,
          scrollRatio: scrollMeta.scrollRatio,
        });
        return;
      }
      const nextScene = onAirScene();
      lastSentMarkdownKey = markdownFrameKey(nextScene);
      desktop.publish(nextScene);
    } else if (projector && !projector.closed) {
      if (scrollMeta && !blackout && !frozen && lastSentMarkdownKey === mdKey && lastSentRevision !== null) {
        sendMessage(projector, token, 'scroll', {
          revision,
          prevRevision: lastSentRevision,
          key: scrollMeta.key,
          version: scrollMeta.version,
          scrollRatio: scrollMeta.scrollRatio,
        });
        lastSentRevision = revision;
        return;
      }
      const nextScene = onAirScene();
      lastSentMarkdownKey = markdownFrameKey(nextScene);
      lastSentRevision = revision;
      sendMessage(projector, token, 'frame', { revision, scene: nextScene });
    }
  }

  function refreshConnection() {
    const open = desktop ? nativeConnected : Boolean(projector && !projector.closed);
    const connected = desktop ? open : open && Date.now() - lastHello < 3500;
    const message = connected ? '投影窗口已连接' : open ? '正在连接投影窗口' : '投影窗口未打开';
    const status = byId('connection');
    status.dataset.open = String(connected);
    if (status.textContent !== message) status.textContent = message;
    const button = byId('open-projector');
    const label = open ? '关闭投影窗口' : '打开投影窗口';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.querySelector('i').textContent = connected ? 'cast_connected' : 'cast';
  }

  function refreshOnAir() {
    const indicator = byId('on-air');
    const frame = onAirScene();
    indicator.dataset.active = String(Boolean(frame));
    const label = frame?.round ? `第 ${frame.round} 轮` : frame ? MODES[frame.mode] : '';
    indicator.textContent = blackout ? '黑屏中' : frozen ? `已定格 · ${label}` : frame ? `投影 · ${label}` : '';
    const freezeButton = byId('freeze');
    freezeButton.disabled = !published;
    freezeButton.setAttribute('aria-pressed', String(!!frozen));
    freezeButton.textContent = frozen ? '解除定格' : '定格';
    const blackoutButton = byId('blackout');
    blackoutButton.setAttribute('aria-pressed', String(blackout));
    blackoutButton.textContent = blackout ? '取消黑屏' : '黑屏';
    byId('clear-projector').disabled = !published && !blackout && !frozen;
  }

  function airChanged(scrollMeta = null) {
    revision += 1;
    if (scrollMeta) {
      sendFrame(scrollMeta);
      return;
    }
    const savedScene = (state) => state?.mode === 'files' ? null : state;
    if (!desktop) setSession(stageKey, JSON.stringify({
      published: savedScene(published), frozen: savedScene(frozen), blackout, linked,
    }));
    refreshOnAir();
    renderTimerList();
    renderSpeakerListPicker();
    sendFrame();
  }

  function openProjector() {
    if (desktop) {
      desktop.projection('open');
      return true;
    }
    if (projector && !projector.closed) {
      projector.focus();
      return true;
    }
    const url = new URL(location.href);
    url.hash = `projector=${token}`;
    lastHello = 0;
    lastSentMarkdownKey = '';
    lastSentRevision = null;
    projector = window.open(url.href, `console-lite-projector-${token}`, 'popup,width=1200,height=700');
    refreshConnection();
    if (!projector) report('浏览器拦截了弹出窗口。允许弹出窗口后重试。', true);
    return Boolean(projector);
  }

  if (!desktop) window.addEventListener('message', (event) => {
    const message = event.data;
    if (!event.source || !expectedOrigin(event) || message?.channel !== MESSAGE_CHANNEL
        || message.token !== token || message.type !== 'hello'
        || (projector && !projector.closed && event.source !== projector)) return;
    projector = event.source;
    lastHello = Date.now();
    refreshConnection();
    if (message.payload === revision) sendMessage(projector, token, 'status');
    else sendFrame();
  });

  byId('open-projector').addEventListener('click', () => {
    report();
    if (desktop) desktop.projection('toggle');
    else if (projector && !projector.closed) projector.close();
    else openProjector();
  });
  byId('edit-cover').addEventListener('click', () => byId('meeting-details').showModal());
  byId('show-preview').addEventListener('click', () => {
    byId('projection-tools').open = false;
    if (!byId('preview-dialog').open) byId('preview-dialog').showModal();
  });
  document.addEventListener('click', (event) => {
    for (const menu of document.querySelectorAll('.tool-menu[open]')) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  });
  byId('publish').addEventListener('click', () => {
    published = previewScene();
    publishedFile = mode === 'files' ? selectedFile : null;
    linked = true;
    airChanged();
    if (projector && !projector.closed || openProjector()) {
      report(blackout || frozen ? '新画面已准备，解除黑屏和定格后显示。' : '');
    }
  });
  byId('freeze').addEventListener('click', () => {
    frozen = frozen ? null : freezeScene(published);
    report();
    airChanged();
  });
  byId('blackout').addEventListener('click', () => {
    blackout = !blackout;
    report();
    airChanged();
  });
  byId('clear-projector').addEventListener('click', () => {
    published = null;
    publishedFile = null;
    frozen = null;
    blackout = false;
    linked = false;
    report();
    airChanged();
  });

  const textFields = {
    'meeting-title': 'title',
    'meeting-subtitle': 'subtitle',
    'meeting-detail': 'detail',
  };
  for (const [id, key] of Object.entries(textFields)) {
    byId(id).addEventListener('input', (event) => {
      meeting[key] = event.target.value;
      meetingChanged();
      if (key === 'title' && mode === 'cover') byId('editor-label').textContent = meeting.title.trim() || '未命名会议';
    });
  }

  /* ================= 多独立计时器 ================= */
  function setPlayButton(button, label, running) {
    button.setAttribute('aria-label', label);
    button.title = label;
    button.querySelector('i').textContent = running ? 'pause' : 'play_arrow';
  }

  function renderTimerList() {
    const showSearch = meeting.timers.length > 1 || Boolean(timerSearch);
    byId('timer-search-wrap').hidden = !showSearch;
    const list = byId('timer-list');
    list.hidden = false;
    list.replaceChildren();
    const query = timerSearch.trim().toLowerCase();
    const filtered = query
      ? meeting.timers.filter((t) => (t.label || '计时器').toLowerCase().includes(query))
      : meeting.timers;
    if (!filtered.length) {
      list.append(element('li', '无搜索结果', 'empty'));
      return;
    }
    for (const timer of filtered) {
      const selected = timer.id === meeting.selectedTimerId;
      const selectBtn = actionButton(timer.label || '计时器', `选择计时器 ${timer.label || '计时器'}`, () => {
        meeting.selectedTimerId = timer.id;
        syncCompatFields(meeting);
        byId('timer-label').value = timer.label;
        setTimerFields();
        refreshTimerControls();
        renderTimerList();
        updatePreview();
        save(false);
      });
      selectBtn.className = 'record-name';
      if (selected) selectBtn.setAttribute('aria-current', 'true');
      const actions = element('div', '', 'record-actions');
      const readout = element('span', `${formatTime(remainingMs(timer))} / ${formatTime(timer.duration * 1000)}`, 'picker-meta');
      readout.dataset.timerItemId = timer.id;
      actions.append(readout);
      if (meeting.timers.length > 1) {
        const isPub = published?.mode === 'timer' && published.timerId === timer.id;
        actions.append(actionButton('删除', `删除计时器 ${timer.label || '计时器'}`, () => {
          if (published?.mode === 'timer' && published.timerId === timer.id) {
            report('此计时器正在投影，请先切换或清除投影后再删除。', true);
            renderTimerList();
            return;
          }
          const idx = meeting.timers.findIndex(({ id }) => id === timer.id);
          if (idx !== -1) meeting.timers.splice(idx, 1);
          if (meeting.selectedTimerId === timer.id) meeting.selectedTimerId = meeting.timers[0].id;
          syncCompatFields(meeting);
          byId('timer-label').value = activeTimer(meeting).label;
          setTimerFields();
          refreshTimerControls();
          renderTimerList();
          meetingChanged();
        }, isPub));
      }
      list.append(recordRow(selectBtn, actions, selected || timer.deadline !== null ? 'current' : ''));
    }
  }

  function updateTimerListReadings() {
    for (const span of byId('timer-list').querySelectorAll('[data-timer-item-id]')) {
      const timer = meeting.timers.find(({ id }) => id === span.dataset.timerItemId);
      if (!timer) continue;
      const text = `${formatTime(remainingMs(timer))} / ${formatTime(timer.duration * 1000)}`;
      if (span.textContent !== text) span.textContent = text;
    }
  }

  byId('timer-search').addEventListener('input', (event) => {
    timerSearch = event.target.value;
    renderTimerList();
  });

  byId('timer-new').addEventListener('click', () => {
    if (meeting.timers.length >= 100) {
      report('计时器数量已达到上限。', true);
      return;
    }
    const created = createTimerItem(`计时器 ${meeting.timers.length + 1}`, 90, crypto.randomUUID());
    meeting.timers.push(created);
    meeting.selectedTimerId = created.id;
    syncCompatFields(meeting);
    byId('timer-label').value = created.label;
    setTimerFields();
    refreshTimerControls();
    renderTimerList();
    meetingChanged();
    byId('timer-label').focus();
    byId('timer-label').select();
  });

  byId('timer-label').addEventListener('input', (event) => {
    const timer = activeTimer(meeting);
    timer.label = event.target.value;
    renderTimerList();
    meetingChanged();
  });

  function refreshTimerControls() {
    const timer = activeTimer(meeting);
    const button = byId('timer-toggle');
    const running = timer.deadline !== null;
    const left = remainingMs(timer);
    const nextLabel = running ? '暂停' : left < timer.duration * 1000 && left > 0 ? '继续' : '开始';
    setPlayButton(button, nextLabel, running);
    renderTimerReading();
  }

  function renderTimerReading() {
    const timer = activeTimer(meeting);
    const reading = formatTime(remainingMs(timer));
    const target = byId('timer-reading');
    if (target.textContent !== reading) target.textContent = reading;
    updateTimerListReadings();
  }

  function setTimerFields() {
    const timer = activeTimer(meeting);
    byId('timer-minutes').value = Math.floor(timer.duration / 60);
    byId('timer-seconds').value = timer.duration % 60;
  }

  function timerChanged(targetTimer = activeTimer(meeting)) {
    syncCompatFields(meeting);
    const aired = meetingChanged('timer', true, targetTimer.id);
    refreshTimerControls();
    if (!aired) renderTimerList();
  }

  function setDuration(duration) {
    if (!Number.isInteger(duration) || duration < 1 || duration > MAX_TIMER_SECONDS) {
      report('请设置 1 秒至 23 小时 59 分 59 秒的整数倒计时。', true);
      return;
    }
    const timer = activeTimer(meeting);
    timer.duration = duration;
    timer.remainingMs = duration * 1000;
    timer.deadline = null;
    byId('timer-expired-notice').textContent = '';
    setTimerFields();
    report();
    timerChanged(timer);
  }

  byId('timer-form').addEventListener('submit', (event) => {
    event.preventDefault();
    setDuration(Number(byId('timer-minutes').value) * 60 + Number(byId('timer-seconds').value));
  });
  for (const button of document.querySelectorAll('[data-duration]')) {
    button.addEventListener('click', () => setDuration(Number(button.dataset.duration)));
  }
  byId('timer-toggle').addEventListener('click', () => {
    const timer = activeTimer(meeting);
    byId('timer-expired-notice').textContent = '';
    if (timer.deadline !== null) {
      timer.remainingMs = remainingMs(timer);
      timer.deadline = null;
    } else {
      timer.remainingMs ||= timer.duration * 1000;
      timer.deadline = Date.now() + timer.remainingMs;
    }
    timerChanged(timer);
  });
  byId('timer-reset').addEventListener('click', () => setDuration(activeTimer(meeting).duration));

  /* ================= 通用列表行辅助 ================= */
  function actionButton(label, description, action, disabled = false) {
    const button = element('button', label);
    button.type = 'button';
    button.setAttribute('aria-label', description);
    button.disabled = disabled;
    button.addEventListener('click', action);
    return button;
  }

  function selectField(values, selected, name, change) {
    const select = element('select');
    select.setAttribute('aria-label', name);
    for (const [value, label] of Object.entries(values)) {
      const option = element('option', label);
      option.value = value;
      select.append(option);
    }
    select.value = selected;
    select.addEventListener('change', () => change(select.value));
    return select;
  }

  function recordRow(name, actions, status = '') {
    const row = element('li', '', 'list-item record');
    const content = element('div', '', 'list-item-content record-content');
    content.append(typeof name === 'string' ? element('strong', name) : name);
    if (actions) content.append(actions);
    row.dataset.status = status;
    row.classList.toggle('bold', status === 'current');
    row.append(element('span', '', 'list-item-indicator'), content);
    return row;
  }

  /* ================= 拼音 Trie 自动补全控制器 ================= */
  function attachPinyinAC(input, menu) {
    let items = [];
    let index = 0;

    function close() {
      items = [];
      index = 0;
      menu.hidden = true;
      menu.replaceChildren();
    }

    function render() {
      menu.replaceChildren();
      if (!items.length) {
        menu.hidden = true;
        return;
      }
      menu.hidden = false;
      items.forEach((entry, idx) => {
        const li = element('li');
        const btn = element('button');
        btn.type = 'button';
        btn.dataset.active = String(idx === index);
        btn.append(element('span', entry));
        if (idx === index) btn.append(element('span', 'Tab', 'ac-hint'));
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          input.value = entry;
          close();
          input.focus();
        });
        li.append(btn);
        menu.append(li);
      });
    }

    function update() {
      items = input.value.trim() ? resolvePinyinAC(getSeatTrie(), input.value, 5) : [];
      if (index >= items.length) index = Math.max(0, items.length - 1);
      render();
    }

    input.addEventListener('input', update);
    input.addEventListener('focus', update);
    input.addEventListener('blur', () => setTimeout(close, 120));
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || !items.length) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        index = (index + 1) % items.length;
        render();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        index = (index - 1 + items.length) % items.length;
        render();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        input.value = items[index] ?? input.value;
        close();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        close();
      }
    });

    return { close, update };
  }

  const addSpeakerAC = attachPinyinAC(byId('speaker-name'), byId('speaker-ac'));

  /* ================= 多份具名发言名单 + 拖拽重排 + 行内改名 ================= */
  function renderSpeakerListPicker() {
    const showMulti = meeting.speakerLists.length > 1 || Boolean(speakerListSearch);
    byId('speaker-list-search-wrap').hidden = !showMulti;
    const pickerList = byId('speaker-lists-picker');
    pickerList.hidden = !showMulti;
    pickerList.replaceChildren();
    if (!showMulti) return;
    const query = speakerListSearch.trim().toLowerCase();
    const filtered = query
      ? meeting.speakerLists.filter((item) => item.name.toLowerCase().includes(query))
      : meeting.speakerLists;
    if (!filtered.length) {
      pickerList.append(element('li', '无搜索结果', 'empty'));
      return;
    }
    for (const item of filtered) {
      const selected = item.id === meeting.selectedSpeakerListId;
      const selectBtn = actionButton(item.name, `选择发言名单 ${item.name}`, () => {
        editingSpeakerIndex = null;
        meeting.selectedSpeakerListId = item.id;
        syncCompatFields(meeting);
        setSpeechFields();
        renderSpeakers();
        updatePreview();
        save(false);
      });
      selectBtn.className = 'record-name';
      if (selected) selectBtn.setAttribute('aria-current', 'true');
      const actions = element('div', '', 'record-actions');
      const current = item.currentIndex >= 0 && item.currentIndex < item.entries.length
        ? `当前：${item.entries[item.currentIndex]}`
        : `${item.entries.length} 席`;
      actions.append(element('span', current, 'picker-meta'));
      if (meeting.speakerLists.length > 1) {
        const isPub = published?.mode === 'speakers' && published.speakerListId === item.id;
        actions.append(actionButton('删除', `删除发言名单 ${item.name}`, () => {
          if (published?.mode === 'speakers' && published.speakerListId === item.id) {
            report('此发言名单正在投影，请先切换或清除投影后再删除。', true);
            renderSpeakerListPicker();
            return;
          }
          const idx = meeting.speakerLists.findIndex(({ id }) => id === item.id);
          if (idx !== -1) meeting.speakerLists.splice(idx, 1);
          if (meeting.selectedSpeakerListId === item.id) meeting.selectedSpeakerListId = meeting.speakerLists[0].id;
          editingSpeakerIndex = null;
          syncCompatFields(meeting);
          setSpeechFields();
          renderSpeakers();
          meetingChanged();
        }, isPub));
      }
      pickerList.append(recordRow(selectBtn, actions, selected || item.speech.current.deadline !== null ? 'current' : ''));
    }
  }

  byId('speaker-list-search').addEventListener('input', (event) => {
    speakerListSearch = event.target.value;
    renderSpeakerListPicker();
  });

  byId('speaker-list-new').addEventListener('click', () => {
    if (meeting.speakerLists.length >= 50) {
      report('发言名单数量已达到上限。', true);
      return;
    }
    const created = createSpeakerListItem(`发言名单 ${meeting.speakerLists.length + 1}`, 90, 0, crypto.randomUUID());
    meeting.speakerLists.push(created);
    meeting.selectedSpeakerListId = created.id;
    editingSpeakerIndex = null;
    syncCompatFields(meeting);
    setSpeechFields();
    renderSpeakers();
    meetingChanged();
    byId('speech-settings').open = true;
    byId('speech-list-name').focus();
    byId('speech-list-name').select();
  });

  function reorderSpeaker(list, fromIndex, toIndex) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= list.entries.length || toIndex >= list.entries.length) {
      return;
    }
    editingSpeakerIndex = null;
    const [moved] = list.entries.splice(fromIndex, 1);
    list.entries.splice(toIndex, 0, moved);
    if (list.currentIndex >= 0 && list.currentIndex < list.entries.length) {
      if (list.currentIndex === fromIndex) list.currentIndex = toIndex;
      else if (fromIndex < list.currentIndex && toIndex >= list.currentIndex) list.currentIndex -= 1;
      else if (fromIndex > list.currentIndex && toIndex <= list.currentIndex) list.currentIndex += 1;
    }
    meetingChanged('speakers', true, list.id);
    renderSpeakers();
  }

  function renderSpeakers() {
    renderSpeakerListPicker();
    const activeList = activeSpeakerList(meeting);
    const hasCurrent = activeList.currentIndex >= 0 && activeList.currentIndex < activeList.entries.length;
    const hasPending = activeList.currentIndex < activeList.entries.length - 1;
    byId('speaker-next').disabled = !hasCurrent && !hasPending;
    refreshSpeechControls();
    const listEl = byId('speaker-list');
    listEl.replaceChildren();
    if (!activeList.entries.length) {
      listEl.append(element('li', '无发言席位', 'empty'));
      return;
    }

    activeList.entries.forEach((name, index) => {
      const isCurrent = index === activeList.currentIndex;
      const isSpoken = activeList.currentIndex >= 0 && index < activeList.currentIndex;

      if (editingSpeakerIndex === index) {
        const form = element('form', '', 'speaker-inline-form');
        const acWrap = element('div', '', 'ac-wrap');
        const input = element('input');
        input.value = name;
        input.maxLength = 100;
        input.autocomplete = 'off';
        input.placeholder = '留空回车即移除';
        input.setAttribute('aria-label', '修改发言席位');
        const menu = element('ul', '', 'ac-dropdown');
        menu.setAttribute('role', 'listbox');
        menu.hidden = true;
        acWrap.append(input, menu);
        attachPinyinAC(input, menu);

        const okBtn = element('button', '确认');
        okBtn.type = 'submit';
        const cancelBtn = actionButton('取消', '取消修改', () => {
          editingSpeakerIndex = null;
          renderSpeakers();
        });
        form.append(acWrap, okBtn, cancelBtn);
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const trimmed = input.value.trim();
          editingSpeakerIndex = null;
          if (!trimmed) {
            removeSpeakerAt(activeList, index);
            return;
          }
          activeList.entries[index] = trimmed;
          meetingChanged('speakers', true, activeList.id);
          renderSpeakers();
        });
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Escape') {
            editingSpeakerIndex = null;
            renderSpeakers();
          }
        });
        listEl.append(recordRow(form, null, isCurrent ? 'current' : ''));
        requestAnimationFrame(() => { input.focus(); input.select(); });
        return;
      }

      const nameBtn = actionButton('', `修改发言席位 ${name}`, () => {
        editingSpeakerIndex = index;
        renderSpeakers();
      });
      nameBtn.className = 'record-name';
      nameBtn.title = '点击修改席位名称，可拖拽调整顺序';
      if (isCurrent) {
        nameBtn.append(element('strong', name));
      } else {
        nameBtn.textContent = name;
      }
      const labelNode = nameBtn;

      const actions = element('div', '', 'record-actions');
      if (isCurrent) actions.append(element('span', '当前发言', 'sr-only'));
      else if (isSpoken) actions.append(element('span', '已发言', 'sr-only'));

      actions.append(
        actionButton('↑', `上移 ${name}`, () => reorderSpeaker(activeList, index, index - 1), index === 0),
        actionButton('↓', `下移 ${name}`, () => reorderSpeaker(activeList, index, index + 1), index === activeList.entries.length - 1),
        actionButton('移除', `移除 ${name}`, () => removeSpeakerAt(activeList, index)),
      );
      const row = recordRow(labelNode, actions, isCurrent ? 'current' : isSpoken ? 'spoken' : '');
      row.draggable = true;
      row.addEventListener('dragstart', (event) => {
        draggingSpeakerIndex = index;
        row.dataset.dragging = 'true';
        event.dataTransfer?.setData('text/plain', String(index));
      });
      row.addEventListener('dragover', (event) => {
        if (draggingSpeakerIndex === null) return;
        event.preventDefault();
        row.dataset.dropTarget = String(draggingSpeakerIndex !== index);
      });
      row.addEventListener('dragleave', () => {
        row.dataset.dropTarget = 'false';
      });
      row.addEventListener('drop', (event) => {
        event.preventDefault();
        row.dataset.dropTarget = 'false';
        const from = draggingSpeakerIndex;
        draggingSpeakerIndex = null;
        if (from !== null && from !== index) reorderSpeaker(activeList, from, index);
      });
      row.addEventListener('dragend', () => {
        draggingSpeakerIndex = null;
        row.dataset.dragging = 'false';
        row.dataset.dropTarget = 'false';
      });
      listEl.append(row);
    });
  }

  function removeSpeakerAt(activeList, index) {
    editingSpeakerIndex = null;
    activeList.entries.splice(index, 1);
    if (activeList.entries.length === 0) {
      pauseSpeech(activeList.speech);
      activeList.speech.current = createClock(activeList.speech.current.duration);
      activeList.currentIndex = -1;
    } else if (index < activeList.currentIndex) {
      activeList.currentIndex -= 1;
    } else if (index === activeList.currentIndex) {
      pauseSpeech(activeList.speech);
      activeList.speech.current = createClock(activeList.speech.current.duration);
      if (activeList.currentIndex >= activeList.entries.length) {
        activeList.currentIndex = activeList.entries.length;
      }
    }
    meetingChanged('speakers', true, activeList.id);
    renderSpeakers();
  }

  byId('speaker-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const field = byId('speaker-name');
    const name = field.value.trim();
    const activeList = activeSpeakerList(meeting);
    if (!name || activeList.entries.length >= 500) return;
    activeList.entries.push(name);
    field.value = '';
    addSpeakerAC.close();
    meetingChanged('speakers', true, activeList.id);
    renderSpeakers();
    field.focus();
  });

  function refreshSpeechControls() {
    const activeList = activeSpeakerList(meeting);
    const { speech } = activeList;
    const currentSpeaker = activeList.currentIndex >= 0 && activeList.currentIndex < activeList.entries.length
      ? activeList.entries[activeList.currentIndex] : '';
    const hasNext = activeList.currentIndex < activeList.entries.length - 1;
    const running = speech.current.deadline !== null;
    const totalEnded = speech.total.duration > 0 && speech.total.remainingMs === 0;
    const currentEnded = speech.current.remainingMs === 0;
    const toggle = byId('speaker-toggle');
    toggle.disabled = !currentSpeaker || (!running && !canStartSpeech(speech));
    const label = running ? '暂停发言计时'
      : speech.current.remainingMs < speech.current.duration * 1000 && !currentEnded ? '继续发言计时' : '开始发言计时';
    setPlayButton(toggle, label, running);
    byId('speaker-next-timed').disabled = !hasNext || totalEnded;
    byId('speech-status').textContent = totalEnded ? '全组时间到。可结束本组，或重新设置时长。'
      : currentSpeaker && currentEnded ? '个人时间到。请选择下一位。'
        : '';
    updateSpeechClocks(byId('speech-clocks'), speech);
  }

  function advanceSpeaker(timed) {
    editingSpeakerIndex = null;
    const activeList = activeSpeakerList(meeting);
    const now = Date.now();
    pauseSpeech(activeList.speech, now);
    if (activeList.currentIndex < activeList.entries.length) {
      activeList.currentIndex += 1;
    }
    activeList.speech.current = createClock(activeList.speech.current.duration);
    const current = activeList.currentIndex >= 0 && activeList.currentIndex < activeList.entries.length
      ? activeList.entries[activeList.currentIndex] : '';
    if (timed && current) startSpeech(activeList.speech, now);
    meetingChanged('speakers', true, activeList.id);
    renderSpeakers();
  }

  byId('speaker-next').addEventListener('click', () => advanceSpeaker(false));
  byId('speaker-next-timed').addEventListener('click', () => advanceSpeaker(true));
  byId('speaker-toggle').addEventListener('click', () => {
    const activeList = activeSpeakerList(meeting);
    const { speech } = activeList;
    if (speech.current.deadline !== null) pauseSpeech(speech);
    else startSpeech(speech);
    meetingChanged('speakers', true, activeList.id);
    refreshSpeechControls();
  });

  function setSpeechFields() {
    const activeList = activeSpeakerList(meeting);
    byId('speech-list-name').value = activeList.name;
    byId('speech-each').value = activeList.speech.current.duration;
    byId('speech-total').value = formatTime(activeList.speech.total.duration * 1000);
  }

  byId('speech-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const activeList = activeSpeakerList(meeting);
    const name = byId('speech-list-name').value.trim();
    const each = Number(byId('speech-each').value);
    const total = parseDurationInput(byId('speech-total').value);
    if (!name) {
      report('请输入发言名单名称。', true);
      return;
    }
    if (!Number.isInteger(each) || each < 1 || each > MAX_TIMER_SECONDS) {
      report('每位发言时长须为 1 秒至 23 小时 59 分 59 秒的整数。', true);
      return;
    }
    if (!Number.isInteger(total) || total < 0 || total > MAX_TIMER_SECONDS) {
      report('全组时长格式应为 分:秒 或 时:分:秒，且不超过 23 小时 59 分 59 秒。', true);
      return;
    }
    activeList.name = name;
    activeList.speech = createSpeech(each, total);
    byId('speech-settings').open = false;
    setSpeechFields();
    meetingChanged('speakers', true, activeList.id);
    renderSpeakers();
    report('发言时长与名单已应用');
  });

  /* ================= 席位与拼音排序 ================= */
  function renderSeats() {
    byId('seat-total').textContent = `${meeting.seats.length} 个席位`;
    byId('present-all').disabled = !meeting.seats.some((seat) => seat.status === 'pending');
    const nextSeatTrieKey = meeting.seats.map(({ name }) => `${name.length}:${name}`).join('\n');
    if (nextSeatTrieKey !== seatTrieKey) {
      seatTrieKey = nextSeatTrieKey;
      seatTrieDirty = true;
    }
    const list = byId('seat-list');
    list.replaceChildren();
    if (!meeting.seats.length) list.append(element('li', '请点击编辑添加席位', 'empty'));
    meeting.seats.forEach((seat, index) => {
      const actions = element('div', '', 'record-actions');
      const setStatus = (value) => {
        seat.status = value;
        status.value = value;
        row.classList.toggle('bold', canVote(seat));
        name.setAttribute('aria-pressed', String(canVote(seat)));
        byId('present-all').disabled = !meeting.seats.some((entry) => entry.status === 'pending');
        meetingChanged('seats');
        renderVotes();
      };
      const status = selectField(ATTENDANCE, seat.status, `${seat.name} 的出席状态`, setStatus);
      const name = actionButton(seat.name, `${seat.name} 点名`, () => setStatus(canVote(seat) ? 'absent' : 'present'));
      name.className = 'record-name';
      name.setAttribute('aria-pressed', String(canVote(seat)));
      actions.append(status);
      actions.append(actionButton('移除', `移除 ${seat.name}`, () => {
        meeting.seats.splice(index, 1);
        meetingChanged('seats');
        renderSeats();
        renderVotes();
      }));
      const row = recordRow(name, actions);
      row.classList.toggle('bold', canVote(seat));
      list.append(row);
    });
  }

  byId('seat-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const field = byId('seat-name');
    const name = field.value.trim();
    if (!name || meeting.seats.length >= 500) return;
    if (meeting.seats.some((seat) => seat.name === name)) {
      report('该席位已存在。', true);
      return;
    }
    report();
    meeting.seats.push({ name, status: 'pending' });
    field.value = '';
    meetingChanged('seats');
    renderSeats();
    renderVotes();
    field.focus();
  });
  const seatEditor = byId('seat-editor');
  const bulkNames = byId('seat-bulk-names');
  seatEditor.querySelector('summary').addEventListener('click', () => {
    if (!seatEditor.open) bulkNames.value = meeting.seats.map(({ name }) => name).join('\n');
  });
  byId('seat-sort-pinyin').addEventListener('click', () => {
    const names = [...new Set(bulkNames.value.split('\n').map((name) => name.trim()).filter(Boolean))];
    if (names.length < 2) return;
    bulkNames.value = sortSeatNamesByPinyin(names).join('\n');
  });
  byId('seat-bulk-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const names = [...new Set(bulkNames.value.split('\n').map((name) => name.trim()).filter(Boolean))];
    if (names.length > 500 || names.some((name) => name.length > 100)) {
      report('最多可设置 500 个席位，每个名称最多输入 100 个字符。', true);
      return;
    }
    const existing = new Map(meeting.seats.map((seat) => [seat.name, seat]));
    meeting.seats = names.map((name) => existing.get(name) ?? { name, status: 'pending' });
    report();
    seatEditor.open = false;
    meetingChanged('seats');
    renderSeats();
    renderVotes();
    seatEditor.querySelector('summary').focus();
  });
  byId('present-all').addEventListener('click', () => {
    for (const seat of meeting.seats) {
      if (seat.status === 'pending') seat.status = 'present';
    }
    meetingChanged('seats');
    renderSeats();
    renderVotes();
  });

  /* ================= 投票与按票态分组排序 ================= */
  let rollCallSeat = null;
  let viewedRound;
  let editingVote = null;
  const rollCall = byId('roll-call');
  const rollCallStart = byId('roll-call-start');
  const votePicker = byId('vote-picker');
  const roundPicker = byId('vote-round-picker');
  const startRoundButton = byId('start-vote-round');
  const carryRoundButton = byId('carry-vote-round');
  const voteDialog = byId('vote-dialog');
  const voteTitle = byId('vote-title');
  const voteRule = byId('vote-rule');
  const voteTarget = byId('vote-target');
  const voteSortToggle = byId('vote-sort-toggle');
  const BALLOT_ORDER = { pending: 0, yes: 1, no: 2, abstain: 3 };

  voteSortToggle.addEventListener('click', () => {
    voteGroupByBallot = !voteGroupByBallot;
    voteSortToggle.setAttribute('aria-pressed', String(voteGroupByBallot));
    voteSortToggle.textContent = voteGroupByBallot ? '当前：按票态分组（未投→赞→反→弃）' : '按票态分组排序';
    renderVotes();
  });

  function option(value, label) {
    const node = element('option', label);
    node.value = value;
    return node;
  }

  const selectedVote = () => meeting.votes.find(({ id }) => id === meeting.selectedVoteId);
  const selectedRound = (vote = selectedVote()) => vote?.rounds[(viewedRound ?? vote.rounds.length) - 1];
  const roundName = (round, index) => `第 ${index + 1} 轮${round.kind === 'carry' ? ' · 补录' : ''}`;

  function pendingVoter(after = null) {
    const round = selectedRound();
    if (!round || round.closed) return null;
    const start = after ? round.records.indexOf(after) + 1 : 0;
    return round.records.slice(start).find(({ status }) => status === 'pending');
  }

  function showVoter(seat) {
    rollCallSeat = seat;
    rollCall.hidden = false;
    const abstainBtn = rollCall.querySelector('[data-ballot="abstain"]');
    const abstainBlocked = seat.canAbstain === false;
    if (abstainBtn) {
      abstainBtn.disabled = abstainBlocked;
      abstainBtn.title = abstainBlocked ? '出席并投票的席位不得弃权' : '';
    }
    byId('roll-call-seat').textContent = seat.name;
    const note = byId('roll-call-note');
    note.hidden = !abstainBlocked;
    note.textContent = abstainBlocked ? '（出席并投票 · 不得弃权）' : '';
    rollCallStart.disabled = true;
    rollCall.focus();
  }

  function stopRollCall() {
    rollCallSeat = null;
    rollCall.hidden = true;
    const abstainBtn = rollCall.querySelector('[data-ballot="abstain"]');
    if (abstainBtn) {
      abstainBtn.disabled = false;
      abstainBtn.title = '';
    }
    byId('roll-call-seat').textContent = '';
    const note = byId('roll-call-note');
    note.hidden = true;
    note.textContent = '';
    rollCallStart.disabled = !pendingVoter();
  }

  function advanceRollCall(seat) {
    const next = pendingVoter(seat);
    if (next) showVoter(next);
    else {
      stopRollCall();
      const remaining = selectedRound().records.filter(({ status }) => status === 'pending').length;
      report(remaining ? `已唱至名单末尾，还有 ${remaining} 席未投，可继续逐席计票。` : '出席席位已全部计票。');
      (remaining ? rollCallStart : byId('close-vote-round')).focus();
    }
  }

  function recordBallot(ballot) {
    const seat = rollCallSeat;
    if (!seat) return;
    if (ballot === 'abstain' && seat.canAbstain === false) {
      report('出席并投票的席位不得弃权。', true);
      return;
    }
    if (ballot !== 'skip') {
      seat.status = ballot;
      meetingChanged('vote');
    }
    advanceRollCall(seat);
    renderVotes();
  }

  rollCallStart.addEventListener('click', () => {
    const first = pendingVoter();
    if (first) {
      report();
      showVoter(first);
    }
  });
  byId('roll-call-stop').addEventListener('click', () => {
    stopRollCall();
    rollCallStart.focus();
  });
  const ballotKeys = new Map();
  for (const button of rollCall.querySelectorAll('[data-ballot]')) {
    ballotKeys.set(button.dataset.key, button.dataset.ballot);
    button.addEventListener('click', () => recordBallot(button.dataset.ballot));
  }
  rollCall.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.repeat || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      stopRollCall();
      rollCallStart.focus();
    } else if (ballotKeys.has(event.key)) {
      event.preventDefault();
      recordBallot(ballotKeys.get(event.key));
    }
  });

  function updateVoteTotal() {
    const vote = selectedVote();
    const round = selectedRound(vote);
    if (!round) return;
    const { tally, target, result } = summarizeVoteRound(vote, round);
    byId('vote-round-state').textContent = round.closed ? result ? `已封票 · ${result}` : '已封票' : '进行中';
    byId('vote-round-state').dataset.open = String(!round.closed);
    setTally(byId('vote-tally'), VOTES, ['yes', 'no', 'abstain', 'pending'], tally, target);
    rollCallStart.disabled = Boolean(rollCallSeat) || !tally.pending || round.closed;
  }

  function renderVotes() {
    const vote = selectedVote();
    const round = selectedRound(vote);
    votePicker.replaceChildren(...meeting.votes.map(({ id, title }) => {
      const row = element('li', '', 'list-item');
      const button = element('button', title, 'vote-agenda-item list-item-content');
      button.type = 'button';
      button.dataset.voteId = id;
      if (id === meeting.selectedVoteId) row.classList.add('bold');
      if (id === meeting.selectedVoteId) button.setAttribute('aria-current', 'true');
      row.append(element('span', '', 'list-item-indicator'), button);
      return row;
    }));
    byId('vote-empty').hidden = Boolean(vote);
    byId('vote-panel').hidden = !vote;
    if (!vote) return;
    const latest = vote.rounds.at(-1);
    const canStart = (!viewedRound || viewedRound === vote.rounds.length) && (!latest || latest.closed);
    const hasAttendance = meeting.seats.some(canVote);
    byId('vote-name').textContent = vote.title;
    byId('vote-rule-summary').textContent = VOTE_RULES[vote.rule] + (vote.rule === 'fixed' ? ` · ${vote.target} 票` : '');
    byId('edit-vote').hidden = Boolean(latest);
    byId('vote-round-label').hidden = !latest;
    roundPicker.replaceChildren(...vote.rounds.map((entry, index) => option(index + 1, roundName(entry, index))));
    roundPicker.value = viewedRound ?? vote.rounds.length;
    startRoundButton.textContent = latest ? '重新表决' : '开始第 1 轮';
    startRoundButton.hidden = !canStart;
    startRoundButton.disabled = !hasAttendance;
    carryRoundButton.hidden = !canStart || !latest?.closed || !latest.records.some(({ status }) => status === 'pending');
    byId('vote-need-attendance').hidden = !canStart || hasAttendance;
    byId('vote-round-panel').hidden = !round;
    byId('vote-round-state').hidden = !round;
    byId('export-round-csv').hidden = !round || !round.closed;
    byId('close-vote-round').hidden = !round || round.closed;
    rollCallStart.hidden = !round || round.closed;
    if (!round) return;
    updateVoteTotal();
    const list = byId('vote-list');
    list.replaceChildren();
    const displayRecords = voteGroupByBallot
      ? round.records.map((entry, idx) => ({ entry, idx }))
        .sort((a, b) => (BALLOT_ORDER[a.entry.status] - BALLOT_ORDER[b.entry.status]) || (a.idx - b.idx))
        .map(({ entry }) => entry)
      : round.records;
    for (const seat of displayRecords) {
      const actions = element('div', '', 'record-actions');
      const row = recordRow(seat.name, actions, seat.status);
      if (round.closed) {
        actions.append(element('span', VOTES[seat.status]));
      } else {
        const picker = selectField(VOTES, seat.status, `${seat.name} 的投票`, (value) => {
          if (value === 'abstain' && seat.canAbstain === false) {
            picker.value = seat.status;
            report('出席并投票的席位不得弃权。', true);
            return;
          }
          seat.status = value;
          row.dataset.status = value;
          meetingChanged('vote');
          if (seat === rollCallSeat && value !== 'pending') advanceRollCall(seat);
          updateVoteTotal();
          if (voteGroupByBallot) renderVotes();
        });
        if (seat.canAbstain === false) {
          const abstainOpt = picker.querySelector('option[value="abstain"]');
          if (abstainOpt) {
            abstainOpt.disabled = true;
            abstainOpt.textContent = '弃权（不得弃权）';
          }
          picker.title = '出席并投票的席位不得弃权';
        }
        actions.append(picker);
      }
      list.append(row);
    }
  }

  function changeVoteView(round, edited = false) {
    viewedRound = round;
    stopRollCall();
    report();
    meetingChanged(undefined, edited);
    renderVotes();
  }

  votePicker.addEventListener('click', (event) => {
    const item = event.target.closest('button[data-vote-id]');
    if (!item || item.dataset.voteId === meeting.selectedVoteId) return;
    meeting.selectedVoteId = item.dataset.voteId;
    changeVoteView();
    votePicker.querySelector('[aria-current="true"]').focus();
  });
  roundPicker.addEventListener('change', () => changeVoteView(Number(roundPicker.value)));

  function showVoteDialog(vote) {
    editingVote = vote ?? null;
    byId('vote-dialog-label').textContent = vote ? '编辑表决' : '新建表决';
    byId('save-vote').firstChild.textContent = vote ? '保存表决' : '创建表决';
    voteTitle.value = vote?.title ?? '';
    voteTitle.setCustomValidity('');
    const rules = Object.entries(VOTE_RULES).filter(([rule]) => rule !== 'legacy-two-thirds' || vote?.rule === rule);
    voteRule.replaceChildren(...rules.map(([rule, label]) => option(rule, label)));
    voteRule.value = vote?.rule ?? 'voting-majority';
    voteTarget.value = vote?.target ?? '';
    refreshVoteRule();
    voteDialog.showModal();
    voteTitle.focus();
  }

  function refreshVoteRule() {
    voteTarget.disabled = byId('vote-target-label').hidden = voteRule.value !== 'fixed';
  }

  byId('new-vote').addEventListener('click', () => showVoteDialog());
  byId('edit-vote').addEventListener('click', () => showVoteDialog(selectedVote()));
  byId('cancel-vote').addEventListener('click', () => voteDialog.close());
  voteTitle.addEventListener('input', () => voteTitle.setCustomValidity(''));
  voteRule.addEventListener('change', refreshVoteRule);
  byId('vote-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const title = voteTitle.value.trim();
    if (!title) {
      voteTitle.setCustomValidity('请输入表决议题。');
      voteTitle.reportValidity();
      return;
    }
    const vote = editingVote ?? { id: crypto.randomUUID(), rounds: [] };
    Object.assign(vote, { title, rule: voteRule.value, target: voteTarget.disabled ? null : voteTarget.valueAsNumber });
    if (!editingVote) meeting.votes.push(vote);
    meeting.selectedVoteId = vote.id;
    voteDialog.close();
    changeVoteView(undefined, true);
    (startRoundButton.disabled ? votePicker.querySelector('[aria-current="true"]') : startRoundButton).focus();
  });

  function beginRound(kind) {
    if (!startVoteRound(selectedVote(), meeting.seats.filter(canVote).map(({ name, status }) => ({ name, status })), kind)) return;
    changeVoteView(undefined, true);
    rollCallStart.focus();
  }

  startRoundButton.addEventListener('click', () => beginRound('fresh'));
  carryRoundButton.addEventListener('click', () => beginRound('carry'));
  byId('close-vote-round').addEventListener('click', () => {
    const round = selectedRound();
    const pending = round.records.filter(({ status }) => status === 'pending').length;
    if (!window.confirm(pending ? `还有 ${pending} 席未投。确认封票并保存本轮记录？` : '确认封票并保存本轮结果？')) return;
    round.closed = true;
    stopRollCall();
    report();
    meetingChanged('vote');
    renderVotes();
    roundPicker.focus();
  });

  /* ================= 会议文件：PDF / 图片 / Markdown、原地覆盖替换与原文件保存 ================= */
  const filePager = byId('file-pager');
  const filePrevious = byId('file-prev');
  const fileNext = byId('file-next');
  const fileMdPager = byId('file-md-pager');
  const fileMdPreview = byId('file-md-preview');
  const replaceInput = byId('replace-file-input');

  function syncMarkdownScroll(file, ratio) {
    const nextRatio = Math.max(0, Math.min(1, ratio));
    if (file.frame?.kind === 'markdown' && file.scrollRatio === nextRatio) return;
    file.scrollRatio = nextRatio;
    if (file.frame && file.frame.kind === 'markdown') {
      file.frame = { ...file.frame, scrollRatio: file.scrollRatio };
      if (linked && published?.mode === 'files' && publishedFile === file) {
        published = { ...published, file: file.frame };
        if (!blackout && !frozen) {
          airChanged({
            key: file.frame.key,
            version: file.frame.version ?? 1,
            scrollRatio: file.scrollRatio,
          });
        }
      }
      if (mode === 'files' && selectedFile === file) updatePreview();
    }
  }

  let mdScrollTimer = null;
  let mdSuppressScroll = false;
  let mdSuppressTimer = null;

  function setLocalPreviewScrollTop(targetTop) {
    mdSuppressScroll = true;
    clearTimeout(mdSuppressTimer);
    fileMdPreview.scrollTop = targetTop;
    mdSuppressTimer = setTimeout(() => {
      mdSuppressScroll = false;
    }, 120);
  }

  function stepLocalMarkdown(direction) {
    if (selectedFile?.kind !== 'markdown' || !selectedFile.frame) return;
    const maxScroll = Math.max(0, fileMdPreview.scrollHeight - fileMdPreview.clientHeight);
    if (maxScroll <= 0) return;
    const delta = Math.max(100, Math.round(fileMdPreview.clientHeight * 0.8)) * direction;
    const nextTop = Math.max(0, Math.min(maxScroll, fileMdPreview.scrollTop + delta));
    clearTimeout(mdScrollTimer);
    setLocalPreviewScrollTop(nextTop);
    syncMarkdownScroll(selectedFile, nextTop / maxScroll);
  }

  byId('file-md-prev').addEventListener('click', () => stepLocalMarkdown(-1));
  byId('file-md-next').addEventListener('click', () => stepLocalMarkdown(1));
  fileMdPreview.addEventListener('scroll', () => {
    const targetFile = selectedFile;
    if (mdSuppressScroll || targetFile?.kind !== 'markdown' || !targetFile.frame) return;
    clearTimeout(mdScrollTimer);
    mdScrollTimer = setTimeout(() => {
      if (selectedFile !== targetFile || !targetFile.frame) return;
      const maxScroll = fileMdPreview.scrollHeight - fileMdPreview.clientHeight;
      const ratio = maxScroll > 0 ? fileMdPreview.scrollTop / maxScroll : 0;
      syncMarkdownScroll(targetFile, ratio);
    }, 150);
  });

  function refreshFileControls() {
    const file = selectedFile;
    filePager.hidden = file?.kind !== 'pdf' || !file.frame;
    if (!filePager.hidden) {
      const { page, pageCount } = file.frame;
      byId('file-page-number').textContent = `第 ${page} / ${pageCount} 页`;
      filePrevious.disabled = file.loading || page === 1;
      fileNext.disabled = file.loading || page === pageCount;
    }
    fileMdPager.hidden = file?.kind !== 'markdown' || !file.frame;
    if (!fileMdPager.hidden) {
      const renderKey = `${file.localKey}:${file.frame.version ?? 1}`;
      if (fileMdPreview.dataset.renderedKey !== renderKey) {
        clearTimeout(mdScrollTimer);
        // nosemgrep: console-lite-no-raw-html-dom (html 来自 renderSafeMarkdown 净化输出)
        fileMdPreview.innerHTML = file.frame.html || '';
        fileMdPreview.dataset.renderedKey = renderKey;
        const maxScroll = Math.max(0, fileMdPreview.scrollHeight - fileMdPreview.clientHeight);
        setLocalPreviewScrollTop(Math.round(maxScroll * Math.max(0, Math.min(1, file.scrollRatio ?? 0))));
      }
    } else {
      clearTimeout(mdScrollTimer);
      fileMdPreview.dataset.renderedKey = '';
    }
    byId('file-status').textContent = file?.loading ? `正在准备 ${file.name}…` : file?.error ?? '';
    byId('file-status').dataset.error = String(Boolean(file?.error));
  }

  async function saveOriginalFile(file) {
    try {
      if (desktop && file.id) {
        const savedPath = await desktop.exportAttachment(file.id, file.name);
        if (savedPath) report(`已保存 ${file.name}`);
        return;
      }
      if (!file.source) {
        report('无法导出此文件。', true);
        return;
      }
      const url = URL.createObjectURL(file.source);
      const link = element('a');
      link.href = url;
      link.download = file.name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      report(`已下载 ${file.name}`);
    } catch (error) {
      reportDocumentError(error);
    }
  }

  async function replaceLocalFile(target, source) {
    const detected = detectLocalFileKind(source);
    if (!detected || detected.kind !== target.kind) {
      report('原地替换文件时必须选择相同类型的文件。', true);
      return;
    }
    const maxBytes = detected.kind === 'markdown' ? MAX_MARKDOWN_BYTES : MAX_ATTACHMENT_BYTES;
    if (source.size <= 0 || source.size > maxBytes) {
      report(detected.kind === 'markdown' ? 'Markdown 文档不能超过 10 MB。' : '单个文件不能超过 100 MB。', true);
      return;
    }
    const bytes = new Uint8Array(await source.arrayBuffer());
    const checkSlice = detected.kind === 'markdown' ? bytes : bytes.subarray(0, 16);
    if (!matchesMagic(checkSlice, detected.type, detected.kind)) {
      report('替换文件内容无效或已损坏。', true);
      return;
    }
    // 先完成桌面端附件写入，持久化成功后再替换内存状态，避免写入失败导致原文件半途损坏。
    const nextId = desktop ? await desktop.putAttachment(bytes) : target.id;
    if (target === selectedFile) clearPdfPageCache();
    releaseFile(target);
    target.prepareSeq = ++prepareSeq;
    target.loading = false;
    target.document = null;
    target.frame = null;
    target.source = source;
    target.type = detected.type;
    target.page = 1;
    target.scrollRatio = 0;
    target.version = (target.version ?? 1) + 1;
    target.id = nextId;
    if (desktop) save();
    report(`已更新 ${target.name}`);
    renderFiles();
    await prepareFile(target, 1);
  }

  replaceInput.addEventListener('change', () => {
    const [incoming] = replaceInput.files;
    const target = replaceTargetFile;
    replaceInput.value = '';
    replaceTargetFile = null;
    if (!incoming || !target || !files.includes(target)) return;
    fileWrites = fileWrites.then(() => replaceLocalFile(target, incoming)).catch((error) => {
      renderFiles();
      reportDocumentError(error);
    });
  });

  byId('file-search').addEventListener('input', (event) => {
    fileSearch = event.target.value;
    renderFiles();
  });

  function renderFiles() {
    byId('file-search-wrap').hidden = files.length <= 1 && !fileSearch;
    const list = byId('stage-file-list');
    list.replaceChildren();
    const query = fileSearch.trim().toLowerCase();
    const filtered = query
      ? files.filter((file) => file.name.toLowerCase().includes(query) || file.type.toLowerCase().includes(query))
      : files;
    if (!filtered.length) {
      list.append(element('li', query ? '无搜索结果' : '无文件', 'empty'));
      refreshFileControls();
      return;
    }
    for (const file of filtered) {
      const open = actionButton(file.name, `预览 ${file.name}`, () => selectFile(file));
      open.className = 'file-name';
      const replaceBtn = actionButton('替换', `替换 ${file.name}`, () => {
        replaceTargetFile = file;
        replaceInput.accept = file.kind === 'pdf' ? '.pdf,application/pdf'
          : file.kind === 'markdown' ? '.md,.markdown,text/markdown'
            : 'image/png,image/jpeg,image/gif,image/webp,image/bmp';
        replaceInput.click();
      });
      const saveBtn = actionButton('保存', `保存 ${file.name}`, () => { void saveOriginalFile(file); });
      const remove = actionButton('移除', `移除 ${file.name}`, () => {
        const index = files.indexOf(file);
        if (index !== -1) files.splice(index, 1);
        const wasPublished = publishedFile === file;
        if (wasPublished) {
          publishedFile = null;
          if (published?.mode === 'files') published = null;
          if (frozen?.mode === 'files') frozen = null;
          airChanged();
        }
        if (file === selectedFile) clearPdfPageCache();
        releaseFile(file);
        selectFile(selectedFile === file ? files[0] ?? null : selectedFile);
        if (wasPublished) report('已移除正在投影的文件，已清除文件投影。');
        if (desktop) save();
      });
      const actions = element('div', '', 'record-actions');
      actions.append(replaceBtn, saveBtn, remove);
      list.append(recordRow(open, actions, selectedFile === file ? 'current' : ''));
    }
    refreshFileControls();
  }

  function releaseFile(file) {
    if (file.document) {
      file.document.then((documentProxy) => {
        clearPdfPageCache(documentProxy);
        return documentProxy.destroy();
      }).catch(() => {});
    }
  }

  function selectFile(file) {
    if (selectedFile !== file) clearPdfPageCache();
    clearTimeout(mdScrollTimer);
    selectedFile = file;
    renderFiles();
    updatePreview();
    if (file && !file.frame) void prepareFile(file, file.page);
    if (desktop) save(false);
  }

  async function prepareFile(file, page) {
    if (!files.includes(file)) return;
    if (file.loading && file.loadingPage === page) return;
    const seq = ++prepareSeq;
    file.prepareSeq = seq;
    file.loading = true;
    file.loadingPage = page;
    file.error = '';
    if (selectedFile === file) {
      refreshFileControls();
      if (mode === 'files') byId('publish').disabled = true;
    }
    // 按单文件序号判断过期，避免切换查看其他文件时误丢弃正在后台准备或替换投影中的文件。
    const stale = () => !files.includes(file) || file.prepareSeq !== seq;
    try {
      if (!file.source) {
        const bytes = await desktop.readAttachment(file.id);
        if (stale()) return;
        file.source = new File([bytes], file.name, { type: file.type });
      }
      if (file.kind === 'pdf') {
        file.document ??= openPdf(file.source).catch((error) => {
          file.document = null;
          throw error;
        });
        const documentProxy = await file.document;
        if (stale()) return;
        page = Math.min(page, documentProxy.numPages);
        const src = await renderPdfPage(documentProxy, page);
        if (stale()) return;
        file.page = page;
        file.frame = { kind: 'pdf', name: file.name, src, page, pageCount: documentProxy.numPages, version: file.version ?? 1 };
      } else if (file.kind === 'markdown') {
        const bytes = new Uint8Array(await file.source.arrayBuffer());
        if (stale()) return;
        const html = renderSafeMarkdown(decodeMarkdownBytes(bytes));
        file.frame = { kind: 'markdown', key: file.localKey, name: file.name, html, scrollRatio: file.scrollRatio ?? 0, version: file.version ?? 1 };
      } else {
        const src = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file.source);
        });
        if (stale()) return;
        file.frame = { kind: 'image', name: file.name, src, version: file.version ?? 1 };
      }
      if (linked && published?.mode === 'files' && publishedFile === file) {
        published = { ...published, file: file.frame };
        airChanged();
      }
      if (desktop && files.includes(file)) save(false);
    } catch (error) {
      if (stale()) return;
      console.warn('Unable to prepare projection file:', error);
      file.error = error?.name === 'PasswordException' ? '请先在本地解锁 PDF，再重新选择。'
        : file.kind === 'pdf' ? '无法显示此 PDF，请检查文件或重新导出。'
          : file.kind === 'markdown' ? '无法读取此 Markdown 文档。' : '读取图片失败，请重新选择。';
    } finally {
      if (file.prepareSeq === seq) file.loading = false;
      if (selectedFile === file) {
        refreshFileControls();
        if (mode === 'files') updatePreview();
      }
    }
  }

  async function addFiles(incoming) {
    let first = null;
    let skipped = false;
    let tooLarge = false;
    for (const source of incoming) {
      const detected = detectLocalFileKind(source);
      if (!detected) {
        skipped = true;
        continue;
      }
      const maxBytes = detected.kind === 'markdown' ? MAX_MARKDOWN_BYTES : MAX_ATTACHMENT_BYTES;
      if (source.size <= 0 || source.size > maxBytes) {
        tooLarge = true;
        continue;
      }
      const rawBytes = detected.kind === 'markdown'
        ? new Uint8Array(await source.arrayBuffer())
        : new Uint8Array(await source.slice(0, 16).arrayBuffer());
      if (!matchesMagic(rawBytes, detected.type, detected.kind)) {
        skipped = true;
        continue;
      }
      const payload = desktop
        ? (detected.kind === 'markdown' ? rawBytes : new Uint8Array(await source.arrayBuffer()))
        : null;
      const id = desktop ? await desktop.putAttachment(payload) : null;
      const file = {
        id,
        localKey: crypto.randomUUID(),
        name: source.name,
        source,
        type: detected.type,
        kind: detected.kind,
        page: 1,
        scrollRatio: 0,
        version: 1,
      };
      files.push(file);
      first ??= file;
      if (desktop) save();
    }
    if (tooLarge) report('单个文件不能超过允许上限（PDF/图片 100 MB，Markdown 10 MB）。', true);
    else report(skipped ? '请选择有效的 PDF、Markdown (.md) 或支持的图片格式。' : '', skipped);
    if (first) selectFile(first);
  }

  function queueFiles(incoming) {
    const chosen = [...incoming];
    fileWrites = fileWrites.then(() => addFiles(chosen)).catch((error) => {
      renderFiles();
      reportDocumentError(error);
    });
  }

  function flipPage(offset) {
    const file = selectedFile;
    if (!file?.frame?.page || file.loading) return;
    const page = file.frame.page + offset;
    if (page >= 1 && page <= file.frame.pageCount) void prepareFile(file, page);
  }

  filePrevious.addEventListener('click', () => flipPage(-1));
  fileNext.addEventListener('click', () => flipPage(1));
  document.addEventListener('keydown', (event) => {
    if (mode !== 'files' || event.altKey || event.ctrlKey || event.metaKey
        || event.isComposing || event.target.closest('input, textarea, select, [contenteditable]')) return;
    if (selectedFile?.frame?.page && (event.key === 'PageUp' || event.key === 'PageDown')) {
      event.preventDefault();
      flipPage(event.key === 'PageUp' ? -1 : 1);
    } else if (selectedFile?.kind === 'markdown' && (event.key === 'PageUp' || event.key === 'PageDown')) {
      event.preventDefault();
      stepLocalMarkdown(event.key === 'PageUp' ? -1 : 1);
    }
  });

  const picker = byId('stage-files');
  const drop = document.querySelector('[data-editor="files"]');
  const dropLabel = byId('file-drop');
  picker.addEventListener('change', () => {
    queueFiles(picker.files);
    picker.value = '';
  });
  drop.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropLabel.dataset.active = 'true';
  });
  drop.addEventListener('dragleave', () => { dropLabel.dataset.active = 'false'; });
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    dropLabel.dataset.active = 'false';
    queueFiles(event.dataTransfer.files);
  });

  function refreshEditor() {
    syncCompatFields(meeting);
    for (const [id, key] of Object.entries(textFields)) byId(id).value = meeting[key];
    byId('timer-label').value = activeTimer(meeting).label;
    setTimerFields();
    setSpeechFields();
    refreshTimerControls();
    renderTimerList();
    renderHome();
    renderSpeakers();
    renderSeats();
    renderVotes();
    renderFiles();
  }

  const importInput = byId('import-file');
  byId('import').addEventListener('click', () => {
    byId('browser-files').open = false;
    importInput.click();
  });
  importInput.addEventListener('change', async () => {
    const [file] = importInput.files;
    if (!file) return;
    try {
      if (file.size > MAX_IMPORT_JSON_BYTES) {
        report('无法导入会议，文件大小不能超过 16 MB。', true);
        return;
      }
      const next = readMeeting(JSON.parse(await file.text()));
      if (!window.confirm('导入会替换当前会议。继续导入？')) return;
      meeting = next;
      linked = false;
      viewedRound = undefined;
      editingSpeakerIndex = null;
      timerSearch = '';
      speakerListSearch = '';
      fileSearch = '';
      byId('timer-search').value = '';
      byId('speaker-list-search').value = '';
      byId('file-search').value = '';
      clearPdfPageCache();
      files.forEach(releaseFile);
      files.splice(0, files.length);
      selectedFile = null;
      publishedFile = null;
      if (published?.mode === 'files') published = null;
      if (frozen?.mode === 'files') frozen = null;
      stopRollCall();
      refreshEditor();
      selectMode(mode);
      meetingChanged();
      airChanged();
      report('已导入会议');
    } catch {
      report('无法导入会议，请选择本地版导出的 JSON 文件。', true);
    } finally {
      importInput.value = '';
    }
  });
  function safeExportBaseName(fallback = 'Console-Lite-Meeting') {
    const raw = typeof meeting.title === 'string' ? meeting.title : '';
    const wellFormed = typeof raw.toWellFormed === 'function' ? raw.toWellFormed() : raw;
    const cleaned = wellFormed
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\uFFFD]/g, '_')
      .trim()
      .replace(/^\.+/, '')
      .replace(/[. ]+$/, '')
      .trim();
    return Array.from(cleaned).slice(0, 60).join('').replace(/[. ]+$/, '').trim() || fallback;
  }

  async function saveExportedText(defaultName, contents, mimeType, kind, successMessage) {
    try {
      if (desktop) {
        const saved = await desktop.exportText(defaultName, contents, kind);
        if (saved) report(successMessage);
        return;
      }
      const url = URL.createObjectURL(new Blob([contents], { type: mimeType }));
      const link = element('a');
      link.href = url;
      link.download = defaultName;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      report(successMessage);
    } catch (error) {
      reportDocumentError(error);
    }
  }

  function exportRecordHtml() {
    const record = buildLocalMeetingRecord(exportMeeting(meeting), files);
    const html = meetingRecordHtml(record);
    return saveExportedText(`${safeExportBaseName()}-会议记录.html`, html, 'text/html;charset=utf-8', 'html', '已导出会议记录 (HTML)');
  }

  function exportAllBallotsCsv() {
    const record = buildLocalMeetingRecord(exportMeeting(meeting), files);
    if (!record.rounds.length) {
      report('暂无已封票的表决记录可导出。', true);
      return Promise.resolve();
    }
    const csv = ballotCsv(record.title, record.rounds);
    return saveExportedText(`${safeExportBaseName()}-表决记录.csv`, csv, 'text/csv;charset=utf-8', 'csv', '已导出表决记录 (CSV)');
  }

  function exportSelectedRoundCsv() {
    const vote = selectedVote();
    const round = selectedRound(vote);
    if (!vote || !round || !round.closed) {
      report('请先封票后再导出本轮表决记录。', true);
      return Promise.resolve();
    }
    const roundNumber = vote.rounds.indexOf(round) + 1;
    const title = meeting.title.trim() || '未命名会议';
    const csv = ballotCsv(title, [buildLocalRecordedRound(vote, round, roundNumber)]);
    return saveExportedText(`${safeExportBaseName()}-第${roundNumber}轮.csv`, csv, 'text/csv;charset=utf-8', 'csv', `已导出第 ${roundNumber} 轮表决记录 (CSV)`);
  }

  byId('export').addEventListener('click', () => {
    byId('browser-files').open = false;
    const serialized = JSON.stringify(exportMeeting(meeting), null, 2);
    const url = URL.createObjectURL(new Blob([serialized], { type: 'application/json' }));
    const link = element('a');
    link.href = url;
    link.download = 'Console-Lite-Meeting.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    report('已发起会议文件下载');
  });
  byId('export-record-html').addEventListener('click', () => {
    byId('browser-files').open = false;
    void exportRecordHtml();
  });
  byId('export-ballots-csv').addEventListener('click', () => {
    byId('browser-files').open = false;
    void exportAllBallotsCsv();
  });
  byId('export-round-csv').addEventListener('click', () => {
    void exportSelectedRoundCsv();
  });

  function useDraft(value) {
    const draft = value?.draft;
    meeting = draft ? readMeeting(draft.meeting) : initialMeeting();
    viewedRound = undefined;
    editingSpeakerIndex = null;
    timerSearch = '';
    speakerListSearch = '';
    fileSearch = '';
    byId('timer-search').value = '';
    byId('speaker-list-search').value = '';
    byId('file-search').value = '';
    dirty = Boolean(value?.dirty);
    editCount = 0;
    clearPdfPageCache();
    files.forEach(releaseFile);
    const nextFiles = (draft?.files ?? []).map((file) => ({
      ...file,
      localKey: crypto.randomUUID(),
      kind: file.type === 'application/pdf' ? 'pdf' : file.type === 'text/markdown' ? 'markdown' : 'image',
      scrollRatio: 0,
      version: 1,
    }));
    files.splice(0, files.length, ...nextFiles);
    selectedFile = null;
    stopRollCall();
    byId('clear-projector').disabled = false;
    byId('clear-projector').click();
    refreshEditor();
    selectMode(draft?.mode ?? 'cover', false);
    const selected = files.find(({ id }) => id === draft?.selected);
    if (selected) selectFile(selected);
  }

  async function saveDocument(saveAs = false) {
    const rev = editCount;
    const progress = byId('document-progress');
    progress.textContent = '正在保存会议…';
    try {
      const filename = await desktop.save(snapshot(), saveAs);
      if (!filename) return false;
      if (editCount === rev) dirty = false;
      report(dirty ? `已保存 ${filename}。还有更改待保存。` : `已保存 ${filename}`);
      return true;
    } finally {
      progress.textContent = '';
    }
  }

  async function handleDocumentCommand(command, path) {
    pauseRecovery = command !== 'save' && command !== 'save-as';
    clearTimeout(recoveryTimer);
    try {
      await fileWrites;
      await lastRecovery.catch(() => {});
      if (command === 'flush') {
        await writeRecovery();
        desktop.closeReady(true);
        return;
      }
      if (command === 'save' || command === 'save-as') {
        await saveDocument(command === 'save-as');
        return;
      }
      if (command === 'export-record-html') {
        await exportRecordHtml();
        return;
      }
      if (command === 'export-ballots-csv') {
        await exportAllBallotsCsv();
        return;
      }
      if (dirty) {
        const choice = await desktop.confirmReplace();
        if (choice === 'cancel' || (choice === 'save' && (!await saveDocument() || dirty))) return;
      }
      if (command === 'open') {
        const opened = await desktop.open(path);
        if (opened) {
          useDraft(opened);
          report(opened.filename ? `已打开 ${opened.filename}` : '已导入本地版会议');
        }
      } else if (command === 'import-legacy-tar' || command === 'import-legacy-dir') {
        const imported = await desktop.importLegacy(command === 'import-legacy-dir' ? 'dir' : 'tar');
        if (imported) {
          useDraft(imported);
          const warn = imported.warnings?.length ? `（${imported.warnings.length} 条提示：${imported.warnings[0]}）` : '';
          report(`已从旧版数据导入「${meeting.title}」${warn}`);
        }
      } else if (command === 'new') {
        await desktop.clear();
        useDraft(null);
        byId('meeting-details').showModal();
      }
    } catch (error) {
      reportDocumentError(error);
      if (command === 'flush') desktop.closeReady(false);
    } finally {
      pauseRecovery = false;
      if (command !== 'flush') await writeRecovery().catch(reportDocumentError);
    }
  }

  showStorageStatus();
  if (desktop) {
    let documentActions = Promise.resolve();
    const projectionButtons = {
      preview: 'show-preview', publish: 'publish', freeze: 'freeze', blackout: 'blackout', 'clear-projection': 'clear-projector',
    };
    desktop.onCommand((command, path) => {
      if (Object.hasOwn(projectionButtons, command)) byId(projectionButtons[command]).click();
      else documentActions = documentActions.then(() => handleDocumentCommand(command, path));
    });
    desktop.onConnection((connected) => {
      nativeConnected = connected;
      refreshConnection();
    });
    useDraft(recovered);
    if (recovered?.error) report(`无法恢复上次会议：${recovered.error}`, true);
    else if (!recovered?.draft) void writeRecovery().catch(reportDocumentError);
    desktop.ready();
  } else {
    refreshEditor();
    refreshOnAir();
    selectMode('cover', false);
    setInterval(refreshConnection, 1000);
    window.addEventListener('pagehide', flushLocalSave);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushLocalSave();
    });
  }
  byId('console').hidden = false;
  setInterval(() => {
    for (const timer of meeting.timers) {
      if (timer.deadline !== null && remainingMs(timer) === 0) {
        timer.remainingMs = 0;
        timer.deadline = null;
        byId('timer-expired-notice').textContent = `计时结束：${timer.label || '计时器'}`;
        timerChanged(timer);
      }
    }
    for (const list of meeting.speakerLists) {
      if (settleSpeech(list.speech)) {
        meetingChanged('speakers', true, list.id);
        if (list.id === meeting.selectedSpeakerListId) refreshSpeechControls();
      }
    }
    if (mode === 'cover') renderHomeClocks();
    else if (mode === 'speakers') updateSpeechClocks(byId('speech-clocks'), activeSpeakerList(meeting).speech);
    else if (mode === 'timer') renderTimerReading();
    updateStageTime(preview, scene);
  }, 150);
}

const projectorToken = new URLSearchParams(location.hash.slice(1)).get('projector');
if (projectorToken) projectorApp(projectorToken);
else consoleApp();
