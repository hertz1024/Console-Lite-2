import { VOTE_RULE_LABELS } from './i18n.js';

export const ATTENDANCE_STATUSES = ['unmarked', 'present', 'voting', 'absent'];
export const CLOUD_VOTING_MAJORITIES = ['simple', 'two-thirds', 'present-simple', 'present-two-thirds'];
export const VOTE_RULES = { ...VOTE_RULE_LABELS };

/**
 * 判断出席状态是否计入出席与具备表决权（含「出席」与「出席并投票」）。
 *
 * @param {string | undefined} status
 * @returns {boolean}
 */
export function isPresentStatus(status) {
  return status === 'present' || status === 'voting';
}

/**
 * 判断席位对象是否具备表决权。
 *
 * @param {{ status?: string } | null | undefined} seat
 * @returns {boolean}
 */
export function canVoteSeat(seat) {
  return isPresentStatus(seat?.status);
}

/**
 * 判断席位在联合国议事规则下是否允许投「弃权」：
 * 标记为「出席并投票（voting）」的代表不得弃权。
 *
 * @param {string | undefined} status
 * @returns {boolean}
 */
export function canParticipantAbstain(status) {
  return status !== 'voting';
}

/**
 * 统计出席人数及法定门槛（简单多数、三分之二多数、20% 动议数）。
 * 出席人数同时包含 `present` 与 `voting`。
 *
 * @param {Array<{ status?: string }>} seats
 */
export function computeAttendanceCounts(seats) {
  let presentCount = 0;
  let votingCount = 0;
  let absentCount = 0;
  let unmarkedCount = 0;
  for (const seat of seats) {
    if (seat.status === 'voting') {
      presentCount += 1;
      votingCount += 1;
    } else if (seat.status === 'present') {
      presentCount += 1;
    } else if (seat.status === 'absent') {
      absentCount += 1;
    } else {
      unmarkedCount += 1;
    }
  }
  return {
    seatCount: seats.length,
    presentCount,
    votingCount,
    absentCount,
    unmarkedCount,
    simpleMajority: Math.floor(presentCount / 2) + 1,
    twoThirds: Math.ceil((2 * presentCount) / 3),
    twentyPercent: Math.ceil(presentCount / 5),
  };
}

/**
 * 将云端表决的 `{ majority, target }` 映射为统一的标准计票口径 ID。
 *
 * @param {string | undefined} majority
 * @param {number} target
 * @returns {'none' | 'voting-majority' | 'voting-two-thirds' | 'present-majority' | 'present-two-thirds' | 'fixed' | 'legacy-two-thirds'}
 */
export function resolveVoteRuleFromCloud(majority, target) {
  if (majority === 'simple') return 'voting-majority';
  if (majority === 'two-thirds') return 'voting-two-thirds';
  if (majority === 'present-simple') return 'present-majority';
  if (majority === 'present-two-thirds') return 'present-two-thirds';
  if (target === -1) return 'legacy-two-thirds';
  if (target > 0) return 'fixed';
  return 'none';
}

/**
 * 根据计票口径与当前票数计算通过门槛。
 *
 * @param {string} rule
 * @param {{ yes: number, no: number, abstain: number }} tally
 * @param {number} totalCount
 * @param {number | null | undefined} fixedTarget
 * @returns {number | null}
 */
export function calculateVoteTarget(rule, tally, totalCount, fixedTarget = null) {
  const voting = tally.yes + tally.no;
  switch (rule) {
    case 'none':
      return null;
    case 'voting-majority':
      return voting > 0 ? Math.floor(voting / 2) + 1 : null;
    case 'voting-two-thirds':
      return voting > 0 ? Math.ceil((voting * 2) / 3) : null;
    case 'present-majority':
      return totalCount > 0 ? Math.floor(totalCount / 2) + 1 : null;
    case 'present-two-thirds':
      return totalCount > 0 ? Math.ceil((totalCount * 2) / 3) : null;
    case 'fixed':
      return typeof fixedTarget === 'number' && fixedTarget > 0 ? fixedTarget : null;
    case 'legacy-two-thirds': {
      const effective = totalCount - tally.abstain;
      return effective > 0 ? Math.ceil((effective * 2) / 3) : null;
    }
    default:
      return null;
  }
}

/**
 * 计算表决结果文案（未封票返回空字符串，导出记录时传入 `closed = true`）。
 *
 * @param {string} rule
 * @param {number | null} target
 * @param {number} yesCount
 * @param {boolean} closed
 * @param {boolean} [includeNoneLabel=false]
 * @returns {string}
 */
export function resolveVoteOutcome(rule, target, yesCount, closed, includeNoneLabel = false) {
  if (!closed) return '';
  if (rule === 'none') return includeNoneLabel ? '仅计票' : '';
  if (target === null) return '无有效票';
  return yesCount >= target ? '通过' : '未通过';
}

/**
 * 获取口径显示文案。
 *
 * @param {string} rule
 * @returns {string}
 */
export function getVoteRuleLabel(rule) {
  return VOTE_RULE_LABELS[rule] ?? VOTE_RULE_LABELS.none;
}
