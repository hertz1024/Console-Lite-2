// 系统时钟回拨时不能增加本次启动前的剩余时间，否则保存后可能超出已配置的时长。
export function countdownRemaining(remainingMs, deadlineMs, now) {
  return deadlineMs === null ? remainingMs : Math.min(remainingMs, Math.max(0, deadlineMs - now));
}

/**
 * 将毫秒时长格式化为统一的时钟文本：
 * - 小于 1 小时显示为 MM:SS（例如 01:30、59:59）
 * - 达到或超过 1 小时显示为 HH:MM:SS（例如 02:00:00）
 *
 * @param {number} milliseconds
 * @param {'ceil' | 'round' | 'floor'} [rounding='ceil']
 * @returns {string}
 */
export function formatClock(milliseconds, rounding = 'ceil') {
  const raw = Math.max(0, Number.isFinite(milliseconds) ? milliseconds : 0) / 1000;
  const seconds = rounding === 'round'
    ? Math.round(raw)
    : rounding === 'floor'
      ? Math.floor(raw)
      : Math.ceil(raw);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = seconds % 60;
  const parts = [minutes, remainder];
  if (hours > 0) parts.unshift(hours);
  return parts.map((value) => String(value).padStart(2, '0')).join(':');
}

/**
 * 格式化静态配置时长（四舍五入至整秒，与云端/本地导出记录共用）。
 *
 * @param {number} milliseconds
 * @returns {string}
 */
export function formatDuration(milliseconds) {
  return formatClock(milliseconds, 'round');
}

/**
 * 将时间戳格式化为 UTC 可读字符串（YYYY-MM-DD HH:MM:SS UTC）。
 *
 * @param {number} timestampMs
 * @returns {string}
 */
export function formatUtcTimestamp(timestampMs) {
  return new Date(timestampMs).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
}

/**
 * 解析时长输入字符串为总秒数，同时兼容 MM:SS（含超 60 分钟如 120:00）与 HH:MM:SS（如 02:00:00）。
 * 无效输入返回 NaN。
 *
 * @param {string} text
 * @returns {number}
 */
export function parseDurationInput(text) {
  if (typeof text !== 'string') return NaN;
  const trimmed = text.trim();
  const hms = trimmed.match(/^(\d{1,3}):([0-5]\d):([0-5]\d)$/);
  if (hms) {
    return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
  }
  const ms = trimmed.match(/^(\d{1,4}):([0-5]\d)$/);
  if (ms) {
    return Number(ms[1]) * 60 + Number(ms[2]);
  }
  return NaN;
}
