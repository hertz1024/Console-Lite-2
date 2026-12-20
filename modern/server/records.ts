import { AppError } from './errors.js';
import type { MeetingFile, Seat, SpeakerList } from './model.js';
import { getVoteFrame, type Vote, type VoteFrame } from './votes.js';

type RecordedRound = VoteFrame & { methodLabel: string; rule: string; outcome: string };

export type MeetingRecord = {
  title: string;
  revision: number;
  exportedAt: number;
  archivedAt?: number;
  seats: Seat[];
  speakerLists: SpeakerList[];
  rounds: RecordedRound[];
  files: MeetingFile[];
};

const ballotLabels = { yes: '赞成', no: '反对', abstain: '弃权' };

export function recordedRound(vote: Vote, number: number): RecordedRound {
  const frame = getVoteFrame(vote, number);
  if (!frame.closed) throw new AppError(409, 'VOTE_ROUND_OPEN', '结束该轮表决后即可导出记录。');
  const rule = vote.majority === 'simple' ? '出席并投票者过半数'
    : vote.majority === 'two-thirds' ? '出席并投票者三分之二'
    : vote.target === -1 ? '旧规则：出席席位减弃权后三分之二'
    : vote.target > 0 ? '指定赞成票数' : '仅计票';
  const outcome = !vote.majority && vote.target === 0 ? '仅计票'
    : !frame.target ? '无有效票'
    : frame.tally.yes >= frame.target ? '通过' : '未通过';
  return { ...frame, methodLabel: vote.method === 'electronic' ? '电子记名表决' : '逐席唱票', rule, outcome };
}

export function sealedRounds(votes: Vote[]): RecordedRound[] {
  return votes.flatMap((vote) => vote.rounds.flatMap((round, index) => round.closed ? [recordedRound(vote, index + 1)] : []));
}

function csvRow(cells: (string | number | null)[]) {
  return cells.map((cell) => {
    const text = cell === null ? '' : String(cell);
    const prefix = typeof cell === 'string' && /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/u.test(text) ? "'" : '';
    return `"${prefix}${text.replaceAll('"', '""')}"`;
  }).join(',');
}

export function ballotCsv(title: string, rounds: RecordedRound[]) {
  const rows = [csvRow(['委员会', '议题', '轮次', '表决方式', '计票口径', '门槛', '结果', '赞成', '反对', '弃权', '未投', '席位', '选票'])];
  for (const round of rounds) {
    const { yes, no, abstain, pending } = round.tally;
    for (const record of round.records) {
      rows.push(csvRow([title, round.title, round.round, round.methodLabel, round.rule, round.target || null, round.outcome,
        yes, no, abstain, pending, record.name, record.ballot === null ? '未投' : ballotLabels[record.ballot]]));
    }
  }
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}

function escapeHtml(value: string | number) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function table(headers: string[], rows: (string | number)[][]) {
  const headings = headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join('');
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('\n');
  return `<table><thead><tr>${headings}</tr></thead><tbody>${body}</tbody></table>`;
}

function roundHtml(round: RecordedRound) {
  const { yes, no, abstain, pending } = round.tally;
  return `<article>
<h3>${escapeHtml(round.title)} <small>第 ${round.round} 轮</small></h3>
<p>${round.methodLabel} · ${round.rule} · ${round.outcome}</p>
${table(['赞成', '反对', '弃权', '未投', '门槛'], [[yes, no, abstain, pending, round.target || '—']])}
${table(['表决席位', '选票'], round.records.map(({ name, ballot }) => [name, ballot === null ? '未投' : ballotLabels[ballot]]))}
</article>`;
}

function durationText(ms: number) {
  const seconds = Math.round(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = seconds % 60;
  const parts = [minutes, remainder].map((value) => String(value).padStart(2, '0'));
  if (hours > 0) parts.unshift(String(hours).padStart(2, '0'));
  return parts.join(':');
}

function speakerListHtml(list: SpeakerList) {
  const total = list.speech.total.durationMs > 0 ? durationText(list.speech.total.durationMs) : '不限';
  const body = list.entries.length
    ? table(['顺序', '席位', '名单位置'], list.entries.map((name, index) => [
      index + 1,
      name,
      index < list.currentIndex ? '已推进' : index === list.currentIndex ? '当前' : '候场',
    ]))
    : '<p>暂无发言席位。</p>';
  return `<article><h3>${escapeHtml(list.name)}</h3><p>每位发言 ${durationText(list.speech.current.durationMs)} · 全组时长 ${total}</p>${body}</article>`;
}

const utc = (time: number) => new Date(time).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';

export function meetingRecordHtml(record: MeetingRecord) {
  const title = escapeHtml(record.title);
  const status = record.archivedAt ? `已封存 · ${utc(record.archivedAt)}` : '开放中的会议快照';
  const present = record.seats.filter((seat) => seat.status === 'present').length;
  const absent = record.seats.filter((seat) => seat.status === 'absent').length;
  const unmarked = record.seats.length - present - absent;
  const attendanceLabel = { present: '出席', absent: '缺席', unmarked: '未点名' };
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
<header><p>Console Lite · 会议记录</p><h1>${title}</h1><p>${status}</p>
<p>导出于 ${utc(record.exportedAt)} · 修订 ${record.revision}</p></header>
<section><h2>出席名单</h2><p>出席 ${present} / ${record.seats.length} 席（缺席 ${absent} · 未点名 ${unmarked}）</p>
${record.seats.length ? table(['席位', '出席状态'], record.seats.map(({ name, status: attendance }) => [name, attendanceLabel[attendance]])) : '<p>暂无席位。</p>'}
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
  file.kind === 'pdf' ? 'PDF' : file.kind === 'markdown' ? 'Markdown' : '图片',
  file.kind === 'pdf' ? `${file.pageCount} 页` : file.kind === 'markdown' ? '文档' : '1 张',
])) : '<p>暂无上传资料。</p>'}
</section></main></html>`;
}
