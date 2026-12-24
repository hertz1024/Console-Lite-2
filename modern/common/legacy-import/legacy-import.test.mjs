import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { Documents } from '../../desktop/documents.mjs';
import { compressSnappySimple, uncompressSnappy } from './snappy.js';
import { readLevelDb, readLevelDbJson } from './leveldb.js';
import { extractTarToMap } from './tar.js';
import { convertLegacyToLocalDraft, estimatePdfPageCount, readLegacyTarBytes } from './index.js';
import { readLegacyTarBytesInBrowser } from './browser.js';

const enc = new TextEncoder();

function encodeVarint32(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}

function encodeVarint64(value) {
  const out = [];
  let v = BigInt(value);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
}

function uint32LE(v) {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function uint64LE(v) {
  const b = BigInt(v);
  const low = Number(b & 0xffffffffn);
  const high = Number((b >> 32n) & 0xffffffffn);
  return [...uint32LE(low), ...uint32LE(high)];
}

/**
 * 构造符合 LevelDB 规范的逻辑记录（封装成 32 KiB 分块物理日志）。
 */
function buildLogFile(records) {
  const out = [];
  for (const rec of records) {
    const header = [0, 0, 0, 0, rec.length & 0xff, (rec.length >>> 8) & 0xff, 1];
    out.push(...header, ...rec);
  }
  return new Uint8Array(out);
}

/**
 * 构造包含若干 InternalKey 的真实 LevelDB SSTable（可选 Snappy 压缩）。
 */
function buildSSTable(items, snappy = true) {
  const sorted = [...items].sort((a, b) => a.key.localeCompare(b.key));
  const dataBytes = [];
  let prev = new Uint8Array(0);
  for (const item of sorted) {
    const userKey = enc.encode(item.key);
    const tag = (BigInt(item.seq) << 8n) | BigInt(item.type ?? 1);
    const fullKey = new Uint8Array([...userKey, ...uint64LE(tag)]);
    let shared = 0;
    while (shared < prev.length && shared < fullKey.length && prev[shared] === fullKey[shared]) shared += 1;
    const nonShared = fullKey.length - shared;
    const val = item.value ?? new Uint8Array(0);
    dataBytes.push(
      ...encodeVarint32(shared),
      ...encodeVarint32(nonShared),
      ...encodeVarint32(val.length),
      ...fullKey.subarray(shared),
      ...val,
    );
    prev = fullKey;
  }
  // 1 restart point at offset 0
  dataBytes.push(...uint32LE(0), ...uint32LE(1));
  const rawDataBlock = new Uint8Array(dataBytes);
  const storedDataBlock = snappy ? compressSnappySimple(rawDataBlock) : rawDataBlock;
  const dataOffset = 0;
  const dataSize = storedDataBlock.length;

  const indexHandle = new Uint8Array([...encodeVarint64(dataOffset), ...encodeVarint64(dataSize)]);
  const indexKey = enc.encode('~');
  const indexBytes = new Uint8Array([
    ...encodeVarint32(0),
    ...encodeVarint32(indexKey.length),
    ...encodeVarint32(indexHandle.length),
    ...indexKey,
    ...indexHandle,
    ...uint32LE(0),
    ...uint32LE(1),
  ]);

  const indexOffset = storedDataBlock.length + 5;
  const indexSize = indexBytes.length;

  const metaHandle = [...encodeVarint64(0), ...encodeVarint64(0)];
  const idxHandle = [...encodeVarint64(indexOffset), ...encodeVarint64(indexSize)];
  const footer = new Uint8Array(48);
  footer.set([...metaHandle, ...idxHandle], 0);
  footer.set(uint64LE(0xdb4775248b80fb57n), 40);

  return new Uint8Array([
    ...storedDataBlock, snappy ? 1 : 0, 0, 0, 0, 0,
    ...indexBytes, 0, 0, 0, 0, 0,
    ...footer,
  ]);
}

function buildWriteBatch(seq, ops) {
  const body = [...uint64LE(seq), ...uint32LE(ops.length)];
  for (const op of ops) {
    const k = enc.encode(op.key);
    body.push(op.type);
    body.push(...encodeVarint32(k.length), ...k);
    if (op.type === 1) {
      body.push(...encodeVarint32(op.value.length), ...op.value);
    }
  }
  return new Uint8Array(body);
}

function buildManifest(activeTableNum, logNumber) {
  const edit = [
    2, ...encodeVarint64(logNumber),
    7, ...encodeVarint32(0), ...encodeVarint64(activeTableNum), ...encodeVarint64(128),
    ...encodeVarint32(1), 65, ...encodeVarint32(1), 90,
  ];
  return buildLogFile([new Uint8Array(edit)]);
}

function buildTar(entries) {
  const chunks = [];
  for (const { name, data, type = '0' } of entries) {
    const header = new Uint8Array(512);
    header.set(enc.encode(name).subarray(0, 100), 0);
    header.set(enc.encode('0000644\0'), 100);
    header.set(enc.encode('0000000\0'), 108);
    header.set(enc.encode('0000000\0'), 116);
    header.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
    header.set(enc.encode('00000000000\0'), 136);
    header.set(enc.encode('        '), 148);
    header[156] = type.charCodeAt(0);
    header.set(enc.encode('ustar\0'), 257);
    header.set(enc.encode('00'), 263);
    let sum = 0;
    for (let i = 0; i < 512; ++i) sum += header[i];
    header.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
    chunks.push(header);
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) chunks.push(new Uint8Array(pad));
    }
  }
  chunks.push(new Uint8Array(1024));
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

