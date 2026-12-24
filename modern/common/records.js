import { formatDuration, formatUtcTimestamp } from './format.js';
import { ATTENDANCE_LABELS, BALLOT_LABELS, FILE_KIND_LABELS, VOTE_METHOD_LABELS } from './i18n.js';
import { renderQrSvg } from './qrcode.js';
import { calculateVoteTarget, getVoteRuleLabel, resolveVoteOutcome } from './voting.js';

/**
 * 转义 HTML 文本与属性特殊字符。
 *
 * @param {string | number} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * 序列化单行 CSV，对公式触发前缀（= + - @ 制表符/换行及全角符号）添加前导单引号防止表格软件公式注入。
 *
 * @param {Array<string | number | null | undefined>} cells
 * @returns {string}
 */
export function csvRow(cells) {
  return cells.map((cell) => {
    const text = cell === null || cell === undefined ? '' : String(cell);
    const prefix = typeof cell === 'string' && /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/u.test(text) ? "'" : '';
    return `"${prefix}${text.replaceAll('"', '""')}"`;
  }).join(',');
}

/**
 * 生成带 UTF-8 BOM 与 CRLF 的逐席表决记录 CSV。
 *
 * @param {string} title
 * @param {Array<{
 *   title: string,
 *   round: number,
 *   methodLabel: string,
 *   rule: string,
 *   target: number | null,
 *   outcome: string,
 *   tally: { yes: number, no: number, abstain: number, pending: number },
 *   records: Array<{ name: string, ballot: 'yes' | 'no' | 'abstain' | null }>
 * }>} rounds
 * @returns {string}
 */
export function ballotCsv(title, rounds) {
  const rows = [csvRow(['委员会', '议题', '轮次', '表决方式', '计票口径', '门槛', '结果', '赞成', '反对', '弃权', '未投', '席位', '选票'])];
  for (const round of rounds) {
    const { yes, no, abstain, pending } = round.tally;
    for (const record of round.records) {
      rows.push(csvRow([
        title,
        round.title,
        round.round,
        round.methodLabel,
        round.rule,
        round.target || null,
        round.outcome,
        yes,
        no,
        abstain,
        pending,
        record.name,
        record.ballot === null ? '未投' : BALLOT_LABELS[record.ballot],
      ]));
    }
  }
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}

function table(headers, rows) {
  const headings = headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join('');
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('\n');
  return `<table><thead><tr>${headings}</tr></thead><tbody>${body}</tbody></table>`;
}

function roundHtml(round) {
  const { yes, no, abstain, pending } = round.tally;
  return `<article>
<h3>${escapeHtml(round.title)} <small>第 ${round.round} 轮</small></h3>
<p>${escapeHtml(round.methodLabel)} · ${escapeHtml(round.rule)} · ${escapeHtml(round.outcome)}</p>
${table(['赞成', '反对', '弃权', '未投', '门槛'], [[yes, no, abstain, pending, round.target || '—']])}
${table(['表决席位', '选票'], round.records.map(({ name, ballot }) => [name, ballot === null ? '未投' : BALLOT_LABELS[ballot]]))}
</article>`;
}

function speakerListHtml(list) {
  const total = list.speech.total.durationMs > 0 ? formatDuration(list.speech.total.durationMs) : '不限';
  const body = list.entries.length
    ? table(['顺序', '席位', '名单位置'], list.entries.map((name, index) => [
      index + 1,
      name,
      index < list.currentIndex ? '已推进' : index === list.currentIndex ? '当前' : '候场',
    ]))
    : '<p>暂无发言席位。</p>';
  return `<article><h3>${escapeHtml(list.name)}</h3><p>每位发言 ${formatDuration(list.speech.current.durationMs)} · 全组时长 ${total}</p>${body}</article>`;
}

