import { countdownRemaining } from '../common/format.js';
import { AppError } from './errors.js';

export type Timer = {
  id?: string;
  label: string;
  durationMs: number;
  remainingMs: number;
  deadlineMs: number | null;
};

export type StandaloneTimer = {
  id: string;
  label: string;
  durationMs: number;
  remainingMs: number;
  deadlineMs: number | null;
};

export type TimerCommand =
  | { type: 'timers.create'; label: string; durationMs: number }
  | { type: 'timers.update'; timerId: string; label: string; durationMs: number }
  | { type: 'timers.delete'; timerId: string }
  | { type: 'timers.start'; timerId: string }
  | { type: 'timers.pause'; timerId: string }
  | { type: 'timers.reset'; timerId: string };

export const legacyTimerId = '00000000-0000-4000-8000-000000000002';
export const timerListLimit = 100;

export const defaultTimer: StandaloneTimer = {
  id: legacyTimerId,
  label: 'Timer',
  durationMs: 60_000,
  remainingMs: 60_000,
  deadlineMs: null,
};

export function pauseTimer<T extends Timer>(timer: T, now: number): T {
  return timer.deadlineMs === null ? timer
    : { ...timer, remainingMs: countdownRemaining(timer.remainingMs, timer.deadlineMs, now), deadlineMs: null };
}

export function normalizeTimers(timers: StandaloneTimer[] | null | undefined, draft: Timer): StandaloneTimer[] {
  if (Array.isArray(timers) && timers.length > 0) {
    return timers.map((item) => ({
      id: item.id,
      label: item.label,
      durationMs: item.durationMs,
      remainingMs: item.remainingMs,
      deadlineMs: item.deadlineMs,
    }));
  }
  return [{
    id: draft.id ?? legacyTimerId,
    label: draft.label,
    durationMs: draft.durationMs,
    remainingMs: draft.remainingMs,
    deadlineMs: draft.deadlineMs,
  }];
}

export function pauseAllTimers(timers: StandaloneTimer[], now: number): StandaloneTimer[] {
  let changed = false;
  const next = timers.map((item) => {
    const paused = pauseTimer(item, now);
    if (paused === item) return item;
    changed = true;
    return paused;
  });
  return changed ? next : timers;
}

export function findTimer(timers: StandaloneTimer[], timerId?: string): StandaloneTimer {
  const target = timerId ? timers.find((item) => item.id === timerId) : timers[0];
  if (!target) throw new AppError(404, 'TIMER_NOT_FOUND', '未找到此计时器。');
  return target;
}

export function isTimerPublished(published: Timer | null | undefined, candidate: StandaloneTimer): boolean {
  if (!published) return false;
  if (published.id) return published.id === candidate.id;
  return candidate.id === legacyTimerId && published.label === candidate.label && published.durationMs === candidate.durationMs;
}

export function matchesPublishedTimer(published: Timer | null | undefined, candidate: StandaloneTimer): boolean {
  if (!published) return false;
  if (published.id) {
    if (published.id !== candidate.id) return false;
  } else if (candidate.id !== legacyTimerId) {
    return false;
  }
  return published.label === candidate.label && published.durationMs === candidate.durationMs;
}

function replaceTimer(timers: StandaloneTimer[], updated: StandaloneTimer) {
  return {
    timers: timers.map((item) => item.id === updated.id ? updated : item),
    updatedTimer: updated,
  };
}

export function applyTimerCommand(
  timers: StandaloneTimer[],
  command: TimerCommand,
  commandId: string,
  now: number,
  published: Timer | null | undefined,
): { timers: StandaloneTimer[]; updatedTimer?: StandaloneTimer; liveControl?: boolean } {
  switch (command.type) {
    case 'timers.create': {
      if (timers.length >= timerListLimit) {
        throw new AppError(409, 'TIMER_LIMIT', '计时器数量已达到上限。');
      }
      const created: StandaloneTimer = {
        id: commandId,
        label: command.label,
        durationMs: command.durationMs,
        remainingMs: command.durationMs,
        deadlineMs: null,
      };
      return { timers: [...timers, created], updatedTimer: created };
    }
    case 'timers.update': {
      const target = findTimer(timers, command.timerId);
      const running = target.deadlineMs !== null && target.deadlineMs > now;
      if (running) {
        throw new AppError(409, 'TIMER_RUNNING', '计时器正在运行，请先暂停再修改。');
      }
      if (target.label === command.label && target.durationMs === command.durationMs) {
        return { timers };
      }
      return replaceTimer(timers, {
        ...target,
        label: command.label,
        durationMs: command.durationMs,
        remainingMs: command.durationMs,
        deadlineMs: null,
      });
    }
    case 'timers.delete': {
      const target = findTimer(timers, command.timerId);
      if (timers.length <= 1) {
        throw new AppError(409, 'TIMER_LAST_ONE', '至少需要保留一个计时器。');
      }
      if (isTimerPublished(published, target)) {
        throw new AppError(409, 'TIMER_PUBLISHED', '此计时器正在投影，请先切换或清空投影后再删除。');
      }
      return { timers: timers.filter((item) => item.id !== target.id) };
    }
    case 'timers.start': {
      const target = findTimer(timers, command.timerId);
      if (target.deadlineMs !== null && target.deadlineMs > now) return { timers };
      const remainingMs = target.deadlineMs === null && target.remainingMs > 0 ? target.remainingMs : target.durationMs;
      return {
        ...replaceTimer(timers, { ...target, remainingMs, deadlineMs: now + remainingMs }),
        liveControl: true,
      };
    }
    case 'timers.pause': {
      const target = findTimer(timers, command.timerId);
      const paused = pauseTimer(target, now);
      if (paused === target) return { timers };
      return { ...replaceTimer(timers, paused), liveControl: true };
    }
    case 'timers.reset': {
      const target = findTimer(timers, command.timerId);
      return {
        ...replaceTimer(timers, { ...target, remainingMs: target.durationMs, deadlineMs: null }),
        liveControl: true,
      };
    }
  }
}