test('snappy uncompresses literal and overlapping copy tokens', () => {
  // 构造压缩数据："ABCD" + copy(offset=4, len=8) => "ABCDABCDABCD" (12 字节)
  const compressed = new Uint8Array([
    12,
    (3 << 2) | 0, 65, 66, 67, 68, // literal len=4 "ABCD"
    ((8 - 4) << 2) | 1, 4, // copy-1 len=8, offset=4
  ]);
  const text = new TextDecoder().decode(uncompressSnappy(compressed));
  assert.equal(text, 'ABCDABCDABCD');
});

test('readLevelDb merges Snappy SSTable and WAL with sequence precedence and tombstones', () => {
  const sst = buildSSTable([
    { key: 'alpha', seq: 1, type: 1, value: enc.encode('"from-sst"') },
    { key: 'deleted', seq: 2, type: 1, value: enc.encode('"old"') },
    { key: 'updated', seq: 3, type: 1, value: enc.encode('"v1"') },
  ], true);
  const wal = buildLogFile([
    buildWriteBatch(4, [
      { key: 'deleted', type: 0 },
      { key: 'updated', type: 1, value: enc.encode('"v2"') },
      { key: 'fresh', type: 1, value: enc.encode('42') },
    ]),
  ]);
  const db = new Map([
    ['CURRENT', enc.encode('MANIFEST-000002\n')],
    ['MANIFEST-000002', buildManifest(5, 3)],
    ['000005.ldb', sst],
    ['000004.log', wal],
    // 不在 MANIFEST 中的过期 SSTable 应被忽略
    ['000001.ldb', buildSSTable([{ key: 'stale', seq: 99, type: 1, value: enc.encode('"bad"') }], false)],
  ]);
  const kv = readLevelDbJson(db);
  assert.equal(kv.get('alpha'), 'from-sst');
  assert.equal(kv.get('updated'), 'v2');
  assert.equal(kv.get('fresh'), 42);
  assert.equal(kv.has('deleted'), false);
  assert.equal(kv.has('stale'), false);
  assert.equal(readLevelDb(db).size, 3);
});

test('extractTarToMap blocks path traversal and symlinks while supporting gzip', () => {
  const tar = buildTar([
    { name: 'storage/main.db/CURRENT', data: enc.encode('MANIFEST-000001\n') },
    { name: '../../../etc/passwd', data: enc.encode('nope') },
    { name: '/absolute/evil', data: enc.encode('nope') },
    { name: 'storage/symlink', data: new Uint8Array(0), type: '2' },
  ]);
  const files = extractTarToMap(new Uint8Array(gzipSync(tar)));
  assert.deepEqual([...files.keys()], ['main.db/CURRENT']);
});

