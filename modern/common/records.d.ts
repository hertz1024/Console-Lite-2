export type RecordBallot = 'yes' | 'no' | 'abstain' | null;

export interface RecordedRoundData {
  title: string;
  round: number;
  methodLabel: string;
  rule: string;
  target: number | null;
  outcome: string;
  tally: { yes: number; no: number; abstain: number; pending: number };
  records: Array<{ name: string; ballot: RecordBallot }>;
}

export interface SharedMeetingRecord {
  title: string;
  revision?: number;
  exportedAt: number;
  archivedAt?: number;
  sourceLabel?: string;
  seats: Array<{ name: string; status: string }>;
  speakerLists: Array<{
    name: string;
    entries: string[];
    currentIndex: number;
    speech: { current: { durationMs: number }; total: { durationMs: number } };
  }>;
  rounds: RecordedRoundData[];
  files: Array<{ name: string; kind: 'pdf' | 'image' | 'markdown'; pageCount?: number }>;
}

export interface SeatInvitePrintItem {
  seat: string;
  url: string;
  expiresAt?: number;
}

export function escapeHtml(value: string | number): string;
export function csvRow(cells: Array<string | number | null | undefined>): string;
export function ballotCsv(title: string, rounds: RecordedRoundData[]): string;
export function meetingRecordHtml(record: SharedMeetingRecord): string;
export function buildLocalRecordedRound(
  vote: { title: string; rule: string; target: number | null },
  round: { closed: boolean; kind?: string; records: Array<{ name: string; status: string }> },
  roundNumber: number,
): RecordedRoundData;
export function buildLocalMeetingRecord(
  meeting: unknown,
  files?: Array<{ name: string; kind?: string; type?: string; frame?: { pageCount?: number } | null }>,
  exportedAt?: number,
): SharedMeetingRecord;
export function seatInvitePrintHtml(meetingTitle: string, items: SeatInvitePrintItem[], generatedAt?: number): string;