/**
 * 生成严格自包含、可打印的离线 HTML 会议记录（同时服务云端双后端与本地版）。
 *
 * @param {{
 *   title: string,
 *   revision?: number,
 *   exportedAt: number,
 *   archivedAt?: number,
 *   sourceLabel?: string,
 *   seats: Array<{ name: string, status: string }>,
 *   speakerLists: Array<{ name: string, entries: string[], currentIndex: number, speech: { current: { durationMs: number }, total: { durationMs: number } } }>,
 *   rounds: Array<{ title: string, round: number, methodLabel: string, rule: string, target: number | null, outcome: string, tally: { yes: number, no: number, abstain: number, pending: number }, records: Array<{ name: string, ballot: 'yes' | 'no' | 'abstain' | null }> }>,
 *   files: Array<{ name: string, kind: 'pdf' | 'image' | 'markdown', pageCount?: number }>
 * }} record
 * @returns {string}
 */
export function meetingRecordHtml(record) {
  const title = escapeHtml(record.title);
  const status = record.archivedAt
    ? `已封存 · ${formatUtcTimestamp(record.archivedAt)}`
    : record.sourceLabel ?? '开放中的会议快照';
  let presentOnly = 0;
  let voting = 0;
  let absent = 0;
  for (const seat of record.seats) {
    if (seat.status === 'voting') voting += 1;
    else if (seat.status === 'present') presentOnly += 1;
    else if (seat.status === 'absent') absent += 1;
  }
  const presentTotal = presentOnly + voting;
  const unmarked = record.seats.length - presentTotal - absent;
  const votingNote = voting > 0 ? `（含出席并投票 ${voting} 席）` : '';
  const metaSuffix = typeof record.revision === 'number' ? ` · 修订 ${record.revision}` : '';

  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title} · 会议记录</title>
