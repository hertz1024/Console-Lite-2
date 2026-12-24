import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, open as openFile, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { initialMeeting } from '../local/model.js';
import { Documents } from './documents.mjs';

async function workspace(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'console-lite-documents-'));
  assert.equal(dirname(await realpath(root)), temp);
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('a saved meeting is portable, replaces its previous revision and carries PDF bytes and page', async (t) => {
  const root = await workspace(t);
  const writer = new Documents(join(root, 'writer'));
  await writer.restore();
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\nfixture'), randomBytes(130 * 1024)]);
  const figure = randomBytes(128 * 1024 + 1);
  const id = await writer.putAttachment(pdf);
  const picture = await writer.putAttachment(figure);
  const original = {
    ...initialMeeting(), title: '第一委员会', seats: [{ name: '代表团', status: 'present' }],
    selectedVoteId: 'motion', votes: [{
      id: 'motion', title: '动议', rule: 'voting-majority', target: null,
      rounds: [{ kind: 'fresh', closed: true, records: [{ name: '代表团', status: 'yes' }] }],
    }],
  };
  const draft = {
    meeting: original, mode: 'files', selected: id,
    files: [
      { id, name: '议程.pdf', type: 'application/pdf', page: 3 },
      { id: picture, name: '图表 "B".png', type: 'image/png', page: 1 },
    ],
  };
  const path = join(root, '会议.clmeeting');
  await writer.save(draft, path);
  await writer.save({ ...draft, meeting: { ...original, title: '复会' } }, path);
  const content = JSON.parse(gunzipSync(await readFile(path)));
  assert.equal(content.kind, 'console-lite-meeting');
  assert.equal(content.version, 1);
  assert.deepEqual(content.files.map(({ data }) => data), [pdf, figure].map((bytes) => bytes.toString('base64')));

  const anotherComputer = new Documents(join(root, 'reader'));
  await anotherComputer.restore();
  const reopened = await anotherComputer.open(path);
  assert.equal(reopened.filename, '会议.clmeeting');
  assert.equal(reopened.dirty, false);
  assert.equal(reopened.draft.meeting.title, '复会');
  assert.deepEqual(reopened.draft.meeting.seats, original.seats);
  assert.deepEqual(reopened.draft.meeting.votes, original.votes);
  assert.equal(reopened.draft.files[0].page, 3);
  assert.notEqual(reopened.draft.selected, id);
  assert.deepEqual(await anotherComputer.readAttachment(reopened.draft.selected), pdf);
  assert.equal(reopened.draft.files[1].name, draft.files[1].name);
  assert.deepEqual(await anotherComputer.readAttachment(reopened.draft.files[1].id), figure);

  const previous = join(root, '早期桌面文件.clmeeting');
  await writeFile(previous, gzipSync(JSON.stringify({
    kind: 'console-lite-meeting', version: 1, ...draft,
    files: draft.files.map((file, index) => ({ ...file, data: [pdf, figure][index].toString('base64') })),
  })));
  const imported = await anotherComputer.open(previous);
  assert.equal(imported.draft.meeting.title, original.title);
  assert.deepEqual(await anotherComputer.readAttachment(imported.draft.selected), pdf);
});

test('a failed streamed save leaves the existing file and removes the temporary output', async (t) => {
  const root = await workspace(t);
  const writer = new Documents(join(root, 'app'));
  await writer.restore();
  const draft = { meeting: initialMeeting(), mode: 'cover', files: [], selected: null };
  const path = join(root, 'meeting.clmeeting');
  await writer.save(draft, path);
  const original = await readFile(path);

  const first = await writer.putAttachment(randomBytes(256 * 1024));
  const missing = await writer.putAttachment(Buffer.from('fixture'));
  await rm(join(writer.assets, missing));
  await assert.rejects(writer.save({
    ...draft,
    files: [
      { id: first, name: 'file.png', type: 'image/png', page: 1 },
      { id: missing, name: 'removed.pdf', type: 'application/pdf', page: 1 },
    ],
  }, path), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path), original);
  assert.equal(writer.filename, 'meeting.clmeeting');
  assert.deepEqual((await readdir(root)).sort(), ['app', 'meeting.clmeeting']);

  await writeFile(join(writer.assets, first), Buffer.alloc(0));
  await assert.rejects(writer.save({
    ...draft, files: [{ id: first, name: 'file.png', type: 'image/png', page: 1 }],
  }, path), /附件 file\.png 缺失/);
  assert.deepEqual(await readFile(path), original);
});

