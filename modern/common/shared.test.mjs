import assert from 'node:assert/strict';
import test from 'node:test';
import { formatClock, formatDuration, formatUtcTimestamp, parseDurationInput } from './format.js';
import { ATTENDANCE_LABELS, t } from './i18n.js';
import { buildQrSvgPath, encodeQrMatrix, renderQrSvg } from './qrcode.js';
import { ballotCsv, buildLocalMeetingRecord, csvRow, meetingRecordHtml, seatInvitePrintHtml } from './records.js';
import {
  calculateVoteTarget,
  canParticipantAbstain,
  canVoteSeat,
  computeAttendanceCounts,
  isPresentStatus,
  resolveVoteOutcome,
  resolveVoteRuleFromCloud,
} from './voting.js';

// ---------- QR 独立逆向解码器（验证 ISO/IEC 18004 编码完全合规可扫码） ----------
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

function rsSyndromeZero(block, ecCount) {
  for (let i = 0; i < ecCount; i += 1) {
    let val = 0;
    const root = GF_EXP[i];
    for (let j = 0; j < block.length; j += 1) {
      val = gfMul(val, root) ^ block[j];
    }
    if (val !== 0) return false;
  }
  return true;
}

const ALIGN_CENTERS = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70],
];

const BLOCK_SPEC = {
  L: [
    null,
    [7, 1, 19, 0, 0], [10, 1, 34, 0, 0], [15, 1, 55, 0, 0], [20, 1, 80, 0, 0], [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0], [20, 2, 78, 0, 0], [24, 2, 97, 0, 0], [30, 2, 116, 0, 0], [18, 2, 68, 2, 69],
    [20, 4, 81, 0, 0], [24, 2, 92, 2, 93], [26, 4, 107, 0, 0], [30, 3, 115, 1, 116], [22, 5, 87, 1, 88],
  ],
  M: [
    null,
    [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44],
    [30, 1, 50, 4, 51], [22, 6, 36, 2, 37], [22, 8, 37, 1, 38], [24, 4, 40, 5, 41], [24, 5, 41, 5, 42],
  ],
};

function bchRemainder(value, poly, polyDegree) {
  let rem = value;
  for (let i = 31; i >= polyDegree; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - polyDegree);
  }
  return rem;
}

function buildReservedMap(version) {
  const size = version * 4 + 17;
  const reserved = new Uint8Array(size * size);
  const mark = (r, c) => { reserved[r * size + c] = 1; };
  const markFinder = (top, left) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const r = top + dy;
        const c = left + dx;
        if (r >= 0 && r < size && c >= 0 && c < size) mark(r, c);
      }
    }
  };
  markFinder(0, 0);
  markFinder(0, size - 7);
  markFinder(size - 7, 0);
  for (let i = 8; i < size - 8; i += 1) {
    mark(6, i);
    mark(i, 6);
  }
  const centers = ALIGN_CENTERS[version];
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) mark(r + dy, c + dx);
      }
    }
  }
  mark(size - 8, 8);
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      mark(8, i);
      mark(i, 8);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    mark(8, size - 1 - i);
    if (i < 7) mark(size - 1 - i, 8);
  }
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const a = Math.floor(i / 3);
      const b = i % 3;
      mark(size - 11 + b, a);
      mark(a, size - 11 + b);
    }
  }
  return reserved;
}

function qrMask(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: throw new Error('bad mask');
  }
}

