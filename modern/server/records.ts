import { VOTE_METHOD_LABELS } from '../common/i18n.js';
import { ballotCsv as sharedBallotCsv, meetingRecordHtml as sharedMeetingRecordHtml } from '../common/records.js';
import { getVoteRuleLabel, resolveVoteOutcome, resolveVoteRuleFromCloud } from '../common/voting.js';
import { AppError } from './errors.js';
import type { MeetingFile, Seat, SpeakerList } from './model.js';
import { getVoteFrame, type Vote, type VoteFrame } from './votes.js';

type RecordedRound = VoteFrame & { methodLabel: string; rule: string; outcome: string };

export type MeetingRecord = {
  title: string;
  revision: number;
  exportedAt: number;
  archivedAt?: number;
  seats: Seat[];
  speakerLists: SpeakerList[];
  rounds: RecordedRound[];
  files: MeetingFile[];
};

export function recordedRound(vote: Vote, number: number): RecordedRound {
  const frame = getVoteFrame(vote, number);
  if (!frame.closed) throw new AppError(409, 'VOTE_ROUND_OPEN', '结束该轮表决后即可导出记录。');
  const ruleId = resolveVoteRuleFromCloud(vote.majority, vote.target);
  const rule = getVoteRuleLabel(ruleId);
  const outcome = resolveVoteOutcome(ruleId, frame.target, frame.tally.yes, true, true);
  const methodLabel = vote.method === 'electronic' ? VOTE_METHOD_LABELS.electronic : VOTE_METHOD_LABELS['roll-call'];
  return { ...frame, methodLabel, rule, outcome };
}

export function sealedRounds(votes: Vote[]): RecordedRound[] {
  return votes.flatMap((vote) => vote.rounds.flatMap((round, index) => round.closed ? [recordedRound(vote, index + 1)] : []));
}

export function ballotCsv(title: string, rounds: RecordedRound[]): string {
  return sharedBallotCsv(title, rounds);
}

export function meetingRecordHtml(record: MeetingRecord): string {
  return sharedMeetingRecordHtml(record);
}
