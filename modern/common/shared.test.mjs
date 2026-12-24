import assert from 'node:assert/strict';
import test from 'node:test';
import { formatClock, formatDuration, formatUtcTimestamp, parseDurationInput } from './format.js';
import { ATTENDANCE_LABELS, t } from './i18n.js';
import { ballotCsv, buildLocalMeetingRecord, csvRow, meetingRecordHtml } from './records.js';
import {
  calculateVoteTarget,
  canParticipantAbstain,
  canVoteSeat,
  computeAttendanceCounts,
  isPresentStatus,
  resolveVoteOutcome,
  resolveVoteRuleFromCloud,
} from './voting.js';

test('format helpers normalize durations under and over one hour consistently', () => {
  assert.equal(formatClock(90_000), '01:30');
  assert.equal(formatClock(3_599_000), '59:59');
  assert.equal(formatClock(3_600_000), '01:00:00');
  assert.equal(formatClock(7_200_000), '02:00:00');
  assert.equal(formatClock(-500), '00:00');
  assert.equal(formatDuration(89_600), '01:30');
  assert.equal(formatUtcTimestamp(Date.UTC(2026, 11, 22, 10, 20, 30)), '2026-12-22 10:20:30 UTC');
  assert.equal(parseDurationInput('120:00'), 7200);
  assert.equal(parseDurationInput('02:00:00'), 7200);
  assert.equal(parseDurationInput('01:30'), 90);
  assert.ok(Number.isNaN(parseDurationInput('01:99')));
  assert.ok(Number.isNaN(parseDurationInput('abc')));
});

test('voting helpers align 4-state attendance and all 6 vote rules', () => {
  assert.equal(isPresentStatus('present'), true);
  assert.equal(isPresentStatus('voting'), true);
  assert.equal(isPresentStatus('absent'), false);
  assert.equal(isPresentStatus('unmarked'), false);
  assert.equal(canVoteSeat({ status: 'voting' }), true);
  assert.equal(canParticipantAbstain('voting'), false);
  assert.equal(canParticipantAbstain('present'), true);

  const counts = computeAttendanceCounts([
    { status: 'present' },
    { status: 'voting' },
    { status: 'voting' },
    { status: 'absent' },
    { status: 'unmarked' },
  ]);
  assert.deepEqual(counts, {
    seatCount: 5,
    presentCount: 3,
    votingCount: 2,
    absentCount: 1,
    unmarkedCount: 1,
    simpleMajority: 2,
    twoThirds: 2,
    twentyPercent: 1,
  });

  assert.equal(resolveVoteRuleFromCloud('simple', 0), 'voting-majority');
  assert.equal(resolveVoteRuleFromCloud('two-thirds', 0), 'voting-two-thirds');
  assert.equal(resolveVoteRuleFromCloud('present-simple', 0), 'present-majority');
  assert.equal(resolveVoteRuleFromCloud('present-two-thirds', 0), 'present-two-thirds');
  assert.equal(resolveVoteRuleFromCloud(undefined, 5), 'fixed');
  assert.equal(resolveVoteRuleFromCloud(undefined, 0), 'none');

  const tally = { yes: 2, no: 1, abstain: 3 };
  assert.equal(calculateVoteTarget('none', tally, 6), null);
  assert.equal(calculateVoteTarget('voting-majority', tally, 6), 2);
  assert.equal(calculateVoteTarget('voting-two-thirds', tally, 6), 2);
  assert.equal(calculateVoteTarget('present-majority', tally, 6), 4);
  assert.equal(calculateVoteTarget('present-two-thirds', tally, 6), 4);
  assert.equal(calculateVoteTarget('fixed', tally, 6, 5), 5);

  assert.equal(resolveVoteOutcome('present-majority', 4, 2, true), '未通过');
  assert.equal(resolveVoteOutcome('voting-majority', 2, 2, true), '通过');
  assert.equal(resolveVoteOutcome('none', null, 2, true, true), '仅计票');
  assert.equal(resolveVoteOutcome('voting-majority', 2, 2, false), '');
});

test('i18n exposes consistent Chinese defaults and English fallbacks', () => {
  assert.equal(ATTENDANCE_LABELS.voting, '出席并投票');
  assert.equal(t('attendance.voting', 'en'), 'Present & Voting');
  assert.equal(t('nonexistent.key', 'en'), 'nonexistent.key');
});

test('records helpers generate strict-CSP HTML and formula-safe CSV', () => {
  assert.equal(csvRow(['=SUM(A1:A2)', '正常']), `"'=SUM(A1:A2)","正常"`);
  const record = buildLocalMeetingRecord(
    {
      title: '安理会<演示>',
      seats: [
        { name: '中国', status: 'voting' },
        { name: '法国', status: 'present' },
        { name: '英国', status: 'absent' },
        { name: '观察员', status: 'pending' },
      ],
      speakerLists: [{
        name: '主名单',
        entries: ['中国', '法国'],
        currentIndex: 0,
        speech: { current: { duration: 90 }, total: { duration: 7200 } },
      }],
      votes: [{
        title: '草案 1',
        rule: 'present-majority',
        target: null,
        rounds: [{
          kind: 'fresh',
          closed: true,
          records: [
            { name: '中国', status: 'yes' },
            { name: '法国', status: 'abstain' },
          ],
        }],
      }],
    },
    [{ name: 'draft.pdf', type: 'application/pdf', frame: { pageCount: 3 } }],
    Date.UTC(2026, 11, 22, 12, 0, 0),
  );
  const html = meetingRecordHtml(record);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
  assert.match(html, /安理会&lt;演示&gt;/);
  assert.match(html, /出席 2 \/ 4 席（含出席并投票 1 席）（缺席 1 · 未点名 1）/);
  assert.match(html, /02:00:00/);
  assert.match(html, /按出席席位过半数/);
  assert.match(html, /<td>中国<\/td><td>出席并投票<\/td>/);

  const csv = ballotCsv(record.title, record.rounds);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv, /"按出席席位过半数"/);
  assert.match(csv, /"中国","赞成"/);

  // 本地版未开始的发言名单（currentIndex: -1）导出 HTML 时必须全部显示「候场」
  const unstartedRecord = buildLocalMeetingRecord({
    title: '未开始发言名单测试',
    seats: [],
    speakerLists: [{
      name: '候场名单',
      entries: ['甲国', '乙国'],
      currentIndex: -1,
      speech: { current: { duration: 60 }, total: { duration: 0 } },
    }],
    votes: [],
  });
  const unstartedHtml = meetingRecordHtml(unstartedRecord);
  assert.match(unstartedHtml, /<td>甲国<\/td><td>候场<\/td>/);
  assert.doesNotMatch(unstartedHtml, /<td>当前<\/td>/);

  // 未打开/未渲染的 PDF 不应误报为 1 页
  const unopenedPdfHtml = meetingRecordHtml(buildLocalMeetingRecord(
    { title: '未打开 PDF 测试', seats: [], speakerLists: [], votes: [] },
    [{ name: 'unopened.pdf', type: 'application/pdf', frame: null }],
  ));
  assert.match(unopenedPdfHtml, /<td>unopened\.pdf<\/td><td>PDF<\/td><td>—<\/td>/);
});
