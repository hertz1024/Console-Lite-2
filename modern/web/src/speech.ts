import type { SpeechTimers } from './api'

export function formatClock(milliseconds: number): string {
  const seconds = Math.ceil(Math.max(0, milliseconds) / 1000)
  const components = [Math.floor(seconds / 60) % 60, seconds % 60]
  const hours = Math.floor(seconds / 3600)
  if (hours > 0) components.unshift(hours)
  return components.map(value => String(value).padStart(2, '0')).join(':')
}

export function speechState(speech: SpeechTimers, now: number) {
  const stopAt = Math.min(speech.current.deadlineMs ?? Infinity, speech.total.deadlineMs ?? Infinity)
  const at = Math.min(now, stopAt)
  const currentMs = speech.current.deadlineMs === null
    ? speech.current.remainingMs
    : Math.max(0, speech.current.deadlineMs - at)
  const hasTotal = speech.total.durationMs > 0
  const totalMs = !hasTotal
    ? null
    : speech.total.deadlineMs === null
      ? speech.total.remainingMs
      : Math.max(0, speech.total.deadlineMs - at)
  const running = (speech.current.deadlineMs !== null || speech.total.deadlineMs !== null) && stopAt > now
  const currentExpired = currentMs === 0
  const totalExpired = hasTotal && totalMs === 0
  const canResume = !running
    && speech.current.remainingMs > 0
    && speech.current.remainingMs < speech.current.durationMs
    && !totalExpired
  return { currentMs, totalMs, hasTotal, running, currentExpired, totalExpired, canResume }
}
