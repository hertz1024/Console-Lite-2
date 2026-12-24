import { countdownRemaining, formatClock as sharedFormatClock } from '../../common/format.js'
import type { SpeechTimers } from './api'

export function formatClock(milliseconds: number): string {
  return sharedFormatClock(milliseconds, 'ceil')
}

export function speechState(speech: SpeechTimers, now: number) {
  const stopAt = Math.min(speech.current.deadlineMs ?? Infinity, speech.total.deadlineMs ?? Infinity)
  const at = Math.min(now, stopAt)
  const currentMs = countdownRemaining(speech.current.remainingMs, speech.current.deadlineMs, at)
  const hasTotal = speech.total.durationMs > 0
  const totalMs = hasTotal ? countdownRemaining(speech.total.remainingMs, speech.total.deadlineMs, at) : null
  const running = (speech.current.deadlineMs !== null || speech.total.deadlineMs !== null) && stopAt > now
  const currentExpired = currentMs === 0
  const totalExpired = hasTotal && totalMs === 0
  const canResume = !running
    && !currentExpired
    && currentMs < speech.current.durationMs
    && !totalExpired
  return { currentMs, totalMs, hasTotal, running, currentExpired, totalExpired, canResume }
}
