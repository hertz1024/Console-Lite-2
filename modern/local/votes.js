import { VOTE_LABELS_WITH_PENDING, VOTE_RULE_LABELS } from '../common/i18n.js';
import { calculateVoteTarget, resolveVoteOutcome } from '../common/voting.js';

export const VOTES = VOTE_LABELS_WITH_PENDING;
export const VOTE_RULES = VOTE_RULE_LABELS;

export function startVoteRound(vote, participants, kind) {
  const previous = vote.rounds.at(-1);
  if (previous && !previous.closed) return false;
  if (kind === 'carry' && !previous?.records.some(({ status }) => status === 'pending')) return false;
  const records = kind === 'carry'
    ? previous.records.map((record) => ({ ...record }))
    : participants.map((entry) => {
      if (typeof entry === 'string') return { name: entry, status: 'pending' };
      return entry.status === 'voting'
        ? { name: entry.name, status: 'pending', canAbstain: false }
        : { name: entry.name, status: 'pending' };
    });
  if (!records.length) return false;
  vote.rounds.push({ kind, closed: false, records });
  return true;
}

export function summarizeVoteRound(vote, round) {
  const tally = { pending: 0, yes: 0, no: 0, abstain: 0 };
  for (const { status } of round.records) tally[status] += 1;
  const target = calculateVoteTarget(vote.rule, tally, round.records.length, vote.target);
  const result = resolveVoteOutcome(vote.rule, target, tally.yes, round.closed, false);
  return { tally, target, result };
}

export function readVotes(input, invalid) {
  if (!Array.isArray(input)) invalid();
  const ids = new Set();
  return input.map((vote) => {
    if (!vote || typeof vote.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(vote.id) || ids.has(vote.id)
        || typeof vote.title !== 'string' || !vote.title.trim() || vote.title.length > 120
        || typeof vote.rule !== 'string' || !Object.hasOwn(VOTE_RULES, vote.rule) || !Array.isArray(vote.rounds)
        || (vote.rule === 'fixed'
          ? !Number.isSafeInteger(vote.target) || vote.target < 1 || vote.target > 500
          : vote.target !== null)) invalid();
    ids.add(vote.id);
    const rounds = vote.rounds.map((round, index) => {
      if (!round || !['fresh', 'carry'].includes(round.kind) || (index === 0 && round.kind === 'carry')
          || typeof round.closed !== 'boolean' || (!round.closed && index !== vote.rounds.length - 1)
          || !Array.isArray(round.records) || !round.records.length || round.records.length > 500) invalid();
      const names = new Set();
      const records = round.records.map((record) => {
        if (typeof record?.name !== 'string' || !record.name.trim() || record.name.length > 100
            || names.has(record.name.trim()) || typeof record.status !== 'string' || !Object.hasOwn(VOTES, record.status)
            || (record.canAbstain === false && record.status === 'abstain')
            || (record.canAbstain !== undefined && typeof record.canAbstain !== 'boolean')) invalid();
        const name = record.name.trim();
        names.add(name);
        return { name, status: record.status, ...(record.canAbstain === false ? { canAbstain: false } : {}) };
      });
      return { kind: round.kind, closed: round.closed, records };
    });
    return { id: vote.id, title: vote.title, rule: vote.rule, target: vote.target, rounds };
  });
}
