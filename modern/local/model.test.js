import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScene, canStartSpeech, createClock, createSpeech, exportMeeting, formatTime, freezeScene, initialMeeting, readMeeting, settleSpeech, startSpeech } from './model.js';
import { startVoteRound, summarizeVoteRound } from './votes.js';

test('each speaker uses only their actual speaking time from the group budget', () => {
  const speech = createSpeech(4, 10);
  startSpeech(speech, 1000);
  // A throttled tab can notice expiration late; the group clock still stops at the individual deadline.
  assert.equal(settleSpeech(speech, 20_000), true);
  assert.equal(speech.current.remainingMs, 0);
  assert.equal(speech.total.remainingMs, 6000);

  speech.current = createClock(9);
  startSpeech(speech, 30_000);
  assert.equal(settleSpeech(speech, 36_000), true);
  assert.equal(speech.current.remainingMs, 3000);
  assert.equal(speech.total.remainingMs, 0);
  assert.equal(canStartSpeech(speech), false);
});

test('previous meeting files upgrade without changing the roster, votes or timer', () => {
  const { speech: _omitted, ...previous } = initialMeeting();
  const file = {
    ...previous, version: 1, currentSpeaker: '中国', voteTitle: '旧版议题', voteTarget: -1,
    seats: [{ name: '中国', status: 'present', vote: 'yes' }, { name: '法国', status: 'absent', vote: 'pending' }],
  };
  const meeting = readMeeting(file);
  assert.equal(meeting.version, 4);
  assert.equal(meeting.currentSpeaker, '中国');
  assert.deepEqual(meeting.seats, file.seats.map(({ name, status }) => ({ name, status })));
  assert.deepEqual(meeting.timer, file.timer);
  assert.equal(meeting.timers.length, 1);
  assert.equal(meeting.speakerLists.length, 1);
  assert.deepEqual(meeting.speech, createSpeech());
  assert.equal(meeting.votes[0].rule, 'legacy-two-thirds');
  assert.equal(meeting.votes[0].rounds[0].closed, false);
  assert.deepEqual(buildScene(meeting, 'vote').records, [{ name: '中国', status: 'yes' }]);
  const newer = readMeeting({ ...file, version: 2, speech: createSpeech(60, 240), voteTarget: 3 });
  assert.equal(newer.votes[0].rule, 'fixed');
  assert.equal(buildScene(newer, 'vote').target, 3);
  assert.equal(newer.speech.total.duration, 240);
});

test('a carry round preserves the sealed history and a fresh vote adopts the new roster', () => {
  const meeting = initialMeeting();
  const vote = { id: 'motion', title: '议程动议', rule: 'voting-two-thirds', target: null, rounds: [] };
  meeting.votes.push(vote);
  meeting.selectedVoteId = vote.id;
  assert.equal(startVoteRound(vote, [], 'fresh'), false);
  assert.equal(startVoteRound(vote, ['甲', '乙', '丙', '丁'], 'fresh'), true);
  assert.equal(startVoteRound(vote, ['戊'], 'fresh'), false);
  const [first] = vote.rounds;
  first.records[0].status = 'yes';
  first.records[1].status = 'abstain';
  first.closed = true;
  assert.deepEqual(summarizeVoteRound(vote, first), { tally: { pending: 2, yes: 1, no: 0, abstain: 1 }, target: 1, result: '通过' });
  assert.equal(startVoteRound(vote, ['戊'], 'carry'), true);
  const second = vote.rounds[1];
  second.records[2].status = 'no';
  second.closed = true;
  assert.equal(first.records[2].status, 'pending');
  assert.equal(summarizeVoteRound(vote, second).result, '未通过');
  assert.equal(startVoteRound(vote, ['戊'], 'fresh'), true);
  assert.deepEqual(buildScene(meeting, 'vote').records, [{ name: '戊', status: 'pending' }]);
  assert.deepEqual(readMeeting(exportMeeting(meeting)).votes, meeting.votes);
});