function decodeQrMatrix(qr) {
  const { size, modules } = qr;
  const version = (size - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 15);
  assert.equal(version, qr.version);

  // 校验两份 Format Info 完全一致且 BCH 余数为 0
  let fmt1 = 0;
  for (let i = 0; i <= 5; i += 1) fmt1 = (fmt1 << 1) | modules[8 * size + i];
  fmt1 = (fmt1 << 1) | modules[8 * size + 7];
  fmt1 = (fmt1 << 1) | modules[8 * size + 8];
  fmt1 = (fmt1 << 1) | modules[7 * size + 8];
  for (let i = 5; i >= 0; i -= 1) fmt1 = (fmt1 << 1) | modules[i * size + 8];
  let fmt2 = 0;
  for (let i = 0; i <= 6; i += 1) fmt2 = (fmt2 << 1) | modules[(size - 1 - i) * size + 8];
  for (let i = 0; i <= 7; i += 1) fmt2 = (fmt2 << 1) | modules[8 * size + (size - 8 + i)];
  assert.equal(fmt1, fmt2, '两份 Format Info 必须一致');
  const unmaskedFmt = fmt1 ^ 0x5412;
  assert.equal(bchRemainder(unmaskedFmt, 0x537, 10), 0, 'Format Info BCH 校验失败');
  const ecBits = (unmaskedFmt >>> 13) & 0b11;
  const mask = (unmaskedFmt >>> 10) & 0b111;
  const ecLevel = ecBits === 0b01 ? 'L' : ecBits === 0b00 ? 'M' : null;
  assert.ok(ecLevel);
  assert.equal(ecLevel, qr.ecLevel);
  assert.equal(mask, qr.mask);

  // 校验暗模块与 Version Info
  assert.equal(modules[(size - 8) * size + 8], 1, '暗模块必须为深色');
  if (version >= 7) {
    let ver1 = 0;
    let ver2 = 0;
    for (let i = 17; i >= 0; i -= 1) {
      const a = Math.floor(i / 3);
      const b = i % 3;
      ver1 = (ver1 << 1) | modules[(size - 11 + b) * size + a];
      ver2 = (ver2 << 1) | modules[a * size + (size - 11 + b)];
    }
    assert.equal(ver1, ver2, '两份 Version Info 必须一致');
    assert.equal(bchRemainder(ver1, 0x1f25, 12), 0, 'Version Info BCH 校验失败');
    assert.equal(ver1 >>> 12, version, 'Version Info 版本号不匹配');
  }

  // 提取数据位并反掩码
  const reserved = buildReservedMap(version);
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (reserved[r * size + c]) continue;
        const bit = modules[r * size + c] ^ (qrMask(mask, r, c) ? 1 : 0);
        bits.push(bit);
      }
    }
    upward = !upward;
  }

  const [ecPerBlock, g1b, g1d, g2b, g2d] = BLOCK_SPEC[ecLevel][version];
  const totalData = g1b * g1d + g2b * g2d;
  const totalEc = (g1b + g2b) * ecPerBlock;
  const totalCodewords = totalData + totalEc;
  assert.equal(Math.floor(bits.length / 8), totalCodewords, `V${version} EC-${ecLevel} 码字容量与标准不符`);

  const codewords = new Uint8Array(totalCodewords);
  for (let i = 0; i < totalCodewords; i += 1) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i * 8 + k];
    codewords[i] = b;
  }

  // 反交织
  const dataLens = [...Array(g1b).fill(g1d), ...Array(g2b).fill(g2d)];
  const blockCount = dataLens.length;
  const dataBlocks = dataLens.map((len) => new Uint8Array(len));
  const ecBlocks = Array.from({ length: blockCount }, () => new Uint8Array(ecPerBlock));
  let ptr = 0;
  const maxDataLen = Math.max(...dataLens);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (let b = 0; b < blockCount; b += 1) {
      if (col < dataLens[b]) dataBlocks[b][col] = codewords[ptr++];
    }
  }
  for (let col = 0; col < ecPerBlock; col += 1) {
    for (let b = 0; b < blockCount; b += 1) {
      ecBlocks[b][col] = codewords[ptr++];
    }
  }
  // 验证每一块 Reed-Solomon 校验余数全为 0
  for (let b = 0; b < blockCount; b += 1) {
    const full = new Uint8Array(dataBlocks[b].length + ecPerBlock);
    full.set(dataBlocks[b], 0);
    full.set(ecBlocks[b], dataBlocks[b].length);
    assert.equal(rsSyndromeZero(full, ecPerBlock), true, `V${version} EC-${ecLevel} 块 ${b} RS 校验失败`);
  }

  // 拼接数据字节并解析 Byte 模式
  const raw = new Uint8Array(totalData);
  let off = 0;
  for (const blk of dataBlocks) {
    raw.set(blk, off);
    off += blk.length;
  }
  const readBits = (() => {
    let bi = 0;
    return (n) => {
      let val = 0;
      for (let i = 0; i < n; i += 1) {
        val = (val << 1) | ((raw[bi >>> 3] >>> (7 - (bi & 7))) & 1);
        bi += 1;
      }
      return val;
    };
  })();
  const mode = readBits(4);
  assert.equal(mode, 0b0100, '必须为 Byte 模式');
  const len = readBits(version <= 9 ? 8 : 16);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) out[i] = readBits(8);
  return new TextDecoder('utf-8', { fatal: true }).decode(out);
}

test('format helpers normalize durations under and over one hour consistently', () => {
  assert.equal(formatClock(90_000), '01:30');
  assert.equal(formatClock(3_599_000), '59:59');
  assert.equal(formatClock(3_600_000), '01:00:00');
  assert.equal(formatClock(7_200_000), '02:00:00');
  assert.equal(formatClock(-500), '00:00');
  assert.equal(formatDuration(89_600), '01:30');
  assert.equal(formatUtcTimestamp(Date.UTC(2026, 11, 22, 10, 20, 30)), '2026-12-22 10:20:30 UTC');
  assert.equal(parseDurationInput('120:00'), 7200);
  assert.equal(parseDurationInput('02:00:00'), 7200);
  assert.equal(parseDurationInput('01:30'), 90);
  assert.ok(Number.isNaN(parseDurationInput('01:99')));
  assert.ok(Number.isNaN(parseDurationInput('abc')));
});

