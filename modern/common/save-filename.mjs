const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

/**
 * 清洗桌面端保存对话框默认文件名：移除控制字符、替换 Windows 非法字符、清理尾随点与空格，并为保留设备名加前缀。
 * @param {unknown} title
 * @param {string} [fallback='未命名会议']
 * @returns {string}
 */
export function sanitizeFilename(title, fallback = '未命名会议') {
  const raw = typeof title === 'string' ? title : '';
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F\uD800-\uDFFF\uFFFD]/gu, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[. ]+$/, '');
  if (!cleaned) return fallback;
  let limited = cleaned;
  if (limited.length > 120) {
    const extMatch = limited.match(/(\.[a-z0-9]{1,10})$/i);
    if (extMatch) {
      const ext = extMatch[1];
      const stem = Array.from(limited.slice(0, limited.length - ext.length))
        .slice(0, Math.max(1, 120 - ext.length)).join('').trim().replace(/[. ]+$/, '');
      limited = (stem || fallback) + ext;
    } else {
      limited = Array.from(limited).slice(0, 120).join('').trim().replace(/[. ]+$/, '') || fallback;
    }
  }
  return WINDOWS_RESERVED_NAME.test(limited) ? `_${limited}` : limited;
}
