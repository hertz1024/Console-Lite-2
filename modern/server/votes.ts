import { AppError } from './errors.js';
import {
  calculateVoteTarget, canParticipantAbstain, CLOUD_VOTING_MAJORITIES, resolveVoteRuleFromCloud,
  type CloudVotingMajority, type UnifiedAttendanceStatus,
} from '../common/voting.js';

export const ballots = ['yes', 'no', 'abstain'] as const;
export type Ballot = typeof ballots[number];
export const voteMethods = ['roll-call', 'electronic'] as const;
export type VoteMethod = typeof voteMethods[number];
export const votingMajorities = ['simple', 'two-thirds', 'present-simple', 'present-two-thirds'] as const;
export type VotingMajority = typeof votingMajorities[number];
// 编译期守卫：确保与 common/voting.js 的 CLOUD_VOTING_MAJORITIES 保持一致。
const _verifyMajorities: readonly CloudVotingMajority[] = CLOUD_VOTING_MAJORITIES;
void _verifyMajorities;
export type ParticipantVotingStatus = 'present' | 'voting';
export type VoteCommand =
  | { type: 'votes.create'; title: string; roundLimit: number; target: number; method?: VoteMethod; majority?: VotingMajority }
  | { type: 'votes.start'; voteId: string; allowExceed?: boolean }
  | { type: 'votes.record'; voteId: string; round: number; seat: string; ballot: Ballot | null }
  | { type: 'votes.close'; voteId: string; round: number };
export type CastVote = { type: 'votes.cast'; voteId: string; round: number; ballot: Ballot };

export type Round = {
  closed: boolean;
  ballots: (Ballot | null)[];
  versions?: number[];
  participants?: string[];
  participantIds?: string[];
  participantStatuses?: ParticipantVotingStatus[];
};

export type Vote = {
  id: string;
  title: string;
  roundLimit: number;
  target: number;
  method?: VoteMethod;
  majority?: VotingMajority;
  participants: string[];
  participantIds?: string[];
  rounds: Round[];
};

export type VoteRoundSummary = {
  round: number;
  closed: boolean;
  tally: Record<Ballot | 'pending', number>;
  target: number | null;
};

export type VoteFrame = VoteRoundSummary & {
  voteId: string;
  title: string;
  method?: VoteMethod;
  records: { name: string; ballot: Ballot | null; canAbstain?: false }[];
};

export type VoteSummary = Pick<Vote, 'id' | 'title' | 'roundLimit' | 'target' | 'majority'> & {
  method: VoteMethod;
  rounds: VoteRoundSummary[];
  active: VoteFrame | null;
};

export type SeatBallot = {
  voteId: string;
  title: string;
  round: number;
  ballot: Ballot | null;
  version: number;
  canAbstain?: false;
};

export function getVote(votes: Vote[], id: string): Vote {
  const vote = votes.find((item) => item.id === id);
  if (!vote) throw new AppError(404, 'VOTE_NOT_FOUND', '未找到此表决。');
  return vote;
}

export function roundParticipants(vote: Vote, round: Round): string[] {
  return round.participants ?? vote.participants;
}

export function roundParticipantIds(vote: Vote, round: Round): string[] | undefined {
  if (round.participants) return round.participantIds;
  return vote.participantIds;
}

function summarize(vote: Vote, round: Round, number: number): VoteRoundSummary {
  const tally = { yes: 0, no: 0, abstain: 0, pending: 0 };
  for (const ballot of round.ballots) tally[ballot ?? 'pending'] += 1;
  const participants = roundParticipants(vote, round);
  const rule = resolveVoteRuleFromCloud(vote.majority, vote.target);
  const target = calculateVoteTarget(rule, tally, participants.length, vote.target > 0 ? vote.target : null);
  return { round: number, closed: round.closed, tally, target };
}

export function getVoteFrame(vote: Vote, number: number): VoteFrame {
  const round = vote.rounds[number - 1];
  if (!round) throw new AppError(404, 'VOTE_ROUND_NOT_FOUND', '未找到该轮表决。');
  const participants = roundParticipants(vote, round);
  return {
    ...summarize(vote, round, number),
    voteId: vote.id,
    title: vote.title,
    ...(vote.method === 'electronic' ? { method: vote.method } : {}),
    records: participants.map((name, index) => ({
      name,
      ballot: round.ballots[index] ?? null,
      ...(round.participantStatuses?.[index] === 'voting' ? { canAbstain: false as const } : {}),
    })),
  };
}

