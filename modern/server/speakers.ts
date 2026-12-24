import { countdownRemaining } from '../common/format.js';
import { AppError } from './errors.js';

export type SpeechClock = {
  durationMs: number;
  remainingMs: number;
  deadlineMs: number | null;
};

export type SpeechTimers = {
  current: SpeechClock;
  total: SpeechClock;
};

export type SpeakerList = {
  id: string;
  name: string;
  entries: string[];
  currentIndex: number;
  speech: SpeechTimers;
};

export type SpeakerCommand =
  | { type: 'speakers.create'; name: string; eachDurationMs?: number; totalDurationMs?: number }
  | { type: 'speakers.configure'; listId: string; name?: string; eachDurationMs: number; totalDurationMs: number }
  | { type: 'speakers.delete'; listId: string }
  | { type: 'speakers.add'; listId?: string; name: string }
  | { type: 'speakers.edit'; listId: string; index: number; name: string }
  | { type: 'speakers.reorder'; listId: string; fromIndex: number; toIndex: number }
  | { type: 'speakers.remove'; listId?: string; index: number }
  | { type: 'speakers.start'; listId: string }
  | { type: 'speakers.pause'; listId: string }
  | { type: 'speakers.reset-current'; listId: string }
  | { type: 'speakers.advance'; listId?: string; startTimer?: boolean }
  | { type: 'speakers.reset'; listId?: string };

export const legacySpeakerListId = '00000000-0000-4000-8000-000000000001';
export const speakerListLimit = 50;
export const speakerEntryLimit = 200;

export function createClock(durationMs: number): SpeechClock {
  return { durationMs, remainingMs: durationMs, deadlineMs: null };
}

export function defaultSpeechTimers(eachDurationMs = 90_000, totalDurationMs = 0): SpeechTimers {
  return {
    current: createClock(eachDurationMs),
    total: createClock(totalDurationMs),
  };
}

export function speechStopTime(speech: SpeechTimers): number {
  return Math.min(speech.current.deadlineMs ?? Infinity, speech.total.deadlineMs ?? Infinity);
}

function stopClock(clock: SpeechClock, at: number): SpeechClock {
  if (clock.deadlineMs === null) return clock;
  return { ...clock, remainingMs: countdownRemaining(clock.remainingMs, clock.deadlineMs, at), deadlineMs: null };
}

export function pauseSpeech(speech: SpeechTimers, now: number): SpeechTimers {
  if (speech.current.deadlineMs === null && speech.total.deadlineMs === null) return speech;
  const at = Math.min(now, speechStopTime(speech));
  return {
    current: stopClock(speech.current, at),
    total: stopClock(speech.total, at),
  };
}

export function settleSpeech(speech: SpeechTimers, now: number): SpeechTimers {
  if (speechStopTime(speech) > now) return speech;
  return pauseSpeech(speech, now);
}

export function pauseAllSpeakerLists(lists: SpeakerList[], now: number): SpeakerList[] {
  let changed = false;
  const next = lists.map((list) => {
    const speech = pauseSpeech(list.speech, now);
    if (speech === list.speech) return list;
    changed = true;
    return { ...list, speech };
  });
  return changed ? next : lists;
}

export function findSpeakerList(lists: SpeakerList[], listId?: string): SpeakerList {
  const target = listId ? lists.find((item) => item.id === listId) : lists[0];
  if (!target) throw new AppError(404, 'SPEAKER_LIST_NOT_FOUND', '未找到此发言名单。');
  return target;
}

function replaceList(lists: SpeakerList[], updated: SpeakerList): { lists: SpeakerList[]; updatedList: SpeakerList } {
  return {
    lists: lists.map((item) => item.id === updated.id ? updated : item),
    updatedList: updated,
  };
}

function startClocks(speech: SpeechTimers, now: number): SpeechTimers {
  const currentRemaining = speech.current.remainingMs > 0 ? speech.current.remainingMs : speech.current.durationMs;
  const current: SpeechClock = {
    ...speech.current,
    remainingMs: currentRemaining,
    deadlineMs: now + currentRemaining,
  };
  const total: SpeechClock = speech.total.durationMs > 0
    ? { ...speech.total, deadlineMs: now + speech.total.remainingMs }
    : speech.total;
  return { current, total };
}

