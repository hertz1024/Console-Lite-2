export type UnifiedAttendanceStatus = 'unmarked' | 'present' | 'voting' | 'absent';
export type ParticipantVotingStatus = 'present' | 'voting';
export type CloudVotingMajority = 'simple' | 'two-thirds' | 'present-simple' | 'present-two-thirds';
export type VoteRuleId =
  | 'none'
  | 'voting-majority'
  | 'voting-two-thirds'
  | 'present-majority'
  | 'present-two-thirds'
  | 'fixed'
  | 'legacy-two-thirds';

export interface AttendanceCounts {
  seatCount: number;
  presentCount: number;
  votingCount: number;
  absentCount: number;
  unmarkedCount: number;
  simpleMajority: number;
  twoThirds: number;
  twentyPercent: number;
}

export const ATTENDANCE_STATUSES: readonly UnifiedAttendanceStatus[];
export const CLOUD_VOTING_MAJORITIES: readonly CloudVotingMajority[];
export const VOTE_RULES: Record<VoteRuleId, string>;

export function isPresentStatus(status: string | undefined): boolean;
export function canVoteSeat(seat: { status?: string } | null | undefined): boolean;
export function canParticipantAbstain(status: string | undefined): boolean;
export function computeAttendanceCounts(seats: readonly { status?: string }[]): AttendanceCounts;
export function resolveVoteRuleFromCloud(majority: string | undefined, target: number): VoteRuleId;
export function calculateVoteTarget(
  rule: VoteRuleId | string,
  tally: { yes: number; no: number; abstain: number },
  totalCount: number,
  fixedTarget?: number | null,
): number | null;
export function resolveVoteOutcome(
  rule: VoteRuleId | string,
  target: number | null,
  yesCount: number,
  closed: boolean,
  includeNoneLabel?: boolean,
): string;
export function getVoteRuleLabel(rule: VoteRuleId | string): string;