function conferenceTar() {
  const confId = 'conf001';
  const mainWal = buildLogFile([
    buildWriteBatch(1, [
      { key: 'list', type: 1, value: enc.encode(JSON.stringify([{ id: confId, name: '安全理事会' }])) },
    ]),
  ]);

  const timer1 = 't1';
  const timer2 = 't2';
  const list1 = 'l1';
  const listCurTimer = 'tlc1';
  const listTotTimer = 'tlt1';
  const vote1 = 'v1';
  const mdFileId = 'fmd1';
  const badFileId = 'fbad1';

  const confSst = buildSSTable([
    { key: 'seats', seq: 1, value: enc.encode(JSON.stringify([
      { name: '中国', present: true }, { name: '法国', present: false },
      { name: '代表𠮷' }, { name: '代表😀' }, { name: '代表\ud800' },
    ])) },
    {
      key: 'timers',
      seq: 2,
      value: enc.encode(JSON.stringify([
        { id: timer1, name: '有主持核心磋商', type: 'standalone' },
        { id: timer2, name: '自由磋商', type: 'standalone' },
        { id: listCurTimer, name: list1, type: 'list-current' },
        { id: listTotTimer, name: list1, type: 'list-total' },
      ])),
    },
    { key: `timer:${timer1}`, seq: 3, value: enc.encode('600') },
    { key: `timer:${timer1}:left`, seq: 4, value: enc.encode('420') },
    { key: `timer:${timer2}`, seq: 5, value: enc.encode('300') },
    { key: `timer:${timer2}:left`, seq: 6, value: enc.encode('300') },
    { key: `timer:${listCurTimer}`, seq: 7, value: enc.encode('60') },
    { key: `timer:${listCurTimer}:left`, seq: 8, value: enc.encode('45') },
    { key: `timer:${listTotTimer}`, seq: 9, value: enc.encode('900') },
    { key: `timer:${listTotTimer}:left`, seq: 10, value: enc.encode('810') },
    { key: 'lists', seq: 11, value: enc.encode(JSON.stringify([{ id: list1, name: '主发言名单' }])) },
    { key: `list:${list1}:seats`, seq: 12, value: enc.encode(JSON.stringify([{ name: '中国', uid: 'u1' }, { name: '法国', uid: 'u2' }])) },
    { key: `list:${list1}:ptr`, seq: 13, value: enc.encode('1') },
    { key: 'votes', seq: 14, value: enc.encode(JSON.stringify([{ id: vote1, name: '决议草案 1.0', rounds: 2, target: -1 }])) },
    { key: `vote:${vote1}:status`, seq: 15, value: enc.encode(JSON.stringify({ iteration: 1, running: false })) },
    { key: `vote:${vote1}:matrix`, seq: 16, value: enc.encode(JSON.stringify([{ name: '中国', vote: 1 }, { name: '法国', vote: -2 }])) },
    {
      key: 'files',
      seq: 17,
      value: enc.encode(JSON.stringify([
        { id: mdFileId, name: '议事草案.md', type: 'text/markdown' },
        { id: badFileId, name: '损坏附件.exe', type: 'application/octet-stream' },
      ])),
    },
  ], true);

  return buildTar([
    { name: 'storage/main.db/000001.log', data: mainWal },
    { name: `storage/${confId}.db/CURRENT`, data: enc.encode('MANIFEST-000002\n') },
    { name: `storage/${confId}.db/MANIFEST-000002`, data: buildManifest(3, 4) },
    { name: `storage/${confId}.db/000003.ldb`, data: confSst },
    { name: `storage/${confId}.files/${mdFileId}`, data: enc.encode('# 草案\n正文内容') },
    { name: `storage/${confId}.files/${badFileId}`, data: new Uint8Array([0x00, 0x01, 0x02]) },
  ]);
}