test('freezing projection or exporting a meeting preserves a point-in-time snapshot', () => {
  const meeting = initialMeeting();
  meeting.speech = createSpeech(30, 120);
  startSpeech(meeting.speech, 1000);
  const live = buildScene(meeting, 'speakers');
  const frozen = freezeScene(live, 6000);
  const saved = exportMeeting(meeting, 6000);
  assert.deepEqual(saved.speech, frozen.speech);
  assert.deepEqual(readMeeting(saved).speech, saved.speech);
  assert.equal(frozen.speech.current.remainingMs, 25_000);
  assert.equal(frozen.speech.total.remainingMs, 115_000);
  assert.equal(frozen.speech.total.deadline, null);
  assert.equal(live.speech.total.deadline, 121_000);
  assert.equal(meeting.speech.current.deadline, 31_000);
});

test('v4 meeting preserves multiple timers and multiple speaker lists across export/import', () => {
  const meeting = initialMeeting();
  meeting.timers.push({ id: 't2', label: '自由磋商', duration: 300, remainingMs: 180_000, deadline: null });
  meeting.selectedTimerId = 't2';
  meeting.speakerLists.push({
    id: 'sp2',
    name: '有主持核心磋商',
    entries: ['中国', '法国'],
    currentIndex: 0,
    speech: createSpeech(60, 300),
  });
  meeting.selectedSpeakerListId = 'sp2';
  const roundtrip = readMeeting(exportMeeting(meeting));
  assert.equal(roundtrip.version, 4);
  assert.equal(roundtrip.timers.length, 2);
  assert.equal(roundtrip.selectedTimerId, 't2');
  assert.equal(roundtrip.timer.label, '自由磋商');
  assert.equal(roundtrip.speakerLists.length, 2);
  assert.equal(roundtrip.selectedSpeakerListId, 'sp2');
  assert.equal(roundtrip.currentSpeaker, '中国');
  assert.equal(roundtrip.speech.current.duration, 60);
  assert.equal(roundtrip.speech.total.duration, 300);
  assert.equal(buildScene(meeting, 'speakers').speech.total.duration, 300);
  assert.deepEqual(roundtrip.speakers, ['法国']);
  assert.equal(buildScene(roundtrip, 'timer', null, { timerId: 't2' }).timer.label, '自由磋商');
  assert.equal(buildScene(roundtrip, 'speakers', null, { speakerListId: 'sp2' }).listName, '有主持核心磋商');
});

test('formatTime matches unified HH:MM:SS rule and voting seats disable abstain across roundtrip', () => {
  assert.equal(formatTime(90_000), '01:30');
  assert.equal(formatTime(7_200_000), '02:00:00');
  assert.equal(formatTime(-100), '00:00');

  const meeting = initialMeeting();
  meeting.seats = [
    { name: '中国', status: 'voting' },
    { name: '法国', status: 'present' },
  ];
  const vote = { id: 'v-rule', title: '实质性草案', rule: 'present-two-thirds', target: null, rounds: [] };
  meeting.votes.push(vote);
  meeting.selectedVoteId = vote.id;
  assert.equal(startVoteRound(vote, meeting.seats.map(({ name, status }) => ({ name, status })), 'fresh'), true);
  assert.equal(vote.rounds[0].records[0].canAbstain, false);
  assert.equal(vote.rounds[0].records[1].canAbstain, undefined);
  vote.rounds[0].records[0].status = 'yes';
  vote.rounds[0].records[1].status = 'abstain';
  vote.rounds[0].closed = true;
  assert.deepEqual(summarizeVoteRound(vote, vote.rounds[0]), {
    tally: { pending: 0, yes: 1, no: 0, abstain: 1 },
    target: 2,
    result: '未通过',
  });
  const roundtrip = readMeeting(exportMeeting(meeting));
  assert.equal(roundtrip.votes[0].rounds[0].records[0].canAbstain, false);
  assert.equal(roundtrip.votes[0].rounds[0].records[1].canAbstain, undefined);
  roundtrip.votes[0].rounds[0].records[0].status = 'abstain';
  assert.throws(() => readMeeting(roundtrip), /会议文件/);
});

test('a clock correction cannot make an exported meeting impossible to reopen', () => {
  const meeting = initialMeeting();
  const timer = meeting.timers[0];
  timer.remainingMs = 35_000;
  timer.deadline = 100_000 + timer.remainingMs;
  startSpeech(meeting.speech, 100_000);
  const saved = readMeeting(exportMeeting(meeting, 30_000));
  assert.equal(saved.timer.remainingMs, 35_000);
  assert.equal(saved.speech.current.remainingMs, 90_000);
});