export function summarizeVotes(votes: Vote[]): VoteSummary[] {
  return votes.map((vote) => ({
    id: vote.id,
    title: vote.title,
    roundLimit: vote.roundLimit,
    target: vote.target,
    method: vote.method ?? 'roll-call',
    ...(vote.majority ? { majority: vote.majority } : {}),
    rounds: vote.rounds.map((round, index) => summarize(vote, round, index + 1)),
    active: vote.rounds.at(-1)?.closed === false ? getVoteFrame(vote, vote.rounds.length) : null,
  }));
}

function openElectronicVote(votes: Vote[]) {
  return votes.find((vote) => vote.method === 'electronic' && vote.rounds.at(-1)?.closed === false);
}

function findParticipantIndex(vote: Vote, round: Round, seatId: string | null, seatName: string): number {
  const participants = roundParticipants(vote, round);
  const participantIds = roundParticipantIds(vote, round);
  if (seatId && participantIds?.length === participants.length) {
    return participantIds.indexOf(seatId);
  }
  return participants.indexOf(seatName);
}

export function getSeatBallot(votes: Vote[], seatId: string | null, seatName: string): SeatBallot | null {
  const vote = openElectronicVote(votes);
  if (!vote) return null;
  const round = vote.rounds.at(-1);
  if (!round) return null;
  const index = findParticipantIndex(vote, round, seatId, seatName);
  if (index < 0) return null;
  return {
    voteId: vote.id, title: vote.title, round: vote.rounds.length,
    ballot: round.ballots[index] ?? null, version: round.versions?.[index] ?? 0,
    ...(round.participantStatuses?.[index] === 'voting' ? { canAbstain: false as const } : {}),
  };
}

export function castVote(votes: Vote[], command: CastVote, seatId: string | null, seatName: string, expectedVersion: number): Vote[] {
  const vote = getVote(votes, command.voteId);
  const round = vote.rounds.at(-1);
  if (vote.method !== 'electronic' || !round || round.closed || vote.rounds.length !== command.round) {
    throw new AppError(409, 'VOTE_ROUND_NOT_OPEN', '此轮电子表决已停止接收选票。');
  }
  const index = findParticipantIndex(vote, round, seatId, seatName);
  if (index < 0) throw new AppError(403, 'VOTE_SEAT_NOT_FOUND', '此席位未列入本项表决。');
  if (command.ballot === 'abstain' && !canParticipantAbstain(round.participantStatuses?.[index])) {
    throw new AppError(409, 'ABSTAIN_NOT_ALLOWED', '出席并投票的席位不得弃权。');
  }
  const versions = round.versions ?? roundParticipants(vote, round).map(() => 0);
  if (versions[index] !== expectedVersion) throw new AppError(409, 'STALE_BALLOT', '此席位的选票已更新，请同步后重试。');
  if (round.ballots[index] === command.ballot) return votes;
  const updated = {
    ...round,
    ballots: round.ballots.with(index, command.ballot),
    versions: versions.with(index, expectedVersion + 1),
  };
  return votes.map((item) => item.id === vote.id ? { ...vote, rounds: [...vote.rounds.slice(0, -1), updated] } : item);
}

// 唱票指令按名称定位。点名表删除席位后，表决仍保留原名单，改名或续轮时必须单独检查。
function requireUniqueParticipants(names: string[]) {
  if (new Set(names).size !== names.length) {
    throw new AppError(409, 'VOTE_PARTICIPANT_NAME_TAKEN', '表决名单中已有同名席位，请更换席位名称。');
  }
}

// 旧版轮次共用表决的名单。覆盖名单前固定各轮的历史快照。
function snapshotRounds(vote: Vote, rounds: Round[]): Round[] {
  return rounds.map((round) => round.participants ? round : {
    ...round,
    participants: vote.participants.slice(),
    ...(vote.participantIds ? { participantIds: vote.participantIds.slice() } : {}),
  });
}

export function renameVoteParticipant(votes: Vote[], seatId: string, newName: string): Vote[] {
  let changed = false;
  const updated = votes.map((vote) => {
    const latest = vote.rounds.at(-1);
    if (!latest || latest.closed) return vote;
    const participants = roundParticipants(vote, latest);
    const participantIds = roundParticipantIds(vote, latest);
    if (participantIds?.length !== participants.length) return vote;
    const index = participantIds.indexOf(seatId);
    if (index < 0 || participants[index] === newName) return vote;
    changed = true;
    const nextParticipants = participants.with(index, newName);
    requireUniqueParticipants(nextParticipants);
    const priorRounds = snapshotRounds(vote, vote.rounds.slice(0, -1));
    const nextRound: Round = {
      ...latest,
      participants: nextParticipants,
      participantIds: participantIds.slice(),
    };
    return {
      ...vote,
      participants: nextParticipants,
      participantIds,
      rounds: [...priorRounds, nextRound],
    };
  });
  return changed ? updated : votes;
}