test('readLegacyTarBytes parses full conference and converts to modern v4 local draft', () => {
  const parsed = readLegacyTarBytes(conferenceTar());
  assert.equal(parsed.conferences.length, 1);
  const conf = parsed.conferences[0];
  assert.equal(conf.name, '安全理事会');
  assert.deepEqual(conf.seats.map(({ name }) => name), ['中国', '法国', '代表𠮷', '代表😀', '代表']);
  assert.equal(conf.timers.length, 2);
  assert.equal(conf.timers[0].left, 420);
  assert.equal(conf.speakerLists[0].eachLeftSeconds, 45);
  assert.equal(conf.speakerLists[0].totalLeftSeconds, 810);
  assert.equal(conf.speakerLists[0].currentIndex, 1);
  assert.equal(conf.votes[0].matrix[0].status, 'yes');
  assert.equal(conf.votes[0].matrix[1].status, 'no');
  assert.equal(conf.files.length, 1);
  assert.equal(conf.files[0].kind, 'markdown');
  assert.equal(conf.warnings.length, 1);

  const draft = convertLegacyToLocalDraft(conf);
  assert.equal(draft.meeting.version, 4);
  assert.equal(draft.meeting.timers.length, 2);
  assert.equal(draft.meeting.speakerLists.length, 1);
  assert.equal(draft.meeting.currentSpeaker, '法国');
  assert.equal(draft.meeting.votes[0].rule, 'legacy-two-thirds');
  assert.equal(draft.meeting.votes[0].rounds[0].closed, true);
  assert.equal(draft.attachments.length, 1);
  assert.equal(draft.attachments[0].type, 'text/markdown');
});

test('concurrent CLI imports preserve existing archives and both outputs reopen on desktop', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'console-lite-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.tar');
  const original = join(dir, '安全理事会.clmeeting');
  await writeFile(source, conferenceTar());
  await writeFile(original, '已编辑的会议');
  const cli = fileURLToPath(new URL('cli.mjs', import.meta.url));
  const run = () => promisify(execFile)(process.execPath, [cli, source, '--out', dir], { windowsHide: true });
  await Promise.all([run(), run()]);
  assert.equal(await readFile(original, 'utf8'), '已编辑的会议');
  assert.deepEqual((await readdir(dir)).sort(), ['source.tar', '安全理事会-2.clmeeting', '安全理事会-3.clmeeting', '安全理事会.clmeeting']);
  const documents = new Documents(join(dir, 'reader'));
  for (const suffix of [2, 3]) {
    const { draft } = await documents.open(join(dir, `安全理事会-${suffix}.clmeeting`));
    assert.equal(draft.meeting.title, '安全理事会');
    assert.equal((await documents.readAttachment(draft.selected)).toString(), '# 草案\n正文内容');
  }
});

