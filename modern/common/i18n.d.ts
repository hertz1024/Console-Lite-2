export type Locale = 'zh-CN' | 'en';

export const ATTENDANCE_LABELS: {
  readonly unmarked: string;
  readonly pending: string;
  readonly present: string;
  readonly voting: string;
  readonly absent: string;
};

export const BALLOT_LABELS: {
  readonly yes: string;
  readonly no: string;
  readonly abstain: string;
};

export const VOTE_LABELS_WITH_PENDING: {
  readonly pending: string;
  readonly yes: string;
  readonly no: string;
  readonly abstain: string;
};

export const VOTE_METHOD_LABELS: {
  readonly 'roll-call': string;
  readonly electronic: string;
};

export const VOTE_RULE_LABELS: {
  readonly none: string;
  readonly 'voting-majority': string;
  readonly 'voting-two-thirds': string;
  readonly 'present-majority': string;
  readonly 'present-two-thirds': string;
  readonly fixed: string;
  readonly 'legacy-two-thirds': string;
};

export const ROLE_LABELS: {
  readonly owner: string;
  readonly editor: string;
  readonly projector: string;
  readonly voter: string;
};

export const FILE_KIND_LABELS: {
  readonly pdf: string;
  readonly markdown: string;
  readonly image: string;
};

export function t(key: string, locale?: Locale): string;
