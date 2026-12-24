export type DurationRounding = 'ceil' | 'round' | 'floor';

export function countdownRemaining(remainingMs: number, deadlineMs: number | null, now: number): number;
export function formatClock(milliseconds: number, rounding?: DurationRounding): string;
export function formatDuration(milliseconds: number): string;
export function formatUtcTimestamp(timestampMs: number): string;
export function parseDurationInput(text: string): number;