export function applySpeakerCommand(
  lists: SpeakerList[],
  command: SpeakerCommand,
  commandId: string,
  now: number,
  publishedListId?: string,
): { lists: SpeakerList[]; updatedList?: SpeakerList } {
  switch (command.type) {
    case 'speakers.create': {
      if (lists.length >= speakerListLimit) {
        throw new AppError(409, 'SPEAKER_LIST_LIMIT', '发言名单数量已达到上限。');
      }
      const created: SpeakerList = {
        id: commandId,
        name: command.name,
        entries: [],
        currentIndex: 0,
        speech: defaultSpeechTimers(command.eachDurationMs ?? 90_000, command.totalDurationMs ?? 0),
      };
      return { lists: [...lists, created], updatedList: created };
    }
    case 'speakers.delete': {
      const target = findSpeakerList(lists, command.listId);
      if (publishedListId === target.id) {
        throw new AppError(409, 'SPEAKER_LIST_PUBLISHED', '此发言名单正在投影，请先切换或清空投影后再删除。');
      }
      return { lists: lists.filter((item) => item.id !== target.id) };
    }
    case 'speakers.configure': {
      const target = findSpeakerList(lists, command.listId);
      return replaceList(lists, {
        ...target,
        name: command.name ?? target.name,
        speech: defaultSpeechTimers(command.eachDurationMs, command.totalDurationMs),
      });
    }
    case 'speakers.add': {
      if (!command.listId && lists.length === 0) {
        const created: SpeakerList = {
          id: legacySpeakerListId,
          name: '主发言名单',
          entries: [command.name],
          currentIndex: 0,
          speech: defaultSpeechTimers(),
        };
        return { lists: [created], updatedList: created };
      }
      const target = findSpeakerList(lists, command.listId);
      if (target.entries.length >= speakerEntryLimit) {
        throw new AppError(409, 'SPEAKER_LIMIT', '发言名单已达到人数上限。');
      }
      return replaceList(lists, {
        ...target,
        entries: [...target.entries, command.name],
        speech: settleSpeech(target.speech, now),
      });
    }
    case 'speakers.edit': {
      const target = findSpeakerList(lists, command.listId);
      if (!Number.isInteger(command.index) || command.index < 0 || command.index >= target.entries.length) {
        throw new AppError(404, 'SPEAKER_NOT_FOUND', '未找到此发言者。');
      }
      if (target.entries[command.index] === command.name) return { lists };
      return replaceList(lists, {
        ...target,
        entries: target.entries.with(command.index, command.name),
        speech: settleSpeech(target.speech, now),
      });
    }
    case 'speakers.reorder': {
      const target = findSpeakerList(lists, command.listId);
      if (!Number.isInteger(command.fromIndex) || !Number.isInteger(command.toIndex)
          || command.fromIndex < 0 || command.toIndex < 0
          || command.fromIndex >= target.entries.length || command.toIndex >= target.entries.length) {
        throw new AppError(404, 'SPEAKER_NOT_FOUND', '未找到此发言者。');
      }
      if (command.fromIndex === command.toIndex) return { lists };
      const entries = [...target.entries];
      const [moved] = entries.splice(command.fromIndex, 1);
      entries.splice(command.toIndex, 0, moved!);
      let currentIndex = target.currentIndex;
      if (currentIndex < target.entries.length) {
        if (currentIndex === command.fromIndex) {
          currentIndex = command.toIndex;
        } else if (command.fromIndex < currentIndex && command.toIndex >= currentIndex) {
          currentIndex -= 1;
        } else if (command.fromIndex > currentIndex && command.toIndex <= currentIndex) {
          currentIndex += 1;
        }
      }
      return replaceList(lists, {
        ...target,
        entries,
        currentIndex,
        speech: settleSpeech(target.speech, now),
      });
    }
    case 'speakers.remove': {
      const target = findSpeakerList(lists, command.listId);
      if (!Number.isInteger(command.index) || command.index < 0 || command.index >= target.entries.length) {
        throw new AppError(404, 'SPEAKER_NOT_FOUND', '未找到此发言者。');
      }
      const entries = target.entries.filter((_, index) => index !== command.index);
      if (command.index < target.currentIndex) {
        return replaceList(lists, {
          ...target,
          entries,
          currentIndex: target.currentIndex - 1,
          speech: settleSpeech(target.speech, now),
        });
      }
      if (command.index === target.currentIndex) {
        const paused = pauseSpeech(target.speech, now);
        return replaceList(lists, {
          ...target,
          entries,
          speech: { current: createClock(paused.current.durationMs), total: paused.total },
        });
      }
      return replaceList(lists, {
        ...target,
        entries,
        speech: settleSpeech(target.speech, now),
      });
    }
    case 'speakers.start': {
      const target = findSpeakerList(lists, command.listId);
      const settled = settleSpeech(target.speech, now);
      if (target.currentIndex >= target.entries.length) {
        throw new AppError(409, 'SPEAKER_QUEUE_END', '发言名单已到末尾。');
      }
      if (settled.total.durationMs > 0 && settled.total.remainingMs === 0) {
        throw new AppError(409, 'SPEECH_TOTAL_EXHAUSTED', '全组发言时间已用完。');
      }
      if (settled.current.deadlineMs !== null) {
        return { lists };
      }
      return replaceList(lists, {
        ...target,
        speech: startClocks(settled, now),
      });
    }
    case 'speakers.pause': {
      const target = findSpeakerList(lists, command.listId);
      const paused = pauseSpeech(target.speech, now);
      if (paused === target.speech) return { lists };
      return replaceList(lists, { ...target, speech: paused });
    }
    case 'speakers.reset-current': {
      const target = findSpeakerList(lists, command.listId);
      const paused = pauseSpeech(target.speech, now);
      return replaceList(lists, {
        ...target,
        speech: { current: createClock(paused.current.durationMs), total: paused.total },
      });
    }
    case 'speakers.advance': {
      const target = findSpeakerList(lists, command.listId);
      const paused = pauseSpeech(target.speech, now);
      const nextIndex = Math.min(target.currentIndex + 1, target.entries.length);
      const baseSpeech: SpeechTimers = {
        current: createClock(paused.current.durationMs),
        total: paused.total,
      };
      const canAutoStart = Boolean(
        command.startTimer
        && nextIndex < target.entries.length
        && (paused.total.durationMs === 0 || paused.total.remainingMs > 0),
      );
      return replaceList(lists, {
        ...target,
        currentIndex: nextIndex,
        speech: canAutoStart ? startClocks(baseSpeech, now) : baseSpeech,
      });
    }
    case 'speakers.reset': {
      const target = findSpeakerList(lists, command.listId);
      return replaceList(lists, {
        ...target,
        currentIndex: 0,
        speech: defaultSpeechTimers(target.speech.current.durationMs, target.speech.total.durationMs),
      });
    }
  }
}
