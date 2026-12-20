export const VOTES = { pending: '未投', yes: '赞成', no: '反对', abstain: '弃权' };
export const VOTE_RULES = {
  none: '仅计票',
  'voting-majority': '出席并投票者过半数',
  'voting-two-thirds': '出席并投票者三分之二',
  'present-majority': '按出席席位过半数',
  'present-two-thirds': '按出席席位三分之二',
  fixed: '指定赞成票数',
  'legacy-two-thirds': '旧规则：出席席位减弃权后三分之二',
};

export function startVoteRound(vote, names, kind) {
  const previous = vote.rounds.at(-1);
  if (previous && !previous.closed) return false;
  if (kind === 'carry' && !previous?.records.some(({ status }) => status === 'pending')) return false;
  const records = kind === 'carry' ? previous.records.map((record) => ({ ...record }))
    : names.map((name) => ({ name, status: 'pending' }));
  if (!records.length) return false;
  vote.rounds.push({ kind, closed: false, records });
  return true;
}

export function summarizeVoteRound(vote, round) {
  const tally = { pending: 0, yes: 0, no: 0, abstain: 0 };
  for (const { status } of round.records) tally[status] += 1;
  const voting = tally.yes + tally.no;
  const present = round.records.length;
  const targets = {
    none: null,
    'voting-majority': voting ? Math.floor(voting / 2) + 1 : null,
    'voting-two-thirds': voting ? Math.ceil(voting * 2 / 3) : null,
    'present-majority': Math.floor(present / 2) + 1,
    'present-two-thirds': Math.ceil(present * 2 / 3),
    fixed: vote.target,
    'legacy-two-thirds': Math.ceil((present - tally.abstain) * 2 / 3) || null,
  };
  const target = targets[vote.rule];
  const result = !round.closed || vote.rule === 'none' ? ''
    : target === null ? '无有效票' : tally.yes >= target ? '通过' : '未通过';
  return { tally, target, result };
}

export function readVotes(input, invalid) {
  if (!Array.isArray(input)) invalid();
  const ids = new Set();
  return input.map((vote) => {
    if (!vote || typeof vote.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(vote.id) || ids.has(vote.id)
        || typeof vote.title !== 'string' || !vote.title.trim() || vote.title.length > 120
        || !Object.hasOwn(VOTE_RULES, vote.rule) || !Array.isArray(vote.rounds)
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
            || names.has(record.name) || !Object.hasOwn(VOTES, record.status)) invalid();
        names.add(record.name);
        return { name: record.name, status: record.status };
      });
      return { kind: round.kind, closed: round.closed, records };
    });
    return { id: vote.id, title: vote.title, rule: vote.rule, target: vote.target, rounds };
  });
}