test('newer recovery wins and an invalid import leaves the existing document intact', async (t) => {
  const root = await workspace(t);
  const folder = join(root, 'app');
  const writer = new Documents(folder);
  await writer.restore();
  const draft = { meeting: initialMeeting(), mode: 'vote', files: [], selected: null };
  const path = join(root, 'current.clmeeting');
  await writer.save(draft, path);
  await Promise.all([
    writer.saveRecovery({ ...draft, meeting: { ...draft.meeting, title: '修改中' } }, true),
    writer.saveRecovery({ ...draft, meeting: { ...draft.meeting, title: '最后一条' } }, true),
  ]);
  const resumed = new Documents(folder);
  const recovered = await resumed.restore();
  assert.equal(recovered.draft.meeting.title, '最后一条');
  assert.equal(recovered.filename, 'current.clmeeting');
  assert.equal(recovered.dirty, true);

  const bad = join(root, 'bad.json');
  await writeFile(bad, '{}');
  await assert.rejects(resumed.open(bad), /Console Lite 2/);
  assert.equal(resumed.filename, 'current.clmeeting');

  const previous = join(root, 'old.json');
  await writeFile(previous, JSON.stringify({ ...draft.meeting, version: 1, title: '早期会议', voteTitle: '早期投票' }));
  await assert.rejects(resumed.open(previous), /Console Lite 2/);
  assert.equal(resumed.filename, 'current.clmeeting');

  const portable = join(root, 'portable-v4.json');
  await writeFile(portable, JSON.stringify({ ...draft.meeting, title: '便携会议' }));
  const imported = await resumed.open(portable);
  assert.equal(imported.draft.meeting.title, '便携会议');
  assert.equal(imported.draft.meeting.version, 4);
  assert.equal(resumed.filename, null);
  assert.equal(imported.dirty, true);
});

test('documents supports markdown attachments across save and reopen', async (t) => {
  const root = await workspace(t);
  const store = new Documents(join(root, 'app'));
  await store.restore();
  const mdBytes = Buffer.from('# 议事规则\n正文段落', 'utf8');
  const mdId = await store.putAttachment(mdBytes);
  const target = join(root, 'md-meeting.clmeeting');
  await store.save({
    meeting: initialMeeting(),
    mode: 'files',
    selected: mdId,
    files: [{ id: mdId, name: '规则.md', type: 'text/markdown', page: 1 }],
  }, target);
  const reopened = await store.open(target);
  assert.equal(reopened.draft.files[0].type, 'text/markdown');
  assert.equal((await store.readAttachment(reopened.draft.files[0].id)).toString('utf8'), '# 议事规则\n正文段落');
});

test('open rolls back written attachments when a later attachment is missing or corrupted', async (t) => {
  const root = await workspace(t);
  const store = new Documents(join(root, 'app'));
  await store.restore();
  const existingPath = join(root, 'existing.clmeeting');
  await store.save({ meeting: initialMeeting(), mode: 'cover', files: [], selected: null }, existingPath);

  const firstId = '11111111-1111-4111-8111-111111111111';
  const secondId = '22222222-2222-4222-8222-222222222222';
  const brokenPath = join(root, 'broken.clmeeting');
  const archive = {
    kind: 'console-lite-meeting',
    version: 1,
    meeting: initialMeeting(),
    mode: 'files',
    selected: firstId,
    files: [
      { id: firstId, name: 'ok.png', type: 'image/png', page: 1, data: Buffer.from('pngbytes').toString('base64') },
      { id: secondId, name: 'missing.pdf', type: 'application/pdf', page: 1, data: '' },
    ],
  };
  for (const data of ['', '!!!!', 'YWJjZA', 'YWJjZA==AAAA', 'YWJjZA-_', 'YR==']) {
    archive.files[1].data = data;
    await writeFile(brokenPath, gzipSync(JSON.stringify(archive)));
    await assert.rejects(store.open(brokenPath), /附件 missing\.pdf (缺失|损坏)/, data);
    assert.deepEqual(await readdir(store.assets), []);
    assert.equal(store.filename, 'existing.clmeeting');
  }
});

test('open rejects null attachment entries cleanly and enforces file size limits', async (t) => {
  const root = await workspace(t);
  const store = new Documents(join(root, 'app'));
  await store.restore();

  const nullItemPath = join(root, 'null-item.clmeeting');
  await writeFile(nullItemPath, gzipSync(JSON.stringify({
    kind: 'console-lite-meeting',
    version: 1,
    meeting: initialMeeting(),
    mode: 'files',
    selected: null,
    files: [null],
  })));
  await assert.rejects(store.open(nullItemPath), (error) => {
    assert.equal(error.name, 'Error');
    assert.match(error.message, /会议附件格式无效/);
    return true;
  });

  const oversizedJson = join(root, 'oversized.json');
  const handle = await openFile(oversizedJson, 'w');
  try {
    await handle.truncate(64 * 1024 * 1024 + 1);
  } finally {
    await handle.close();
  }
  await assert.rejects(store.open(oversizedJson), /会议文件过大/);

  const oversizedGzip = join(root, 'oversized.clmeeting');
  const gzHandle = await openFile(oversizedGzip, 'w');
  try {
    await gzHandle.write(Buffer.from([0x1f, 0x8b]), 0, 2, 0);
    await gzHandle.truncate(512 * 1024 * 1024 + 1);
  } finally {
    await gzHandle.close();
  }
  await assert.rejects(store.open(oversizedGzip), /会议文件过大/);
});