export function applyVoteCommand(
  votes: Vote[],
  command: VoteCommand,
  commandId: string,
  presentSeats: { id: string; name: string; status?: UnifiedAttendanceStatus }[],
  allSeats?: { id: string; name: string }[],
): Vote[] {
  if (command.type === 'votes.create') {
    return [...votes, {
      id: commandId, title: command.title, target: command.target, roundLimit: command.roundLimit, participants: [], rounds: [],
      ...(command.method ? { method: command.method } : {}),
      ...(command.majority ? { majority: command.majority } : {}),
    }];
  }
  const vote = getVote(votes, command.voteId);
  const latest = vote.rounds.at(-1);
  let updated: Vote;
  if (command.type === 'votes.start') {
    if (latest && !latest.closed) throw new AppError(409, 'VOTE_ROUND_OPEN', '请先结束当前轮。');
    if (vote.roundLimit > 0 && vote.rounds.length >= vote.roundLimit && !command.allowExceed) {
      throw new AppError(409, 'VOTE_ROUND_LIMIT_REACHED', '已达到预定轮数，确认后方可继续开启下一轮。');
    }
    const electronic = vote.method === 'electronic';
    if (electronic && openElectronicVote(votes)) {
      throw new AppError(409, 'ELECTRONIC_VOTE_OPEN', '请先结束正在进行的电子表决。');
    }
    const previousNames = latest ? roundParticipants(vote, latest) : [];
    const participantIds = latest ? roundParticipantIds(vote, latest)?.slice() : presentSeats.map((seat) => seat.id);
    const nameById = allSeats ? new Map(allSeats.map((seat) => [seat.id, seat.name])) : null;
    // 续开后续轮次时，沿用上一轮席位列表并按稳定 ID 同步最新改名（历史已结束轮次仍保持原名不变）。
    const participants = latest
      ? previousNames.map((name, index) => {
        const seatId = participantIds?.[index];
        return (seatId && nameById?.get(seatId)) || name;
      })
      : presentSeats.map((seat) => seat.name);
    if (!participants.length) throw new AppError(409, 'VOTE_NO_ATTENDEES', '请先在席位页完成点名。');
    requireUniqueParticipants(participants);
    const backfilledRounds = snapshotRounds(vote, vote.rounds);
    const participantStatuses: ParticipantVotingStatus[] | undefined = latest
      ? latest.participantStatuses?.slice()
      : (presentSeats.some((seat) => seat.status === 'voting')
        ? presentSeats.map((seat) => (seat.status === 'voting' ? 'voting' : 'present'))
        : undefined);
    const round: Round = {
      closed: false,
      ballots: electronic || !latest ? participants.map(() => null) : latest.ballots.slice(),
      participants,
      ...(participantIds ? { participantIds } : {}),
      ...(participantStatuses ? { participantStatuses } : {}),
    };
    updated = {
      ...vote,
      participants,
      ...(participantIds ? { participantIds } : {}),
      rounds: [...backfilledRounds, round],
    };
  } else {
    if (!latest || latest.closed || command.round !== vote.rounds.length) {
      throw new AppError(409, 'VOTE_ROUND_NOT_OPEN', '该轮已结束或尚未开启。');
    }
    if (command.type === 'votes.close') {
      updated = { ...vote, rounds: [...vote.rounds.slice(0, -1), { ...latest, closed: true }] };
    } else {
      if (vote.method === 'electronic') throw new AppError(403, 'ELECTRONIC_BALLOT_REQUIRED', '本轮由代表席位终端提交选票。');
      const participants = roundParticipants(vote, latest);
      const index = participants.indexOf(command.seat);
      if (index === -1) throw new AppError(404, 'VOTE_SEAT_NOT_FOUND', '此席位不在本项表决名单内。');
      requireUniqueParticipants(participants);
      if (command.ballot === 'abstain' && !canParticipantAbstain(latest.participantStatuses?.[index])) {
        throw new AppError(409, 'ABSTAIN_NOT_ALLOWED', '出席并投票的席位不得弃权。');
      }
      if (latest.ballots[index] === command.ballot) return votes;
      const recorded = latest.ballots.with(index, command.ballot);
      updated = { ...vote, rounds: [...vote.rounds.slice(0, -1), { ...latest, ballots: recorded }] };
    }
  }
  return votes.map((item) => item.id === vote.id ? updated : item);
}