test('voting helpers align 4-state attendance and all 6 vote rules', () => {
  assert.equal(isPresentStatus('present'), true);
  assert.equal(isPresentStatus('voting'), true);
  assert.equal(isPresentStatus('absent'), false);
  assert.equal(isPresentStatus('unmarked'), false);
  assert.equal(canVoteSeat({ status: 'voting' }), true);
  assert.equal(canParticipantAbstain('voting'), false);
  assert.equal(canParticipantAbstain('present'), true);

  const counts = computeAttendanceCounts([
    { status: 'present' },
    { status: 'voting' },
    { status: 'voting' },
    { status: 'absent' },
    { status: 'unmarked' },
  ]);
  assert.deepEqual(counts, {
    seatCount: 5,
    presentCount: 3,
    votingCount: 2,
    absentCount: 1,
    unmarkedCount: 1,
    simpleMajority: 2,
    twoThirds: 2,
    twentyPercent: 1,
  });

  assert.equal(resolveVoteRuleFromCloud('simple', 0), 'voting-majority');
  assert.equal(resolveVoteRuleFromCloud('two-thirds', 0), 'voting-two-thirds');
  assert.equal(resolveVoteRuleFromCloud('present-simple', 0), 'present-majority');
  assert.equal(resolveVoteRuleFromCloud('present-two-thirds', 0), 'present-two-thirds');
  assert.equal(resolveVoteRuleFromCloud(undefined, 5), 'fixed');
  assert.equal(resolveVoteRuleFromCloud(undefined, 0), 'none');
  assert.equal(resolveVoteRuleFromCloud(undefined, -1), 'legacy-two-thirds');

  const tally = { yes: 2, no: 1, abstain: 3 };
  assert.equal(calculateVoteTarget('none', tally, 6), null);
  assert.equal(calculateVoteTarget('voting-majority', tally, 6), 2);
  assert.equal(calculateVoteTarget('voting-two-thirds', tally, 6), 2);
  assert.equal(calculateVoteTarget('present-majority', tally, 6), 4);
  assert.equal(calculateVoteTarget('present-two-thirds', tally, 6), 4);
  assert.equal(calculateVoteTarget('fixed', tally, 6, 5), 5);
  assert.equal(calculateVoteTarget('legacy-two-thirds', tally, 6), 2);

  assert.equal(resolveVoteOutcome('present-majority', 4, 2, true), '未通过');
  assert.equal(resolveVoteOutcome('voting-majority', 2, 2, true), '通过');
  assert.equal(resolveVoteOutcome('none', null, 2, true, true), '仅计票');
  assert.equal(resolveVoteOutcome('voting-majority', 2, 2, false), '');
});

test('i18n exposes consistent Chinese defaults and English fallbacks', () => {
  assert.equal(ATTENDANCE_LABELS.voting, '出席并投票');
  assert.equal(t('attendance.voting', 'en'), 'Present & Voting');
  assert.equal(t('nonexistent.key', 'en'), 'nonexistent.key');
});

