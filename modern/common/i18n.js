/**
 * 双端共享的轻量领域词条表（默认简体中文，预留英文映射）。
 * 用于统一出席状态、表决口径、表决结果、角色名与离线导出记录文案。
 */

export const MESSAGES = {
  'zh-CN': {
    'attendance.unmarked': '未点名',
    'attendance.pending': '未点名',
    'attendance.present': '出席',
    'attendance.voting': '出席并投票',
    'attendance.absent': '缺席',

    'ballot.pending': '未投',
    'ballot.yes': '赞成',
    'ballot.no': '反对',
    'ballot.abstain': '弃权',

    'voteMethod.roll-call': '逐席唱票',
    'voteMethod.electronic': '电子记名表决',

    'voteRule.none': '仅计票',
    'voteRule.voting-majority': '出席并投票者过半数',
    'voteRule.voting-two-thirds': '出席并投票者三分之二',
    'voteRule.present-majority': '按出席席位过半数',
    'voteRule.present-two-thirds': '按出席席位三分之二',
    'voteRule.fixed': '指定赞成票数',
    'voteRule.legacy-two-thirds': '旧规则：出席席位减弃权后三分之二',

    'voteOutcome.pass': '通过',
    'voteOutcome.fail': '未通过',
    'voteOutcome.no-valid-votes': '无有效票',
    'voteOutcome.tally-only': '仅计票',

    'role.owner': '管理员',
    'role.editor': '编辑',
    'role.projector': '投影',
    'role.voter': '席位',

    'fileKind.pdf': 'PDF',
    'fileKind.markdown': 'Markdown',
    'fileKind.image': '图片',

    'common.unlimited': '不限',
  },
  en: {
    'attendance.unmarked': 'Unmarked',
    'attendance.pending': 'Unmarked',
    'attendance.present': 'Present',
    'attendance.voting': 'Present & Voting',
    'attendance.absent': 'Absent',

    'ballot.pending': 'Pending',
    'ballot.yes': 'Yes',
    'ballot.no': 'No',
    'ballot.abstain': 'Abstain',

    'voteMethod.roll-call': 'Roll Call',
    'voteMethod.electronic': 'Electronic',

    'voteRule.none': 'Tally Only',
    'voteRule.voting-majority': 'Simple Majority (Present & Voting)',
    'voteRule.voting-two-thirds': 'Two-Thirds (Present & Voting)',
    'voteRule.present-majority': 'Simple Majority (Present)',
    'voteRule.present-two-thirds': 'Two-Thirds (Present)',
    'voteRule.fixed': 'Fixed Threshold',
    'voteRule.legacy-two-thirds': 'Legacy: Two-Thirds Excluding Abstentions',

    'voteOutcome.pass': 'Passed',
    'voteOutcome.fail': 'Failed',
    'voteOutcome.no-valid-votes': 'No Valid Votes',
    'voteOutcome.tally-only': 'Tally Only',

    'role.owner': 'Owner',
    'role.editor': 'Editor',
    'role.projector': 'Projector',
    'role.voter': 'Delegate',

    'fileKind.pdf': 'PDF',
    'fileKind.markdown': 'Markdown',
    'fileKind.image': 'Image',

    'common.unlimited': 'Unlimited',
  },
};

export const ATTENDANCE_LABELS = {
  unmarked: MESSAGES['zh-CN']['attendance.unmarked'],
  pending: MESSAGES['zh-CN']['attendance.pending'],
  present: MESSAGES['zh-CN']['attendance.present'],
  voting: MESSAGES['zh-CN']['attendance.voting'],
  absent: MESSAGES['zh-CN']['attendance.absent'],
};

export const BALLOT_LABELS = {
  yes: MESSAGES['zh-CN']['ballot.yes'],
  no: MESSAGES['zh-CN']['ballot.no'],
  abstain: MESSAGES['zh-CN']['ballot.abstain'],
};

export const VOTE_LABELS_WITH_PENDING = {
  pending: MESSAGES['zh-CN']['ballot.pending'],
  ...BALLOT_LABELS,
};

export const VOTE_METHOD_LABELS = {
  'roll-call': MESSAGES['zh-CN']['voteMethod.roll-call'],
  electronic: MESSAGES['zh-CN']['voteMethod.electronic'],
};

export const VOTE_RULE_LABELS = {
  none: MESSAGES['zh-CN']['voteRule.none'],
  'voting-majority': MESSAGES['zh-CN']['voteRule.voting-majority'],
  'voting-two-thirds': MESSAGES['zh-CN']['voteRule.voting-two-thirds'],
  'present-majority': MESSAGES['zh-CN']['voteRule.present-majority'],
  'present-two-thirds': MESSAGES['zh-CN']['voteRule.present-two-thirds'],
  fixed: MESSAGES['zh-CN']['voteRule.fixed'],
  'legacy-two-thirds': MESSAGES['zh-CN']['voteRule.legacy-two-thirds'],
};

export const ROLE_LABELS = {
  owner: MESSAGES['zh-CN']['role.owner'],
  editor: MESSAGES['zh-CN']['role.editor'],
  projector: MESSAGES['zh-CN']['role.projector'],
  voter: MESSAGES['zh-CN']['role.voter'],
};

export const FILE_KIND_LABELS = {
  pdf: MESSAGES['zh-CN']['fileKind.pdf'],
  markdown: MESSAGES['zh-CN']['fileKind.markdown'],
  image: MESSAGES['zh-CN']['fileKind.image'],
};

/**
 * 读取指定语言的共享词条，缺失时回退至简体中文与原始键名。
 *
 * @param {string} key
 * @param {'zh-CN' | 'en'} [locale='zh-CN']
 * @returns {string}
 */
export function t(key, locale = 'zh-CN') {
  return MESSAGES[locale]?.[key] ?? MESSAGES['zh-CN'][key] ?? key;
}
