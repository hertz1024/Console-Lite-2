import assert from 'node:assert/strict';
import test from 'node:test';
import * as fc from 'fast-check';
import { renderSafeMarkdown } from './markdown.js';
import {
  canStartSpeech, createSpeech, pauseSpeech, remainingMs, settleSpeech, speechStopTime, startSpeech,
} from '../local/model.js';
import { readVotes, startVoteRound, summarizeVoteRound } from '../local/votes.js';

test('fuzz: renderSafeMarkdown neutralizes injected HTML and dangerous protocols', () => {
  const vectorArb = fc.constantFrom(
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg onload="alert(1)">',
    '<iframe src="https://evil.test"></iframe>',
    '[click](javascript:alert(1))',
    '[click](JAVASCRIPT:alert(1))',
    '[click](data:text/html,<script>alert(1)</script>)',
    '![pic](https://tracker.test/a.png)',
    '[anchor](#invite=secret)',
    '<a href="javascript:void(0)">x</a>',
  );

  fc.assert(
    fc.property(fc.array(fc.oneof(vectorArb, fc.string({ maxLength: 40 })), { minLength: 1, maxLength: 8 }), (parts) => {
      const html = renderSafeMarkdown(parts.join('\n'));
      const lower = html.toLowerCase();
      assert.ok(!lower.includes('<script'), `Raw <script> leaked: ${html}`);
      assert.ok(!lower.includes('<iframe'), `Raw <iframe> leaked: ${html}`);
      assert.ok(!lower.includes('<svg'), `Raw <svg> leaked: ${html}`);
      assert.ok(!lower.includes('<img'), `Raw <img> leaked: ${html}`);
      assert.ok(!/href\s*=\s*"\s*(?:javascript:|data:|vbscript:|#)/i.test(html), `Unsafe href leaked: ${html}`);
      assert.ok(!/<[^>]*\bon(?:error|load|click|focus|mouseover)\s*=/i.test(html), `Inline handler leaked: ${html}`);
    }),
    { numRuns: 200, seed: 20261226 },
  );
});

test('fuzz: linked speech clocks stay bounded and preserve exact elapsed budget', () => {
  const stepArb = fc.record({
    action: fc.constantFrom('start', 'pause', 'tick'),
    dtMs: fc.integer({ min: 0, max: 120_000 }),
  });

  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 600 }),
      fc.integer({ min: 0, max: 1800 }),
      fc.array(stepArb, { minLength: 1, maxLength: 25 }),
      (eachSec, totalSec, steps) => {
        const speech = createSpeech(eachSec, totalSec);
        let now = 1_000_000;
        let lastTotal = speech.total.remainingMs;

        for (const step of steps) {
          if (step.action === 'start') {
            startSpeech(speech, now);
          } else if (step.action === 'pause') {
            pauseSpeech(speech, now);
          } else {
            now += step.dtMs;
            settleSpeech(speech, now);
          }

          const curRem = remainingMs(speech.current, now);
          const totRem = remainingMs(speech.total, now);
          assert.ok(curRem >= 0 && curRem <= eachSec * 1000, `current out of bounds: ${curRem}`);
          if (totalSec > 0) {
            assert.ok(totRem >= 0 && totRem <= totalSec * 1000, `total out of bounds: ${totRem}`);
            assert.ok(totRem <= lastTotal, `total clock increased: ${totRem} > ${lastTotal}`);
            lastTotal = totRem;
          }
          if (speechStopTime(speech) <= now) {
            settleSpeech(speech, now);
            assert.equal(speech.current.deadline, null);
            assert.equal(speech.total.deadline, null);
          }
          assert.equal(canStartSpeech(speech), speech.current.remainingMs > 0 && (!totalSec || speech.total.remainingMs > 0));
        }
      },
    ),
    { numRuns: 200, seed: 20261227 },
  );
});

test('fuzz: local vote summary invariants and JSON roundtrip stability', () => {
  const ruleArb = fc.constantFrom('none', 'voting-majority', 'voting-two-thirds', 'present-majority', 'present-two-thirds', 'fixed');
  const ballotArb = fc.constantFrom('pending', 'yes', 'no', 'abstain');

  fc.assert(
    fc.property(
      ruleArb,
      fc.integer({ min: 1, max: 40 }),
      fc.integer({ min: 1, max: 40 }),
      fc.array(ballotArb, { minLength: 1, maxLength: 40 }),
      fc.boolean(),
      (rule, targetNum, _unused, statuses, closed) => {
        const names = statuses.map((_, i) => `席位${i + 1}`);
        const vote = {
          id: 'vote-1',
          title: '属性测试表决',
          rule,
          target: rule === 'fixed' ? targetNum : null,
          rounds: [],
        };
        assert.equal(startVoteRound(vote, names, 'fresh'), true);
        const round = vote.rounds[0];
        statuses.forEach((status, i) => { round.records[i].status = status; });
        round.closed = closed;

        const { tally, target, result } = summarizeVoteRound(vote, round);
        assert.equal(tally.pending + tally.yes + tally.no + tally.abstain, statuses.length);

        const voting = tally.yes + tally.no;
        if (rule === 'none') assert.equal(target, null);
        if (rule === 'voting-majority') assert.equal(target, voting ? Math.floor(voting / 2) + 1 : null);
        if (rule === 'voting-two-thirds') assert.equal(target, voting ? Math.ceil(voting * 2 / 3) : null);
        if (rule === 'present-majority') assert.equal(target, Math.floor(statuses.length / 2) + 1);
        if (rule === 'present-two-thirds') assert.equal(target, Math.ceil(statuses.length * 2 / 3));
        if (rule === 'fixed') assert.equal(target, targetNum);

        if (!closed || rule === 'none') {
          assert.equal(result, '');
        } else if (target === null) {
          assert.equal(result, '无有效票');
        } else {
          assert.equal(result, tally.yes >= target ? '通过' : '未通过');
        }

        const cloned = JSON.parse(JSON.stringify([vote]));
        const parsed = readVotes(cloned, () => { throw new Error('Unexpected invalid vote'); });
        assert.deepEqual(parsed, [vote]);
      },
    ),
    { numRuns: 200, seed: 20261228 },
  );
});