test('records helpers generate strict-CSP HTML, formula-safe CSV, and printable seat passes', () => {
  assert.equal(csvRow(['=SUM(A1:A2)', '正常']), `"'=SUM(A1:A2)","正常"`);
  const record = buildLocalMeetingRecord(
    {
      title: '安理会<演示>',
      seats: [
        { name: '中国', status: 'voting' },
        { name: '法国', status: 'present' },
        { name: '英国', status: 'absent' },
        { name: '观察员', status: 'pending' },
      ],
      speakerLists: [{
        name: '主名单',
        entries: ['中国', '法国'],
        currentIndex: 0,
        speech: { current: { duration: 90 }, total: { duration: 7200 } },
      }],
      votes: [{
        title: '草案 1',
        rule: 'present-majority',
        target: null,
        rounds: [{
          kind: 'fresh',
          closed: true,
          records: [
            { name: '中国', status: 'yes' },
            { name: '法国', status: 'abstain' },
          ],
        }],
      }],
    },
    [{ name: 'draft.pdf', type: 'application/pdf', frame: { pageCount: 3 } }],
    Date.UTC(2026, 11, 22, 12, 0, 0),
  );
  const html = meetingRecordHtml(record);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
  assert.match(html, /安理会&lt;演示&gt;/);
  assert.match(html, /出席 2 \/ 4 席（含出席并投票 1 席）（缺席 1 · 未点名 1）/);
  assert.match(html, /02:00:00/);
  assert.match(html, /按出席席位过半数/);
  assert.match(html, /<td>中国<\/td><td>出席并投票<\/td>/);

  const csv = ballotCsv(record.title, record.rounds);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv, /"按出席席位过半数"/);
  assert.match(csv, /"中国","赞成"/);

  const passes = seatInvitePrintHtml('安理会', [
    { seat: '中国', url: 'https://console.example/#invite=00000000-0000-4000-8000-000000000001.' + 'A'.repeat(43), expiresAt: Date.UTC(2026, 11, 22, 13, 0, 0) },
  ]);
  assert.match(passes, /default-src 'none'; style-src 'unsafe-inline'/);
  assert.doesNotMatch(passes, /<script/i);
  assert.match(passes, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  // 本地版未开始的发言名单（currentIndex: -1）导出 HTML 时必须全部显示「候场」
  const unstartedRecord = buildLocalMeetingRecord({
    title: '未开始发言名单测试',
    seats: [],
    speakerLists: [{
      name: '候场名单',
      entries: ['甲国', '乙国'],
      currentIndex: -1,
      speech: { current: { duration: 60 }, total: { duration: 0 } },
    }],
    votes: [],
  });
  const unstartedHtml = meetingRecordHtml(unstartedRecord);
  assert.match(unstartedHtml, /<td>甲国<\/td><td>候场<\/td>/);
  assert.doesNotMatch(unstartedHtml, /<td>当前<\/td>/);

  // 未打开/未渲染的 PDF 不应误报为 1 页
  const unopenedPdfHtml = meetingRecordHtml(buildLocalMeetingRecord(
    { title: '未打开 PDF 测试', seats: [], speakerLists: [], votes: [] },
    [{ name: 'unopened.pdf', type: 'application/pdf', frame: null }],
  ));
  assert.match(unopenedPdfHtml, /<td>unopened\.pdf<\/td><td>PDF<\/td><td>—<\/td>/);

  // 超出 EC-M（412 字节）的 URL 自动回退 EC-L（<= 520 字节）；仍超限则优雅降级不抛错
  const fallbackPasses = seatInvitePrintHtml('超长测试', [
    { seat: 'EC-L回退席位', url: 'https://console.example/?p=' + 'A'.repeat(430) },
    { seat: '超限降级席位', url: 'https://console.example/?p=' + 'B'.repeat(600) },
  ]);
  assert.match(fallbackPasses, /EC-L回退席位/);
  assert.match(fallbackPasses, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(fallbackPasses, /超限降级席位/);
  assert.match(fallbackPasses, /链接过长，请手动输入或复制/);
});

test('qr encoder produces valid ISO/IEC 18004 matrices across versions V1-V15 and EC levels L/M', () => {
  const samples = [
    'https://a.co',
    'https://console.example/#invite=123e4567-e89b-12d3-a456-426614174000.' + 'AbCdEf1234_-'.repeat(3) + 'XyZ1234',
    'https://console.example/?席位=中华人民共和国&v=1#' + 'K'.repeat(90),
    'X'.repeat(180),
    'Y'.repeat(380),
  ];
  for (const ecLevel of ['L', 'M']) {
    for (const sample of samples) {
      const qr = encodeQrMatrix(sample, { ecLevel });
      const decoded = decodeQrMatrix(qr);
      assert.equal(decoded, sample, `解码失败: ecLevel=${ecLevel}, len=${sample.length}, V=${qr.version}`);
    }
  }
  // 覆盖 V1–V15 全版本容量表校验
  const versionSamples = [10, 24, 40, 60, 80, 100, 120, 150, 180, 210, 250, 280, 320, 360, 400];
  for (const len of versionSamples) {
    const text = 'Z'.repeat(len);
    const qrM = encodeQrMatrix(text, { ecLevel: 'M' });
    assert.equal(decodeQrMatrix(qrM), text);
    const qrL = encodeQrMatrix(text, { ecLevel: 'L' });
    assert.equal(decodeQrMatrix(qrL), text);
  }
  assert.throws(() => encodeQrMatrix('Q'.repeat(600), { ecLevel: 'M' }));
  const svg = renderQrSvg('https://console.example/', { ecLevel: 'M', quietZone: 4, sizePx: 120, ariaLabel: '测试' });
  assert.match(svg, /role="img" aria-label="测试"/);
  const pathData = buildQrSvgPath(encodeQrMatrix('hi'));
  assert.ok(pathData.viewSize === 29 && pathData.path.length > 0);
});