<style>
  body { margin: 0; color: #222; background: #fff; font: 16px/1.55 system-ui, "Microsoft YaHei", sans-serif; }
  main { box-sizing: border-box; max-width: 760px; padding: 2rem 1.25rem; margin: auto; }
  h1, h2, h3 { line-height: 1.3; font-weight: 500; overflow-wrap: anywhere; }
  h1 { margin: .1em 0 .35em; font-size: 2rem; }
  h2 { padding-top: 1.1rem; border-top: 1px solid #ddd; margin-top: 1.7rem; }
  h3 { margin: 1.2rem 0 .25rem; }
  small, header p { color: #555; }
  header p { margin: .2em 0; }
  table { width: 100%; border-collapse: collapse; margin: .7rem 0; }
  th, td { text-align: left; padding: .28rem .55rem; border-bottom: 1px solid #ddd; overflow-wrap: anywhere; }
  th { background: #f5f5f5; }
  @media print { main { padding: 0; } thead { display: table-header-group; } tr, h2, h3 { break-inside: avoid; } }
</style>
<main>
<header><p>Console Lite 2 · 会议记录</p><h1>${title}</h1><p>${escapeHtml(status)}</p>
<p>导出于 ${formatUtcTimestamp(record.exportedAt)}${metaSuffix}</p></header>
<section><h2>出席名单</h2><p>出席 ${presentTotal} / ${record.seats.length} 席${votingNote}（缺席 ${absent} · 未点名 ${unmarked}）</p>
${record.seats.length ? table(['席位', '出席状态'], record.seats.map(({ name, status: attendance }) => [name, ATTENDANCE_LABELS[attendance] ?? ATTENDANCE_LABELS.unmarked])) : '<p>暂无席位。</p>'}
</section>
<section><h2>发言名单</h2><p>导出时的各份名单、时长设定与推进位置。</p>
${record.speakerLists.length ? record.speakerLists.map(speakerListHtml).join('\n') : '<p>暂无发言名单。</p>'}
</section>
<section><h2>已结束的表决</h2>
${record.rounds.length ? record.rounds.map(roundHtml).join('\n') : '<p>暂无已结束的表决。</p>'}
</section>
<section><h2>会议资料</h2>
${record.files.length ? table(['资料名称', '类型', '页数'], record.files.map((file) => [
  file.name,
  FILE_KIND_LABELS[file.kind] ?? '文件',
  file.kind === 'pdf'
    ? (typeof file.pageCount === 'number' && file.pageCount > 0 ? `${file.pageCount} 页` : '—')
    : file.kind === 'markdown' ? '文档' : '1 张',
])) : '<p>暂无上传资料。</p>'}
</section></main></html>`;
}

/**
 * 将本地版 v4 会议单轮数据转换为统一导出格式。
 *
 * @param {{ title: string, rule: string, target: number | null }} vote
 * @param {{ closed: boolean, kind?: string, records: Array<{ name: string, status: string }> }} round
 * @param {number} roundNumber
 */
export function buildLocalRecordedRound(vote, round, roundNumber) {
  const tally = { yes: 0, no: 0, abstain: 0, pending: 0 };
  const records = round.records.map((entry) => {
    const ballot = entry.status === 'yes' || entry.status === 'no' || entry.status === 'abstain' ? entry.status : null;
    tally[ballot ?? 'pending'] += 1;
    return { name: entry.name, ballot };
  });
  const target = calculateVoteTarget(vote.rule, tally, records.length, vote.target);
  const outcome = resolveVoteOutcome(vote.rule, target, tally.yes, true, true);
  const methodLabel = round.kind === 'carry'
    ? `${VOTE_METHOD_LABELS['roll-call']}（补录）`
    : VOTE_METHOD_LABELS['roll-call'];
  return {
    title: vote.title,
    round: roundNumber,
    methodLabel,
    rule: getVoteRuleLabel(vote.rule),
    target,
    outcome,
    tally,
    records,
  };
}

/**
 * 将本地版 v4 会议状态转换为与云端一致的 MeetingRecord。
 *
 * @param {any} meeting
 * @param {Array<{ name: string, kind?: string, type?: string, frame?: { pageCount?: number } | null }>} [files=[]]
 * @param {number} [exportedAt=Date.now()]
 */
export function buildLocalMeetingRecord(meeting, files = [], exportedAt = Date.now()) {
  const seats = (meeting.seats ?? []).map((seat) => ({
    name: seat.name,
    status: seat.status === 'pending' ? 'unmarked' : seat.status,
  }));
  const speakerLists = (meeting.speakerLists ?? []).map((list) => ({
    name: list.name,
    entries: [...(list.entries ?? [])],
    // 保留本地版 -1（尚未开始，全员候场）约定，避免将第 0 位误标为「当前」。
    currentIndex: Number.isInteger(list.currentIndex) ? list.currentIndex : -1,
    speech: {
      current: { durationMs: (list.speech?.current?.duration ?? 0) * 1000 },
      total: { durationMs: (list.speech?.total?.duration ?? 0) * 1000 },
    },
  }));
  const rounds = (meeting.votes ?? []).flatMap((vote) =>
    (vote.rounds ?? []).flatMap((round, index) =>
      round.closed ? [buildLocalRecordedRound(vote, round, index + 1)] : []));
  const normalizedFiles = files.map((file) => {
    const kind = file.kind === 'pdf' || file.type === 'application/pdf' ? 'pdf'
      : file.kind === 'markdown' || file.type === 'text/markdown' ? 'markdown' : 'image';
    return {
      name: file.name,
      kind,
      pageCount: kind === 'pdf' ? file.frame?.pageCount : 1,
    };
  });
  return {
    title: (meeting.title ?? '').trim() || '未命名会议',
    exportedAt,
    sourceLabel: '本地会议记录快照',
    seats,
    speakerLists,
    rounds,
    files: normalizedFiles,
  };
}

/**
 * 生成可打印的离线席位入场单 HTML（A4 网格排版，内嵌纯矢量 SVG 二维码，零脚本零外链，严格 CSP）。
 *
 * @param {string} meetingTitle
 * @param {Array<{ seat: string, url: string, expiresAt?: number }>} items
 * @param {number} [generatedAt=Date.now()]
 * @returns {string}
 */
export function seatInvitePrintHtml(meetingTitle, items, generatedAt = Date.now()) {
  const safeTitle = escapeHtml(meetingTitle || 'Console Lite 2');
  const cards = items.map((item) => {
    let qrMarkup;
    try {
      qrMarkup = renderQrSvg(item.url, { ecLevel: 'M', quietZone: 4, ariaLabel: `${item.seat} 入场二维码` });
    } catch {
      try {
        qrMarkup = renderQrSvg(item.url, { ecLevel: 'L', quietZone: 4, ariaLabel: `${item.seat} 入场二维码` });
      } catch {
        qrMarkup = '<div class="pass-qr-fallback">链接过长，请手动输入或复制</div>';
      }
    }
    const expiry = item.expiresAt ? `有效期至 ${formatUtcTimestamp(item.expiresAt)}` : '仅限一次加入';
    return `<article class="pass-card">
  <div class="pass-qr">${qrMarkup}</div>
  <div class="pass-meta">
    <p class="pass-committee">${safeTitle}</p>
    <h2>${escapeHtml(item.seat)}</h2>
    <p class="pass-note">扫码加入电子表决终端 · ${escapeHtml(expiry)}</p>
    <p class="pass-url">${escapeHtml(item.url)}</p>
  </div>
</article>`;
  }).join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${safeTitle} · 席位入场单</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #fff; color: #222; font: 14px/1.45 system-ui, "Microsoft YaHei", sans-serif; }
  main { max-width: 960px; margin: 0 auto; padding: 1.5rem 1.25rem; }
  header { margin-bottom: 1.25rem; padding-bottom: 0.75rem; border-bottom: 1px solid #ddd; }
  header h1 { margin: 0 0 0.25rem; font-size: 1.5rem; font-weight: 500; overflow-wrap: anywhere; }
  header p { margin: 0; color: #555; font-size: 0.85rem; }
  .pass-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.9rem; }
  .pass-card {
    display: flex; align-items: center; gap: 0.85rem;
    padding: 0.75rem; border: 1px dashed #bdbdbd; border-radius: 4px;
    break-inside: avoid; page-break-inside: avoid;
  }
  .pass-qr { flex: 0 0 112px; width: 112px; height: 112px; }
  .pass-qr svg { display: block; width: 100%; height: 100%; }
  .pass-qr-fallback {
    display: flex; align-items: center; justify-content: center;
    width: 100%; height: 100%; padding: 0.45rem;
    border: 1px solid #d0d0d0; color: #555; font-size: 0.72rem; text-align: center;
  }
  .pass-meta { min-width: 0; flex: 1; }
  .pass-committee { margin: 0 0 0.15rem; color: #666; font-size: 0.75rem; overflow-wrap: anywhere; }
  .pass-meta h2 { margin: 0 0 0.25rem; font-size: 1.15rem; font-weight: 600; overflow-wrap: anywhere; }
  .pass-note { margin: 0 0 0.35rem; color: #444; font-size: 0.75rem; }
  .pass-url { margin: 0; color: #555; font: 10px/1.3 ui-monospace, SFMono-Regular, Consolas, monospace; word-break: break-all; }
  @page { size: A4 portrait; margin: 10mm; }
  @media print {
    main { max-width: none; padding: 0; }
    header { margin-bottom: 0.75rem; }
    .pass-grid { gap: 6mm; }
  }
  @media (max-width: 640px) {
    .pass-grid { grid-template-columns: 1fr; }
  }
</style>
<main>
  <header>
    <h1>${safeTitle} · 席位入场单</h1>
    <p>共 ${items.length} 个席位 · 生成于 ${formatUtcTimestamp(generatedAt)} · 每条链接仅限一次加入，请按席位裁切发放。</p>
  </header>
  <section class="pass-grid">${cards || '<p>暂无席位邀请。</p>'}</section>
</main>
</html>`;
}