test('security hardening: blocks Snappy bomb, PAX UTF-8 paths, drive bypass, BM markdown and duplicate confId', async () => {
  // 1. Snappy 空输入、截断 varint 与压缩比炸弹拒绝
  assert.throws(() => uncompressSnappy(new Uint8Array(0)));
  assert.throws(() => uncompressSnappy(new Uint8Array([0x80])));
  assert.throws(() => uncompressSnappy(new Uint8Array([0x80, 0x80, 0x80, 0x20, 0x00, 0x41])));

  // 2. PAX UTF-8 中文路径按字节切分 + ././C:/ 盘符绕过拦截
  const paxLine = (k, v) => {
    const body = enc.encode(` ${k}=${v}\n`);
    let len = body.length + 1;
    while (String(len).length + body.length !== len) len = String(len).length + body.length;
    return enc.encode(`${len} ${k}=${v}\n`);
  };
  const paxPayload = Buffer.concat([
    paxLine('path', 'storage/安全理事会.db/CURRENT'),
    paxLine('mtime', '1700000000'),
  ]);
  const tarWithPax = buildTar([
    { name: 'PaxHeader', data: paxPayload, type: 'x' },
    { name: 'truncated', data: enc.encode('MANIFEST-000001\n') },
    { name: '././C:/evil.txt', data: enc.encode('evil') },
  ]);
  const extracted = extractTarToMap(tarWithPax);
  assert.deepEqual([...extracted.keys()], ['安全理事会.db/CURRENT']);

  // 3. "BM" 开头 Markdown 不误判 BMP + 重复 confId 去重
  const mainWal = buildLogFile([
    buildWriteBatch(1, [
      {
        key: 'list',
        type: 1,
        value: enc.encode(JSON.stringify([
          { id: 'c1', name: 'BMUN \uD800 测试' },
          { id: 'c1', name: 'BMUN 重复' },
        ])),
      },
    ]),
  ]);
  const confWal = buildLogFile([
    buildWriteBatch(2, [
      { key: 'files', type: 1, value: enc.encode(JSON.stringify([{ id: 'm1', name: 'BMUN.md', type: 'text/markdown' }])) },
    ]),
  ]);
  const bmTar = buildTar([
    { name: 'storage/main.db/000001.log', data: mainWal },
    { name: 'storage/c1.db/000001.log', data: confWal },
    { name: 'storage/c1.files/m1', data: enc.encode('BMUN 2026 Draft Resolution\n正文内容') },
  ]);
  const parsed = readLegacyTarBytes(bmTar);
  assert.equal(parsed.conferences.length, 1);
  assert.equal(parsed.conferences[0].name, 'BMUN  测试');
  assert.equal(parsed.conferences[0].files.length, 1);
  assert.equal(parsed.conferences[0].files[0].kind, 'markdown');
  assert.equal(parsed.conferences[0].files[0].mimeType, 'text/markdown');
});

test('browser legacy tar parser handles gzip archives, rejects gzip bombs/corrupt data and estimates PDF pages', async () => {
  const mainWal = buildLogFile([
    buildWriteBatch(1, [
      { key: 'list', type: 1, value: enc.encode(JSON.stringify([{ id: 'c1', name: '浏览器导入委员会' }])) },
    ]),
  ]);
  const confWal = buildLogFile([
    buildWriteBatch(2, [
      { key: 'seats', type: 1, value: enc.encode(JSON.stringify([{ name: '中国', present: true }])) },
    ]),
  ]);
  const tarBytes = buildTar([
    { name: 'storage/main.db/000001.log', data: mainWal },
    { name: 'storage/c1.db/000001.log', data: confWal },
  ]);
  const gzipped = new Uint8Array(gzipSync(tarBytes));

  const parsed = await readLegacyTarBytesInBrowser(gzipped, { maxBytes: 1024 * 1024 });
  assert.equal(parsed.conferences.length, 1);
  assert.equal(parsed.conferences[0].name, '浏览器导入委员会');
  assert.equal(parsed.conferences[0].seats[0].name, '中国');

  // gzip 炸弹 / 超限解压必须立即中止
  const bigPlain = new Uint8Array(256 * 1024);
  const bomb = new Uint8Array(gzipSync(bigPlain));
  await assert.rejects(
    () => readLegacyTarBytesInBrowser(bomb, { maxBytes: 8 * 1024 }),
    (err) => err?.code === 'ARCHIVE_TOO_LARGE',
  );

  // 损坏 gzip 明确报错
  const brokenGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  await assert.rejects(
    () => readLegacyTarBytesInBrowser(brokenGzip, { maxBytes: 1024 * 1024 }),
    (err) => err?.code === 'LEGACY_ARCHIVE_INVALID',
  );

  // 无 Buffer 依赖的 PDF 页数估算与加密 PDF 返回 null
  assert.equal(estimatePdfPageCount(enc.encode('%PDF-1.7\n1 0 obj << /Type /Pages /Count 7 >> endobj\n')), 7);
  assert.equal(estimatePdfPageCount(enc.encode('%PDF-1.7\n<< /Type /Page >> << /Type /Page >>')), 2);
  assert.equal(estimatePdfPageCount(enc.encode('%PDF-1.7\n<< /Encrypt 1 0 R /Type /Pages /Count 5 >>')), null);
});
