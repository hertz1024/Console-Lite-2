import {
  ATTENDANCE, CHANNEL_KEY, MAX_TIMER_SECONDS, MESSAGE_CHANNEL, MODES, MODE_ICONS, STORAGE_KEY,
  attendance, buildScene, buildVoteScene, canStartSpeech, canVote, createClock, createSpeech, exportMeeting, formatTime,
  freezeScene, initialMeeting, pauseSpeech, readMeeting, remainingMs, settleSpeech, speechStopTime, startSpeech,
} from './model.js';
import { openPdf, renderPdfPage } from './pdf.js';
import { startVoteRound, summarizeVoteRound, VOTES, VOTE_RULES } from './votes.js';

const byId = (id) => document.getElementById(id);
const desktop = window.consoleLite;
if (desktop) document.body.dataset.desktop = '';
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_IMPORT_JSON_BYTES = 16 * 1024 * 1024;

function matchesMagic(bytes, declaredType, isPdf) {
  if (isPdf) {
    if (bytes.length < 7) return false;
    const head = String.fromCharCode(...bytes.subarray(0, 8));
    return /^%PDF-[12]\.\d/.test(head);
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
  target.replaceChildren(icon('person'), counter);
  for (const [label, count] of [
    ['简单多数', counts.half], ['三分之二多数', counts.twoThirds], ['20%数', counts.twentyPercent],
  ]) {
    const item = element('div', '', 'counter-indicator');
    item.append(element('span', label, 'counter-indicator-hint'), element('span', count, 'counter-indicator-value'));
    target.append(item);
  }
}

function addStageRecords(body, records, moreLabel, vote = false) {
  const list = element('ul', '', 'stage-records');
  for (const record of records.slice(0, 18)) {
    const row = element('li');
    row.append(element('span', record.name));
    if (vote) row.append(element('span', VOTES[record.status], 'stage-ballot-name'));
    row.dataset.status = record.status ?? '';
    list.append(row);
  }
  body.classList.add('stage-record-body');
  body.append(list);
  if (records.length > 18) {
    body.append(element('p', `另有 ${records.length - 18} ${moreLabel}`, 'stage-meta'));
  }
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
  for (const status of ['yes', 'no', 'abstain']) {
    const segment = element('span');
    segment.dataset.status = status;
    segment.style.width = `${scene.tally[status] / scene.records.length * 100}%`;
    progress.append(segment);
  }
  if (scene.target && scene.target <= scene.records.length) {
    const marker = element('span', '', 'stage-vote-target');
    marker.style.left = `${scene.target / scene.records.length * 100}%`;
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
    title = MODES.speakers;
    glyph = MODE_ICONS.speakers;
    const records = scene.queue.map((name) => ({ name }));
    if (scene.speaker) records.unshift({ name: scene.speaker, status: 'current' });
    addStageRecords(body, records, '位候场');
    titleStrip.append(icon(glyph), element('h2', title));
    const active = element('div', '', 'stage-speaker-context');
    active.append(element('strong', scene.speaker || '等待发言'));
    if (scene.queue.length) active.append(element('span', `下一位 ${scene.queue[0]}`));
    counters.replaceWith(active);
    if (scene.speech) appendSpeechClocks(footer, scene.speech);
    return;
  } else if (scene.mode === 'files') {
    glyph = 'insert_drive_file';
    title = scene.file?.name || '文件';
    if (scene.file?.page) title += ` · ${scene.file.page} / ${scene.file.pageCount}`;
    body.classList.add('stage-file');
    counters.remove();
    if (scene.file) {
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
    addStageRecords(body, scene.records, '个席位', voting);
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
    const [minutes, seconds] = formatted.split(':');
    digits.replaceChildren(minutes, element('span', ':', 'stage-time-separator'), seconds);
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
    // The current operator and projector still communicate if storage is unavailable.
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
      frame = value;
      status.textContent = '';
      renderStage(stage, frame);
    });
    desktop.onFullscreen((fullscreen) => { controls.hidden = fullscreen; });
    desktop.ready();
    return;
  }
  document.addEventListener('fullscreenchange', () => { controls.hidden = !!document.fullscreenElement; });
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!owner || event.source !== owner || !expectedOrigin(event) || message?.channel !== MESSAGE_CHANNEL
        || message.token !== token || !['frame', 'status'].includes(message.type)) return;
    lastReply = Date.now();
    if (status.textContent) status.textContent = '';
    if (message.type === 'frame' && message.payload.revision !== revision) {
      revision = message.payload.revision;
      frame = message.payload.scene;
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
  let token = desktop ? null : storedSession(CHANNEL_KEY);
  if (!desktop && !token) {
    token = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, '0')).join('');
    setSession(CHANNEL_KEY, token);
  }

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
      // A missing previous projection starts with a blank output.
    }
  }
  let dirty = Boolean(recovered?.dirty);
  let editCount = 0;
  let recoveryTimer = null;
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

  function save(edited = true) {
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
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(meeting));
      storageIssue = false;
    } catch {
      storageIssue = true;
    }
    showStorageStatus();
  }

  function previewScene() {
    return mode === 'vote' ? buildVoteScene(meeting, meeting.selectedVoteId, viewedRound)
      : buildScene(meeting, mode, selectedFile?.frame);
  }

  function updatePreview() {
    scene = previewScene();
    renderStage(preview, scene);
    byId('publish').disabled = !scene || mode === 'files' && (!selectedFile?.frame || selectedFile.loading);
  }

  function renderHomeClocks() {
    const speaker = meeting.currentSpeaker || meeting.speakers[0];
    const { speech } = meeting;
    const speakerTime = remainingMs(speech.current, Math.min(Date.now(), speechStopTime(speech)));
    homeRow('home-speaker', speaker, speaker ? `${speaker}  ${formatTime(speakerTime)}` : '无活跃发言名单');
    const timer = meeting.timer;
    const timerActive = timer.deadline !== null || (timer.remainingMs > 0 && timer.remainingMs < timer.duration * 1000);
    homeRow('home-timer', timerActive, timerActive
      ? `${timer.label || '计时器'}  ${formatTime(remainingMs(timer))} / ${formatTime(timer.duration * 1000)}` : '无活跃计时器');
  }

  function homeRow(id, active, text) {
    const row = byId(id);
    if (row.textContent !== text) row.textContent = text;
    row.dataset.active = String(Boolean(active));
  }

  function renderHome() {
    renderHomeClocks();
    const active = meeting.votes.find((vote) => vote.rounds.at(-1)?.closed === false);
    const vote = active ? buildVoteScene(meeting, active.id) : null;
    document.querySelector('[data-navigate="vote"]').dataset.voteId = active?.id ?? '';
    homeRow('home-vote', vote, vote
      ? `${vote.question}  ${vote.tally.yes} 赞成 / ${vote.tally.no} 反对 / ${vote.tally.abstain} 弃权`
      : '无活跃投票');
    renderQuorum(byId('quorum'), attendance(meeting.seats));
  }

  function meetingChanged(liveMode, edited = true) {
    save(edited);
    renderHome();
    updatePreview();
    if (linked && published && liveMode) {
      if (published.mode === liveMode) {
        const update = liveMode === 'vote'
          ? buildVoteScene(meeting, published.voteId ?? '', published.round)
          : buildScene(meeting, liveMode);
        if (!update) return;
        published = { ...update, meeting: published.meeting };
      } else if (liveMode === 'seats') {
        published = { ...published, attendance: attendance(meeting.seats) };
      } else return;
      airChanged();
    }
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

  function sendFrame() {
    if (desktop) desktop.publish(onAirScene());
    else if (projector && !projector.closed) {
      sendMessage(projector, token, 'frame', { revision, scene: onAirScene() });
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

  function airChanged() {
    revision += 1;
    const savedScene = (state) => state?.mode === 'files' ? null : state;
    if (!desktop) setSession(stageKey, JSON.stringify({
      published: savedScene(published), frozen: savedScene(frozen), blackout, linked,
    }));
    refreshOnAir();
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
  byId('timer-label').addEventListener('input', (event) => {
    meeting.timer.label = event.target.value;
    meetingChanged();
  });

  function refreshTimerControls() {
    const button = byId('timer-toggle');
    const running = meeting.timer.deadline !== null;
    const nextLabel = running ? '暂停' : remainingMs(meeting.timer) < meeting.timer.duration * 1000 && remainingMs(meeting.timer) > 0 ? '继续' : '开始';
    setPlayButton(button, nextLabel, running);
    renderTimerReading();
  }

  function renderTimerReading() {
    const reading = formatTime(remainingMs(meeting.timer));
    const target = byId('timer-reading');
    if (target.textContent !== reading) target.textContent = reading;
  }

  function setPlayButton(button, label, running) {
    button.setAttribute('aria-label', label);
    button.title = label;
    button.querySelector('i').textContent = running ? 'pause' : 'play_arrow';
  }

  function setTimerFields() {
    byId('timer-minutes').value = Math.floor(meeting.timer.duration / 60);
    byId('timer-seconds').value = meeting.timer.duration % 60;
  }

  function timerChanged() {
    meetingChanged();
    refreshTimerControls();
    if (linked && published?.mode === 'timer') {
      const { duration, remainingMs, deadline } = meeting.timer;
      published = { ...published, timer: { ...published.timer, duration, remainingMs, deadline } };
      airChanged();
    }
  }

  function setDuration(duration) {
    if (duration < 1 || duration > MAX_TIMER_SECONDS) {
      report('请设置至少 1 秒的倒计时。', true);
      return;
    }
    meeting.timer = { ...meeting.timer, duration, remainingMs: duration * 1000, deadline: null };
    setTimerFields();
    report();
    timerChanged();
  }

  byId('timer-form').addEventListener('submit', (event) => {
    event.preventDefault();
    setDuration(Number(byId('timer-minutes').value) * 60 + Number(byId('timer-seconds').value));
  });
  for (const button of document.querySelectorAll('[data-duration]')) {
    button.addEventListener('click', () => setDuration(Number(button.dataset.duration)));
  }
  byId('timer-toggle').addEventListener('click', () => {
    const timer = meeting.timer;
    if (timer.deadline !== null) {
      timer.remainingMs = remainingMs(timer);
      timer.deadline = null;
    } else {
      timer.remainingMs ||= timer.duration * 1000;
      timer.deadline = Date.now() + timer.remainingMs;
    }
    timerChanged();
  });
  byId('timer-reset').addEventListener('click', () => setDuration(meeting.timer.duration));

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

  function renderSpeakers() {
    byId('speaker-next').disabled = meeting.speakers.length === 0 && !meeting.currentSpeaker;
    refreshSpeechControls();
    const list = byId('speaker-list');
    list.replaceChildren();
    if (meeting.currentSpeaker) list.append(recordRow(meeting.currentSpeaker, null, 'current'));
    if (!meeting.speakers.length && !meeting.currentSpeaker) list.append(element('li', '无发言席位', 'empty'));
    meeting.speakers.forEach((name, index) => {
      const actions = element('div', '', 'record-actions');
      const move = (offset) => {
        const queue = meeting.speakers;
        [queue[index], queue[index + offset]] = [queue[index + offset], queue[index]];
        meetingChanged('speakers');
        renderSpeakers();
      };
      actions.append(
        actionButton('↑', `上移 ${name}`, () => move(-1), index === 0),
        actionButton('↓', `下移 ${name}`, () => move(1), index === meeting.speakers.length - 1),
        actionButton('移除', `移除 ${name}`, () => {
          meeting.speakers.splice(index, 1);
          meetingChanged('speakers');
          renderSpeakers();
        }),
      );
      list.append(recordRow(name, actions));
    });
  }

  byId('speaker-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const field = byId('speaker-name');
    const name = field.value.trim();
    if (!name || meeting.speakers.length >= 500) return;
    meeting.speakers.push(name);
    field.value = '';
    meetingChanged('speakers');
    renderSpeakers();
    field.focus();
  });

  function refreshSpeechControls() {
    const { speech } = meeting;
    const running = speech.current.deadline !== null;
    const totalEnded = speech.total.duration > 0 && speech.total.remainingMs === 0;
    const currentEnded = speech.current.remainingMs === 0;
    const toggle = byId('speaker-toggle');
    toggle.disabled = !meeting.currentSpeaker || (!running && !canStartSpeech(speech));
    const label = running ? '暂停发言计时'
      : speech.current.remainingMs < speech.current.duration * 1000 && !currentEnded ? '继续发言计时' : '开始发言计时';
    setPlayButton(toggle, label, running);
    byId('speaker-next-timed').disabled = !meeting.speakers.length || totalEnded;
    byId('speech-status').textContent = totalEnded ? '全组时间到。可结束本组，或重新设置时长。'
      : meeting.currentSpeaker && currentEnded ? '个人时间到。请选择下一位。'
        : '';
    updateSpeechClocks(byId('speech-clocks'), speech);
  }

  function advanceSpeaker(timed) {
    const now = Date.now();
    pauseSpeech(meeting.speech, now);
    meeting.currentSpeaker = meeting.speakers.shift() || '';
    meeting.speech.current = createClock(meeting.speech.current.duration);
    if (timed && meeting.currentSpeaker) startSpeech(meeting.speech, now);
    meetingChanged('speakers');
    renderSpeakers();
  }

  byId('speaker-next').addEventListener('click', () => advanceSpeaker(false));
  byId('speaker-next-timed').addEventListener('click', () => advanceSpeaker(true));
  byId('speaker-toggle').addEventListener('click', () => {
    const { speech } = meeting;
    if (speech.current.deadline !== null) pauseSpeech(speech);
    else startSpeech(speech);
    meetingChanged('speakers');
    refreshSpeechControls();
  });

  function setSpeechFields() {
    byId('speech-each').value = meeting.speech.current.duration;
    byId('speech-total').value = formatTime(meeting.speech.total.duration * 1000);
  }

  byId('speech-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const each = Number(byId('speech-each').value);
    const [minutes, seconds] = byId('speech-total').value.split(':').map(Number);
    const total = minutes * 60 + seconds;
    if (!Number.isInteger(total) || total > MAX_TIMER_SECONDS) {
      report('全组时长不能超过 23 小时 59 分 59 秒。', true);
      return;
    }
    meeting.speech = createSpeech(each, total);
    byId('speech-settings').open = false;
    setSpeechFields();
    meetingChanged('speakers');
    refreshSpeechControls();
    report('发言时长已应用');
  });

  function renderSeats() {
    byId('seat-total').textContent = `${meeting.seats.length} 个席位`;
    byId('present-all').disabled = !meeting.seats.some((seat) => seat.status === 'pending');
    const list = byId('seat-list');
    list.replaceChildren();
    byId('seat-names').replaceChildren(...meeting.seats.map(({ name }) => {
      const option = element('option');
      option.value = name;
      return option;
    }));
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
    byId('roll-call-seat').textContent = seat.name;
    rollCallStart.disabled = true;
    rollCall.focus();
  }

  function stopRollCall() {
    rollCallSeat = null;
    rollCall.hidden = true;
    byId('roll-call-seat').textContent = '';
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
    byId('close-vote-round').hidden = !round || round.closed;
    rollCallStart.hidden = !round || round.closed;
    if (!round) return;
    updateVoteTotal();
    const list = byId('vote-list');
    list.replaceChildren();
    for (const seat of round.records) {
      const actions = element('div', '', 'record-actions');
      const row = recordRow(seat.name, actions, seat.status);
      actions.append(round.closed ? element('span', VOTES[seat.status]) : selectField(VOTES, seat.status, `${seat.name} 的投票`, (value) => {
        seat.status = value;
        row.dataset.status = value;
        meetingChanged('vote');
        if (seat === rollCallSeat && value !== 'pending') advanceRollCall(seat);
        updateVoteTotal();
      }));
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
    if (!startVoteRound(selectedVote(), meeting.seats.filter(canVote).map(({ name }) => name), kind)) return;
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

  const filePager = byId('file-pager');
  const filePrevious = byId('file-prev');
  const fileNext = byId('file-next');

  function refreshFileControls() {
    const file = selectedFile;
    filePager.hidden = file?.kind !== 'pdf' || !file.frame;
    if (!filePager.hidden) {
      const { page, pageCount } = file.frame;
      byId('file-page-number').textContent = `第 ${page} / ${pageCount} 页`;
      filePrevious.disabled = file.loading || page === 1;
      fileNext.disabled = file.loading || page === pageCount;
    }
    byId('file-status').textContent = file?.loading ? `正在准备 ${file.name}…` : file?.error ?? '';
    byId('file-status').dataset.error = String(Boolean(file?.error));
  }

  function renderFiles() {
    const list = byId('stage-file-list');
    list.replaceChildren();
    if (!files.length) list.append(element('li', '无文件', 'empty'));
    for (const file of files) {
      const open = actionButton(file.name, `预览 ${file.name}`, () => selectFile(file));
      open.className = 'file-name';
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
        releaseFile(file);
        selectFile(selectedFile === file ? files[0] ?? null : selectedFile);
        if (wasPublished) report('已移除正在投影的文件，已清除文件投影。');
        if (desktop) save();
      });
      const actions = element('div', '', 'record-actions');
      actions.append(remove);
      list.append(recordRow(open, actions, selectedFile === file ? 'current' : ''));
    }
    refreshFileControls();
  }

  function releaseFile(file) {
    if (file.document) file.document.then((documentProxy) => documentProxy.destroy()).catch(() => {});
  }

  function selectFile(file) {
    selectedFile = file;
    renderFiles();
    updatePreview();
    if (file && !file.frame) void prepareFile(file, file.page);
    if (desktop) save(false);
  }

  async function prepareFile(file, page) {
    if (file.loading || !files.includes(file)) return;
    const seq = ++prepareSeq;
    file.prepareSeq = seq;
    file.loading = true;
    file.error = '';
    if (selectedFile === file) {
      refreshFileControls();
      if (mode === 'files') byId('publish').disabled = true;
    }
    const stale = () => !files.includes(file) || file.prepareSeq !== seq || seq !== prepareSeq;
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
        file.frame = { name: file.name, src, page, pageCount: documentProxy.numPages };
      } else {
        const src = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file.source);
        });
        if (stale()) return;
        file.frame = { name: file.name, src };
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
        : file.kind === 'pdf' ? '无法显示此 PDF，请检查文件或重新导出。' : '读取图片失败，请重新选择。';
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
      const isPdf = source.type === 'application/pdf' || /\.pdf$/i.test(source.name);
      const isImage = /^image\/(png|jpeg|gif|webp|bmp)$/.test(source.type);
      if (!isPdf && !isImage) {
        skipped = true;
        continue;
      }
      if (source.size <= 0 || source.size > MAX_ATTACHMENT_BYTES) {
        tooLarge = true;
        continue;
      }
      const header = new Uint8Array(await source.slice(0, 16).arrayBuffer());
      if (!matchesMagic(header, source.type, isPdf)) {
        skipped = true;
        continue;
      }
      const type = isPdf ? 'application/pdf' : source.type;
      const id = desktop ? await desktop.putAttachment(new Uint8Array(await source.arrayBuffer())) : null;
      const file = { id, name: source.name, source, type, kind: isPdf ? 'pdf' : 'image', page: 1 };
      files.push(file);
      first ??= file;
      if (desktop) save();
    }
    if (tooLarge) report('单个文件不能超过 100 MB。', true);
    else report(skipped ? '请选择有效的 PDF 或支持的图片格式。' : '', skipped);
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
    if (mode !== 'files' || !selectedFile?.frame?.page || event.altKey || event.ctrlKey || event.metaKey
        || event.isComposing || event.target.closest('input, textarea, select, [contenteditable]')) return;
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault();
      flipPage(event.key === 'PageUp' ? -1 : 1);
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
    for (const [id, key] of Object.entries(textFields)) byId(id).value = meeting[key];
    byId('timer-label').value = meeting.timer.label;
    setTimerFields();
    setSpeechFields();
    refreshTimerControls();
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

  function useDraft(value) {
    const draft = value?.draft;
    meeting = draft ? readMeeting(draft.meeting) : initialMeeting();
    viewedRound = undefined;
    dirty = Boolean(value?.dirty);
    editCount = 0;
    files.forEach(releaseFile);
    const nextFiles = (draft?.files ?? []).map((file) => ({
      ...file, kind: file.type === 'application/pdf' ? 'pdf' : 'image',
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
    const revision = editCount;
    const progress = byId('document-progress');
    progress.textContent = '正在保存会议…';
    try {
      const filename = await desktop.save(snapshot(), saveAs);
      if (!filename) return false;
      if (editCount === revision) dirty = false;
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
  }
  byId('console').hidden = false;
  setInterval(() => {
    if (meeting.timer.deadline !== null && remainingMs(meeting.timer) === 0) {
      meeting.timer.remainingMs = 0;
      meeting.timer.deadline = null;
      timerChanged();
    }
    if (settleSpeech(meeting.speech)) {
      meetingChanged('speakers');
      refreshSpeechControls();
    }
    if (mode === 'cover') renderHomeClocks();
    else if (mode === 'speakers') updateSpeechClocks(byId('speech-clocks'), meeting.speech);
    else if (mode === 'timer') renderTimerReading();
    updateStageTime(preview, scene);
  }, 150);
}

const projectorToken = new URLSearchParams(location.hash.slice(1)).get('projector');
if (projectorToken) projectorApp(projectorToken);
else consoleApp();
