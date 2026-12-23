import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from './app.js';
import { cleanupDatabase, parseCleanupArgs } from './cleanup.js';
import { migrate, openDatabase, transaction } from './database.js';
// @ts-expect-error local fixture module is plain ESM JS
import { testPdf } from '../local/test-pdf.mjs';
import { validateUpload } from './files.js';
import { readSnapshots } from './meetings.js';
import { applyCommand, commandBody, createMeetingBody, defaultTimer, type CommandRequest, type ControlSnapshot, type InvitationDetails, type InvitationRequest, type MeetingFile, type MeetingState, type Snapshot, type VoterSnapshot } from './model.js';
import { createRateLimiter } from './ratelimit.js';
import { applySpeakerCommand, legacySpeakerListId, pauseSpeech } from './speakers.js';
import { MeetingUpdates } from './updates.js';
import { applyVoteCommand, castVote, getVoteFrame, renameVoteParticipant, type Vote, type VoteFrame } from './votes.js';

const webOrigin = 'https://console.example';
type RequestOptions = { cookie?: string; json?: unknown; method?: string; origin?: string; signal?: AbortSignal };
type Access = { meetingId: string; snapshot: Snapshot };
type OwnerAccess = { meetingId: string; recoveryKey: string; snapshot: ControlSnapshot };
type Invitation = InvitationDetails & { token: string };

function address(server: Server) {
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

function request(origin: string, path: string, options: RequestOptions = {}) {
  const { cookie, json, method, signal } = options;
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  if (json !== undefined) headers.set('content-type', 'application/json');
  if (options.origin) headers.set('origin', options.origin);
  return fetch(origin + '/api' + path, {
    method: method ?? (json === undefined ? 'GET' : 'POST'), headers, signal,
    body: json === undefined ? undefined : JSON.stringify(json),
  });
}

async function json<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, response.status !== status ? await response.text() : undefined);
  return response.json() as Promise<T>;
}

async function errorCode(response: Response, status: number, code: string) {
  const result = await json<{ error: { code: string } }>(response, status);
  assert.equal(result.error.code, code);
}

function cookie(response: Response) {
  const header = response.headers.get('set-cookie');
  assert.ok(header);
  return header.split(';')[0]!;
}

function controls(snapshot: Snapshot): ControlSnapshot {
  assert.notEqual(snapshot.role, 'projector');
  return snapshot as ControlSnapshot;
}

async function connectStream(origin: string, path: string, cookie: string, timeout = 8_000) {
  const signal = AbortSignal.timeout(timeout);
  const response = await request(origin, path + '/events', { cookie, signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    close: () => reader.cancel(),
    async next() {
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary === -1) {
          const input = await reader.read();
          if (input.done) return null;
          buffer += input.value;
          continue;
        }
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = frame.split('\n').find((line) => line.startsWith('event: '))?.slice(7);
        const data = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
        if (event && data) {
          if (event === 'snapshot') return { event, snapshot: JSON.parse(data) as Snapshot };
          return { event };
        }
      }
    },
  };
}

let sharedAdmin: ReturnType<typeof openDatabase> | undefined;

function getSharedAdmin(databaseUrl: string) {
  sharedAdmin ??= openDatabase(databaseUrl);
  return sharedAdmin;
}

after(async () => {
  if (!sharedAdmin) return;
  const pool = sharedAdmin;
  sharedAdmin = undefined;
  await pool.end();
});

async function testApis(t: TestContext, options: { verifyIdempotentMigrate?: boolean } = {}) {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'Set TEST_DATABASE_URL to a dedicated PostgreSQL test database.');
  const schema = 'console_test_' + randomUUID().replaceAll('-', '');
  const admin = getSharedAdmin(databaseUrl);
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set('options', '-c search_path=' + schema);
  const pool = openDatabase(scoped.href);
  const peerName = 'peer_' + schema;
  scoped.searchParams.set('application_name', peerName);
  const peerPool = openDatabase(scoped.href);
  const servers: Server[] = [];
  t.after(async () => {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    await Promise.all([pool.end(), peerPool.end()]);
    await admin.query('delete from ' + schema + '.meetings').catch(() => {});
    await admin.query('drop schema if exists ' + schema + ' cascade');
  });
  await admin.query('create schema ' + schema);

  await migrate(pool);
  if (options.verifyIdempotentMigrate) await migrate(pool);
  const noLimit = { create: 0, recover: 0, redeem: 0 };
  const server = createApp(pool, { webOrigin, rateLimits: noLimit }).listen(0, '127.0.0.1');
  const peer = createApp(peerPool, { webOrigin, secureCookies: true, rateLimits: noLimit }).listen(0, '127.0.0.1');
  servers.push(server, peer);
  await Promise.all([once(server, 'listening'), once(peer, 'listening')]);
  return { api: address(server), secondApi: address(peer), pool, peerPool, peerName };
}

test('idle streams share committed changes and resync after a lost listener', { timeout: 25_000 }, async (t) => {
  const { api, secondApi, pool, peerPool, peerName } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: 'Synchronization rehearsal' } });
  const owner = cookie(created);
  const { meetingId, snapshot: initial } = await json<OwnerAccess>(created, 201);
  const path = '/meetings/' + meetingId;
  const change = async (expectedRevision: number, command: CommandRequest['command']) => (
    await json<{ snapshot: ControlSnapshot }>(await request(api, path + '/commands', {
      cookie: owner, json: { commandId: randomUUID(), expectedRevision, command },
    }), 200)
  ).snapshot;
  const reads = t.mock.method(peerPool, 'query');
  const streams = await Promise.all(Array.from({ length: 12 }, () => connectStream(secondApi, path, owner, 15_000)));
  const opening = await Promise.all(streams.map((stream) => stream.next()));
  assert.ok(opening.every((value) => value?.snapshot?.revision === initial.revision));

  const afterOpening = reads.mock.callCount();
  await delay(4_100);
  const idleReads = reads.mock.callCount() - afterOpening;
  assert.equal(idleReads, 0);
  const rollback = new Error('Deliberate rollback');
  await assert.rejects(transaction(pool, async (client) => {
    await client.query('update meetings set revision = revision + 1 where id = $1', [meetingId]);
    await delay(120);
    assert.equal(reads.mock.callCount(), afterOpening);
    throw rollback;
  }), rollback);
  await delay(120);
  assert.equal(reads.mock.callCount(), afterOpening);

  const updated = await change(initial.revision, { type: 'timer.configure', label: 'Opening remarks', durationMs: 45_000 });
  const delivered = await Promise.all(streams.map((stream) => stream.next()));
  assert.ok(delivered.every((value) => controls(value!.snapshot!).draft.label === updated.draft.label));
  const updateReads = reads.mock.callCount() - afterOpening;
  assert.equal(updateReads, 1);
  t.diagnostic(`12 streams, 4100 ms idle: ${idleReads} snapshot queries. One committed update: ${updateReads} shared query.`);

  const { rows: [listener] } = await pool.query<{ pid: number }>(
    'select pid from pg_stat_activity where datname = current_database() and application_name = $1 and query = $2',
    [peerName, 'listen console_lite_updates'],
  );
  assert.ok(listener, 'The receiving app has a dedicated notification session.');
  const { rows: [terminated] } = await pool.query<{ stopped: boolean }>(
    'select pg_terminate_backend($1) as stopped', [listener.pid],
  );
  assert.equal(terminated?.stopped, true);
  assert.deepEqual(await Promise.all(streams.map((stream) => stream.next())), Array(12).fill(null));

  const missed = await change(updated.revision, { type: 'timer.start' });
  const reconnected = await connectStream(secondApi, path, owner);
  const fresh = controls((await reconnected.next())!.snapshot!);
  assert.equal(fresh.revision, missed.revision);
  assert.deepEqual(fresh.draft, missed.draft);
  await reconnected.close();
});

test('accountless cloud meeting over HTTP and real PostgreSQL', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t, { verifyIdempotentMigrate: true });
  await json(await request(api, '/health'), 200);
  await errorCode(await request(api, '/meetings', { json: { title: 'wrong origin' }, origin: 'https://other.example' }), 403, 'FORBIDDEN');
  const creation = await request(api, '/meetings', { json: { title: '  Security Council  ' }, origin: webOrigin });
  const owner = cookie(creation);
  const initial = await json<OwnerAccess>(creation, 201);
  const path = '/meetings/' + initial.meetingId;
  assert.match(creation.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
  assert.ok(creation.headers.get('set-cookie')!.includes('Path=/api' + path));
  assert.equal(initial.snapshot.title, 'Security Council');
  assert.equal(initial.snapshot.role, 'owner');
  assert.equal(initial.recoveryKey.length, 43);

  const otherCreation = await request(secondApi, '/meetings', { json: { title: 'Other meeting' }, origin: webOrigin });
  const otherOwner = cookie(otherCreation);
  assert.match(otherCreation.headers.get('set-cookie')!, /Secure;/);
  const other = await json<OwnerAccess>(otherCreation, 201);
  await errorCode(await request(api, path), 401, 'ACCESS_REQUIRED');
  await errorCode(await request(api, path, { cookie: otherOwner }), 401, 'ACCESS_REQUIRED');
  await errorCode(await request(api, '/meetings/' + other.meetingId, { cookie: owner }), 401, 'ACCESS_REQUIRED');

  const issue = (role: 'editor' | 'projector') => request(api, path + '/invites', { cookie: owner, json: { role } })
    .then((response) => json<Invitation>(response, 201));
  const redeem = (token: string, base = api) => request(base, '/invites/redeem', { json: { token } });

  const editorInvite = await issue('editor');
  assert.ok(editorInvite.expiresAt > initial.snapshot.serverNow);
  const redemptions = await Promise.all([redeem(editorInvite.token), redeem(editorInvite.token, secondApi)]);
  const successfulRedemption = redemptions.find((response) => response.status === 200);
  const rejectedRedemption = redemptions.find((response) => response.status === 404);
  assert.ok(successfulRedemption);
  assert.ok(rejectedRedemption);
  await errorCode(rejectedRedemption, 404, 'INVITE_INVALID');
  const editor = cookie(successfulRedemption);
  const editorState = controls((await json<Access>(successfulRedemption, 200)).snapshot);
  assert.equal(editorState.role, 'editor');
  await errorCode(await request(api, path + '/invites', { cookie: editor, json: { role: 'editor' } }), 403, 'FORBIDDEN');
  await errorCode(await request(api, path + '/devices', { cookie: editor }), 403, 'FORBIDDEN');

  const expired = await issue('projector');
  const expiredHash = createHash('sha256').update(expired.token).digest('hex');
  await pool.query("update invitations set expires_at = clock_timestamp() - interval '1 second' where token_hash = $1", [expiredHash]);
  await errorCode(await redeem(expired.token), 404, 'INVITE_INVALID');
  const projectorRedemption = await redeem((await issue('projector')).token);
  const projector = cookie(projectorRedemption);
  const projected = (await json<Access>(projectorRedemption, 200)).snapshot;
  assert.equal(projected.role, 'projector');
  assert.deepEqual(Object.keys(projected).sort(), ['meetingId', 'published', 'revision', 'role', 'serverNow', 'title']);

  const stream = await connectStream(secondApi, path, projector);
  assert.equal((await stream.next())?.snapshot?.published, null);
  const command = (expectedRevision: number, props: CommandRequest['command']): CommandRequest => ({
    commandId: randomUUID(), expectedRevision, command: props,
  });
  const run = (payload: CommandRequest, cookie = editor) => request(api, path + '/commands', { cookie, json: payload });
  const apply = async (payload: CommandRequest) => (await json<{ snapshot: ControlSnapshot }>(await run(payload), 200)).snapshot;
  await errorCode(await run(command(0, { type: 'timer.reset' }), projector), 403, 'FORBIDDEN');
  const configured = await apply(command(0, { type: 'timer.configure', label: 'Private draft', durationMs: 10_000 }));
  assert.equal(configured.revision, 1);
  const start = command(1, { type: 'timer.start' });
  const retries = await Promise.all([apply(start), apply(start)]);
  assert.equal(retries[0].revision, 2);
  assert.equal(retries[1].revision, 2);
  assert.equal(retries[0].draft.deadlineMs, retries[1].draft.deadlineMs);
  assert.equal(retries[0].draft.deadlineMs, Math.min(...retries.map((snapshot) => snapshot.serverNow)) + 10_000);
  await errorCode(await run({ ...start, command: { type: 'timer.reset' } }), 409, 'COMMAND_ID_REUSED');
  await errorCode(await run(command(1, { type: 'timer.reset' })), 409, 'STALE_REVISION');

  const raced = await Promise.all([run(command(2, { type: 'projection.publish' })), run(command(2, { type: 'projection.publish' }), owner)]);
  assert.deepEqual(raced.map((response) => response.status).sort(), [200, 409]);
  for (const response of raced) await response.arrayBuffer();
  assert.equal((await stream.next())?.snapshot?.published?.label, 'Private draft');
  const changed = await apply(command(3, { type: 'timer.pause' }));
  assert.equal(changed.draft.deadlineMs, null);
  assert.ok(changed.draft.remainingMs > 0 && changed.draft.remainingMs < 10_000);
  assert.deepEqual(changed.published, changed.draft);
  const livePause = (await stream.next())?.snapshot;
  assert.deepEqual(livePause?.published, changed.draft);
  assert.equal((await apply(start)).revision, 2);
  const reconnect = await connectStream(secondApi, path, projector);
  const reconnected = (await reconnect.next())?.snapshot;
  assert.equal(reconnected?.revision, 2);
  assert.equal(reconnected?.published?.deadlineMs, changed.published?.deadlineMs);
  await reconnect.close();
  await apply(command(4, { type: 'projection.clear' }));
  assert.equal((await stream.next())?.snapshot?.published, null);
  await stream.close();

  const active = await json<{ devices: { id: string; role: string; current: boolean }[] }>(await request(api, path + '/devices', { cookie: owner }), 200);
  assert.deepEqual(active.devices.map((device) => device.role).sort(), ['editor', 'owner', 'projector']);
  assert.equal(active.devices.find((device) => device.current)?.role, 'owner');
  const editorStream = await connectStream(secondApi, path, editor);
  assert.equal((await editorStream.next())?.snapshot?.revision, 5);
  const revocation = await request(api, path + '/devices/' + editorState.grantId, { cookie: owner, method: 'DELETE' });
  assert.equal(revocation.status, 204);
  assert.equal((await editorStream.next())?.event, 'revoked');
  assert.equal(await editorStream.next(), null);
  await errorCode(await request(api, path, { cookie: editor }), 401, 'ACCESS_REQUIRED');
  await errorCode(await run(command(5, { type: 'timer.reset' })), 401, 'ACCESS_REQUIRED');

  const unused = await issue('editor');
  const recoveryPayload = { recoveryKey: initial.recoveryKey };
  const recoveries = await Promise.all([
    request(api, path + '/recover', { json: recoveryPayload }),
    request(secondApi, path + '/recover', { json: recoveryPayload }),
  ]);
  const recovered = recoveries.find((response) => response.status === 200);
  const denied = recoveries.find((response) => response.status === 401);
  assert.ok(recovered);
  assert.ok(denied);
  const newOwner = cookie(recovered);
  const replacement = await json<OwnerAccess>(recovered, 200);
  await errorCode(denied, 401, 'RECOVERY_INVALID');
  assert.notEqual(replacement.recoveryKey, initial.recoveryKey);
  assert.notEqual(replacement.snapshot.grantId, initial.snapshot.grantId);
  assert.deepEqual(replacement.snapshot.draft, changed.draft);
  assert.equal(replacement.snapshot.revision, 5);
  await errorCode(await request(api, path, { cookie: owner }), 401, 'ACCESS_REQUIRED');
  await errorCode(await request(api, path, { cookie: projector }), 401, 'ACCESS_REQUIRED');
  await errorCode(await redeem(unused.token), 404, 'INVITE_INVALID');
  const newSnapshot = await json<Snapshot>(await request(secondApi, path, { cookie: newOwner }), 200);
  assert.equal(newSnapshot.role, 'owner');
  assert.equal(newSnapshot.revision, 5);
  assert.equal((await json<Snapshot>(await request(api, '/meetings/' + other.meetingId, { cookie: otherOwner }), 200)).revision, 0);

  const newInvite = await json<Invitation>(await request(api, path + '/invites', {
    cookie: newOwner, json: { role: 'projector' },
  }), 201);
  const newProjection = await redeem(newInvite.token, secondApi);
  const newProjector = cookie(newProjection);
  await json<Access>(newProjection, 200);
  const floorStream = await connectStream(secondApi, path, newProjector);
  const floorInitial = (await floorStream.next())!.snapshot!;
  assert.equal(floorInitial.attendance, undefined);
  assert.equal(floorInitial.publishedSpeakerList, undefined);

  const change = async (expected: number, props: CommandRequest['command']) => {
    const result = await run(command(expected, props), newOwner);
    return (await json<{ snapshot: ControlSnapshot }>(result, 200)).snapshot;
  };
  await errorCode(await run(command(5, { type: 'seats.replace', names: ['France', 'France '], rosterRevision: 0 }), newOwner), 400, 'INVALID_REQUEST');
  const roster = await change(5, { type: 'seats.replace', names: ['France', 'Japan', 'Mexico'], rosterRevision: 0 });
  assert.deepEqual(
    roster.seats.map(({ name, present, status }) => ({ name, present, status })),
    ['France', 'Japan', 'Mexico'].map((name) => ({ name, present: false, status: 'unmarked' })),
  );
  assert.ok(roster.seats.every((seat) => /^[0-9a-f-]{36}$/.test(seat.id)));
  const rosterEvent = (await floorStream.next())!.snapshot!;
  assert.equal(rosterEvent.revision, floorInitial.revision + 1);
  assert.equal(rosterEvent.attendance?.presentCount, 0);
  assert.equal(rosterEvent.attendance?.seatCount, 3);
  assert.equal('seats' in rosterEvent, false);
  assert.equal(JSON.stringify(rosterEvent).includes('France'), false);

  await change(6, { type: 'seats.set', name: 'Japan', present: true });
  const markedEvent = (await floorStream.next())!.snapshot!;
  assert.deepEqual(markedEvent.attendance, { presentCount: 1, seatCount: 3, simpleMajority: 1, twoThirds: 1, twentyPercent: 1 });
  const edited = await change(7, { type: 'seats.replace', names: ['Japan', 'Mexico', 'Germany'], rosterRevision: roster.rosterRevision });
  assert.deepEqual(edited.seats.map((seat) => seat.present), [true, false, false]);
  const rosterEditProjection = await json<Snapshot>(await request(api, path, { cookie: newProjector }), 200);
  assert.equal(rosterEditProjection.revision, markedEvent.revision);

  await change(8, { type: 'speakers.add', name: 'Japan' });
  await change(9, { type: 'speakers.add', name: 'Japan' });
  await change(10, { type: 'speakers.add', name: 'Guest' });
  const advanced = await change(11, { type: 'speakers.advance' });
  assert.equal(advanced.speakerLists.length, 1);
  assert.equal(advanced.speakerLists[0]!.id, legacySpeakerListId);
  assert.equal(advanced.speakerLists[0]!.name, '主发言名单');
  assert.deepEqual(advanced.speakerLists[0]!.entries, ['Japan', 'Japan', 'Guest']);
  assert.equal(advanced.speakerLists[0]!.currentIndex, 1);
  const editedQueue = await change(12, { type: 'speakers.remove', index: 0 });
  assert.deepEqual(editedQueue.speakerLists[0]!.entries, ['Japan', 'Guest']);
  assert.equal(editedQueue.speakerLists[0]!.currentIndex, 0);
  const stillPrivate = await json<Snapshot>(await request(api, path, { cookie: newProjector }), 200);
  assert.equal('speakerLists' in stillPrivate, false);
  assert.equal(stillPrivate.publishedSpeakerList, undefined);

  await change(13, { type: 'projection.publish', mode: 'speakers' });
  const speakersEvent = (await floorStream.next())!.snapshot!;
  assert.equal(speakersEvent.revision, markedEvent.revision + 1);
  assert.equal(speakersEvent.published, null);
  assert.deepEqual(speakersEvent.publishedSpeakerList, editedQueue.speakerLists[0]);
  const nextSpeaker = await change(14, { type: 'speakers.advance' });
  assert.equal(nextSpeaker.speakerLists[0]!.currentIndex, 1);
  assert.equal(nextSpeaker.publishedSpeakerList?.currentIndex, 1);
  const liveAdvance = (await floorStream.next())!.snapshot!;
  assert.deepEqual(liveAdvance.publishedSpeakerList, nextSpeaker.speakerLists[0]);
  const reread = await json<Snapshot>(await request(secondApi, path, { cookie: newProjector }), 200);
  assert.deepEqual(reread.publishedSpeakerList, nextSpeaker.speakerLists[0]);

  await change(15, { type: 'projection.publish' });
  const timerEvent = (await floorStream.next())!.snapshot!;
  assert.equal(timerEvent.published?.label, 'Private draft');
  assert.equal(timerEvent.publishedSpeakerList, undefined);
  await change(16, { type: 'seats.replace', names: [], rosterRevision: edited.rosterRevision });
  const clearedRoster = (await floorStream.next())!.snapshot!;
  assert.equal(clearedRoster.attendance, undefined);
  assert.equal(clearedRoster.published?.label, 'Private draft');
  const timerDraft = await change(17, { type: 'timer.configure', label: 'New draft', durationMs: 20_000 });
  assert.equal(timerDraft.published?.label, 'Private draft');
  const timerStarted = await change(18, { type: 'timer.start' });
  assert.ok(timerStarted.draft.deadlineMs);
  assert.equal(timerStarted.published?.deadlineMs, null);
  const unchangedProjector = await json<Snapshot>(await request(secondApi, path, { cookie: newProjector }), 200);
  assert.equal(unchangedProjector.revision, clearedRoster.revision);
  await change(19, { type: 'projection.publish', mode: 'timer' });
  const timerReplacement = (await floorStream.next())!.snapshot!;
  assert.deepEqual(timerReplacement.published, timerStarted.draft);
  await floorStream.close();
});

test('owners can rotate unused invites and one attempt can recover a lost redemption response', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: 'Invitation rehearsal' } });
  const owner = cookie(created);
  const meeting = await json<OwnerAccess>(created, 201);
  const path = '/meetings/' + meeting.meetingId;
  const invites = path + '/invites';
  const issue = async (role: 'editor' | 'projector') => json<Invitation>(
    await request(api, invites, { cookie: owner, json: { role } }), 201);
  const list = async () => (await json<{ invites: InvitationDetails[] }>(
    await request(secondApi, invites, { cookie: owner }), 200)).invites;
  const redeem = (origin: string, token: string, attempt: string) =>
    request(origin, '/invites/redeem', { json: { token, attempt } });
  const attempt = randomBytes(32).toString('base64url');
  const otherAttempt = randomBytes(32).toString('base64url');

  const old = await issue('editor');
  // Simulate the previous schema with an invitation created before the upgrade.
  await pool.query('alter table invitations drop column id, drop column redemption_hash');
  await migrate(pool);
  const [pending] = await list();
  assert.ok(pending);
  assert.deepEqual(pending, { id: pending.id, role: 'editor', expiresAt: old.expiresAt });

  const replacement = await json<Invitation>(await request(api, `${invites}/${pending.id}/reissue`,
    { cookie: owner, method: 'POST' }), 201);
  assert.notEqual(replacement.id, pending.id);
  assert.notEqual(replacement.token, old.token);
  await errorCode(await redeem(secondApi, old.token, attempt), 404, 'INVITE_INVALID');

  const dropped = await redeem(api, replacement.token, attempt);
  const originalCookie = cookie(dropped);
  const original = await json<Access>(dropped, 200);
  const retried = await redeem(secondApi, replacement.token, attempt);
  assert.equal(cookie(retried), originalCookie);
  assert.equal(controls((await json<Access>(retried, 200)).snapshot).grantId, controls(original.snapshot).grantId);
  await errorCode(await redeem(api, replacement.token, otherAttempt), 404, 'INVITE_INVALID');
  assert.deepEqual(await list(), []);
  await errorCode(await request(api, invites, { cookie: originalCookie }), 403, 'FORBIDDEN');
  await errorCode(await request(api, `${invites}/${replacement.id}/reissue`, {
    cookie: owner, method: 'POST',
  }), 409, 'INVITE_UNAVAILABLE');

  const projection = await issue('projector');
  const otherCreated = await request(api, '/meetings', { json: { title: 'Other invitation rehearsal' } });
  const otherOwner = cookie(otherCreated);
  const other = await json<OwnerAccess>(otherCreated, 201);
  await errorCode(await request(secondApi, `/meetings/${other.meetingId}/invites/${projection.id}`, {
    cookie: otherOwner, method: 'DELETE',
  }), 409, 'INVITE_UNAVAILABLE');
  assert.deepEqual((await list()).map(({ id }) => id), [projection.id]);
  assert.equal((await request(secondApi, `${invites}/${projection.id}`, { cookie: owner, method: 'DELETE' })).status, 204);
  await errorCode(await redeem(api, projection.token, attempt), 404, 'INVITE_INVALID');

  const fresh = await issue('projector');
  const projector = await redeem(api, fresh.token, attempt);
  await json<Access>(projector, 200);
  await pool.query("update invitations set used_at = clock_timestamp() - interval '6 minutes' where id = $1", [fresh.id]);
  await errorCode(await redeem(secondApi, fresh.token, attempt), 404, 'INVITE_INVALID');
  await json(await request(api, path, { cookie: cookie(projector) }), 200);

  const editor = controls(original.snapshot).grantId;
  assert.equal((await request(api, `${path}/devices/${editor}`, { cookie: owner, method: 'DELETE' })).status, 204);
  await errorCode(await redeem(secondApi, replacement.token, attempt), 404, 'INVITE_INVALID');
});

test('a recovery attempt returns the same new credentials after a lost response', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: 'Recovery rehearsal' } });
  const owner = cookie(created);
  const meeting = await json<OwnerAccess>(created, 201);
  const path = '/meetings/' + meeting.meetingId;
  const issueInvite = async (device: string) => json<Invitation>(await request(api, path + '/invites', {
    cookie: device, json: { role: 'editor' },
  }), 201);
  const unused = await issueInvite(owner);
  const oldAttempt = { recoveryKey: meeting.recoveryKey, attempt: randomBytes(32).toString('base64url') };
  const recover = (origin: string, payload: { recoveryKey: string; attempt?: string }) =>
    request(origin, path + '/recover', { json: payload });

  const dropped = await recover(api, oldAttempt);
  const newOwner = cookie(dropped);
  const rotated = await json<OwnerAccess>(dropped, 200);
  assert.notEqual(rotated.recoveryKey, meeting.recoveryKey);
  assert.notEqual(rotated.snapshot.grantId, meeting.snapshot.grantId);
  await errorCode(await request(api, path, { cookie: owner }), 401, 'ACCESS_REQUIRED');
  await errorCode(await request(api, '/invites/redeem', { json: { token: unused.token } }), 404, 'INVITE_INVALID');

  const newInvite = await issueInvite(newOwner);
  const retry = await recover(secondApi, oldAttempt);
  assert.equal(cookie(retry), newOwner);
  const retried = await json<OwnerAccess>(retry, 200);
  assert.equal(retried.recoveryKey, rotated.recoveryKey);
  assert.equal(retried.snapshot.grantId, rotated.snapshot.grantId);
  await json<Access>(await request(secondApi, '/invites/redeem', { json: { token: newInvite.token } }), 200);
  await errorCode(await recover(api, { recoveryKey: meeting.recoveryKey }), 401, 'RECOVERY_INVALID');
  const otherAttempt = randomBytes(32).toString('base64url');
  await errorCode(await recover(api, { ...oldAttempt, attempt: otherAttempt }), 401, 'RECOVERY_INVALID');

  await pool.query("update meetings set recovery_retry_expires_at = clock_timestamp() - interval '1 second' where id = $1", [meeting.meetingId]);
  await errorCode(await recover(secondApi, oldAttempt), 401, 'RECOVERY_INVALID');
  await json<OwnerAccess>(await recover(api, { recoveryKey: rotated.recoveryKey, attempt: otherAttempt }), 200);
  await errorCode(await recover(secondApi, oldAttempt), 401, 'RECOVERY_INVALID');
  await errorCode(await request(api, path, { cookie: newOwner }), 401, 'ACCESS_REQUIRED');
});

test('roster changes reject an older draft and keep recent attendance', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: 'Roster rehearsal' } });
  const owner = cookie(created);
  const { meetingId, snapshot: initial } = await json<OwnerAccess>(created, 201);
  const path = '/meetings/' + meetingId;
  const invite = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: { role: 'editor' } }), 201);
  const joined = await request(secondApi, '/invites/redeem', { json: { token: invite.token } });
  const editor = cookie(joined);
  await json<Access>(joined, 200);
  const run = (origin: string, device: string, revision: number, command: CommandRequest['command']) =>
    request(origin, path + '/commands', { cookie: device, json: { commandId: randomUUID(), expectedRevision: revision, command } });
  const saved = async (result: Promise<Response>) => (await json<{ snapshot: ControlSnapshot }>(await result, 200)).snapshot;
  const starting = await saved(run(api, owner, initial.revision, { type: 'seats.replace', names: ['France'], rosterRevision: 0 }));
  assert.equal(starting.rosterRevision, 1);

  // An upgraded meeting retains its stored seats while beginning at roster version zero.
  await pool.query('alter table meetings drop column roster_revision');
  await migrate(pool);
  const migrated = await json<ControlSnapshot>(await request(secondApi, path, { cookie: editor }), 200);
  assert.equal(migrated.rosterRevision, 0);
  assert.deepEqual(migrated.seats, starting.seats);

  const marked = await saved(run(api, owner, migrated.revision, { type: 'seats.set', name: 'France', present: true }));
  assert.equal(marked.rosterRevision, migrated.rosterRevision);
  const fresh = await saved(run(secondApi, editor, migrated.revision, {
    type: 'seats.replace', names: ['France', 'Japan'], rosterRevision: migrated.rosterRevision,
  }));
  assert.deepEqual(
    fresh.seats.map(({ name, present, status }) => ({ name, present, status })),
    [{ name: 'France', present: true, status: 'present' }, { name: 'Japan', present: false, status: 'unmarked' }],
  );
  assert.equal(fresh.rosterRevision, migrated.rosterRevision + 1);

  await errorCode(await run(api, owner, fresh.revision, {
    type: 'seats.replace', names: ['France', 'Canada'], rosterRevision: migrated.rosterRevision,
  }), 409, 'STALE_ROSTER');
  await errorCode(await run(api, owner, fresh.revision, {
    type: 'seats.replace', names: ['France', 'Canada'],
  }), 409, 'STALE_ROSTER');
  const current = await json<ControlSnapshot>(await request(api, path, { cookie: owner }), 200);
  assert.deepEqual(current.seats, fresh.seats);
  assert.equal(current.revision, fresh.revision);
  const reviewed = await saved(run(api, owner, current.revision, {
    type: 'seats.replace', names: ['Japan', 'France', 'Canada'], rosterRevision: current.rosterRevision,
  }));
  assert.equal(reviewed.rosterRevision, current.rosterRevision + 1);
  assert.equal(reviewed.seats[1]?.present, true);
});

test('record exports include closed rounds, and archiving preserves reads and freezes writes', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: '大会 <纪要>' } });
  const owner = cookie(created);
  const initial = await json<OwnerAccess>(created, 201);
  const path = '/meetings/' + initial.meetingId;
  // This meeting was created before the archive column was available.
  await pool.query('alter table meetings drop column archived_at');
  await migrate(pool);
  const issue = async (role: 'editor' | 'projector') => json<Invitation>(
    await request(api, path + '/invites', { cookie: owner, json: { role } }), 201);
  const join = async (role: 'editor' | 'projector') => {
    const response = await request(secondApi, '/invites/redeem', { json: { token: (await issue(role)).token } });
    const access = cookie(response);
    await json<Access>(response, 200);
    return access;
  };
  const editor = await join('editor');
  const projector = await join('projector');
  const unused = await issue('editor');
  let revision = initial.snapshot.revision;
  const envelope = (command: CommandRequest['command'], commandId = randomUUID()) =>
    ({ command, commandId, expectedRevision: revision });
  const run = (command: CommandRequest, grant = owner, base = api) =>
    request(base, path + '/commands', { cookie: grant, json: command });
  const apply = async (command: CommandRequest) => {
    const { snapshot } = await json<{ snapshot: ControlSnapshot }>(await run(command), 200);
    revision = snapshot.revision;
    return snapshot;
  };
  const htmlPath = path + '/record/meeting.html';
  const csvPath = path + '/record/ballots.csv';
  const voteId = randomUUID();
  const roundCsv = `${path}/votes/${voteId}/rounds/1/ballots.csv`;
  const seat = '=SOMETHING("例子")';

  await apply(envelope({ type: 'seats.replace', names: [seat, '法国', '观察席'], rosterRevision: 0 }));
  await apply(envelope({ type: 'seats.set', name: seat, present: true }));
  await apply(envelope({ type: 'seats.set', name: '法国', present: true }));
  await apply(envelope({ type: 'speakers.add', name: '<稿件>' }));
  await apply(envelope({ type: 'votes.create', title: '<表决>', method: 'roll-call', roundLimit: 0, target: 0, majority: 'simple' }, voteId));
  await apply(envelope({ type: 'votes.start', voteId }));
  await errorCode(await run(envelope({ type: 'meeting.archive' })), 409, 'MEETING_VOTE_OPEN');
  await errorCode(await request(api, roundCsv, { cookie: owner }), 409, 'VOTE_ROUND_OPEN');
  const activeCsv = await request(api, csvPath, { cookie: owner });
  assert.equal(activeCsv.status, 200);
  assert.equal((await activeCsv.text()).includes('<表决>'), false);
  await apply(envelope({ type: 'votes.record', voteId, round: 1, seat, ballot: 'yes' }));
  await apply(envelope({ type: 'votes.close', voteId, round: 1 }));
  await apply(envelope({ type: 'timer.start' }));
  await apply(envelope({ type: 'projection.publish' }));

  await errorCode(await run(envelope({ type: 'meeting.archive' }), editor), 403, 'FORBIDDEN');
  await errorCode(await request(api, htmlPath, { cookie: editor }), 403, 'FORBIDDEN');
  await errorCode(await request(api, roundCsv, { cookie: projector }), 403, 'FORBIDDEN');
  const archive = envelope({ type: 'meeting.archive' });
  const archived = await apply(archive);
  assert.equal(typeof archived.archivedAt, 'number');
  assert.equal(archived.draft.deadlineMs, null);
  const screen = await json<Snapshot>(await request(secondApi, path, { cookie: projector }), 200);
  assert.equal(screen.published?.deadlineMs, null);
  assert.ok(screen.published && screen.published.remainingMs > 0);
  const duplicate = await json<{ snapshot: ControlSnapshot }>(await run(archive, owner, secondApi), 200);
  assert.equal(duplicate.snapshot.revision, archived.revision);
  assert.equal(duplicate.snapshot.archivedAt, archived.archivedAt);
  await errorCode(await run(envelope({ type: 'projection.clear' })), 409, 'MEETING_ARCHIVED');
  await errorCode(await run(envelope({ type: 'speakers.advance' }), editor), 409, 'MEETING_ARCHIVED');
  await errorCode(await request(api, path + '/invites', { cookie: owner, json: { role: 'editor' } }), 409, 'MEETING_ARCHIVED');

  const html = await request(api, htmlPath, { cookie: owner });
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-disposition')!, /attachment.*-record\.html/);
  const markup = await html.text();
  assert.match(markup, /大会 &lt;纪要&gt;/);
  assert.match(markup, /&lt;稿件&gt;/);
  assert.match(markup, /已封存/);
  assert.match(markup, /&lt;表决&gt;/);
  assert.equal(markup.includes(initial.recoveryKey), false);
  const csvFile = await request(secondApi, roundCsv, { cookie: editor });
  const bytes = Buffer.from(await csvFile.arrayBuffer());
  assert.equal(csvFile.status, 200);
  assert.equal(bytes.subarray(0, 3).toString('hex'), 'efbbbf');
  assert.match(bytes.toString(), /"'=SOMETHING\(""例子""\)","赞成"/);
  assert.match(bytes.toString(), /"法国","未投"/);
  assert.match(bytes.toString(), /"出席并投票者过半数","1","通过"/);

  const reopened = await apply(envelope({ type: 'meeting.reopen' }));
  assert.equal(reopened.archivedAt, undefined);
  assert.equal(reopened.draft.deadlineMs, null);
  await run(envelope({ type: 'timer.start' }), editor).then(response => json(response, 200));
  await errorCode(await request(api, '/invites/redeem', { json: { token: unused.token } }), 404, 'INVITE_INVALID');
});

test('roll call preserves rounds and publishes only the selected round across clients', { timeout: 20_000 }, async (t) => {
  const { api, secondApi } = await testApis(t);
  const creation = await request(api, '/meetings', { json: { title: '表决演练' } });
  const owner = cookie(creation);
  const { meetingId } = await json<OwnerAccess>(creation, 201);
  const path = '/meetings/' + meetingId;
  const join = async (role: 'editor' | 'projector') => {
    const { token } = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: { role } }), 201);
    const result = await request(secondApi, '/invites/redeem', { json: { token } });
    const device = cookie(result);
    await json<Access>(result, 200);
    return device;
  };
  const editor = await join('editor');
  const projector = await join('projector');
  const other = await request(api, '/meetings', { json: { title: '另一个委员会' } });
  const otherOwner = cookie(other);
  await json<OwnerAccess>(other, 201);

  let revision = 0;
  const envelope = (command: CommandRequest['command']): CommandRequest => ({
    commandId: randomUUID(), expectedRevision: revision, command,
  });
  const submit = (command: CommandRequest, token = owner) => request(api, path + '/commands', { cookie: token, json: command });
  const change = async (command: CommandRequest['command'], token = owner) => {
    const { snapshot } = await json<{ snapshot: ControlSnapshot }>(await submit(envelope(command), token), 200);
    revision = snapshot.revision;
    return snapshot;
  };
  const readProjector = async () => json<Snapshot>(await request(secondApi, path, { cookie: projector }), 200);
  const created = await change({ type: 'votes.create', title: '动议审议', roundLimit: 2, target: -1 });
  const voteId = created.votes[0]!.id;
  const round1 = path + '/votes/' + voteId + '/rounds/1';
  const start = { type: 'votes.start', voteId } as const;
  await errorCode(await submit(envelope(start)), 409, 'VOTE_NO_ATTENDEES');
  await errorCode(await submit(envelope(start), projector), 403, 'FORBIDDEN');
  await errorCode(await request(secondApi, round1, { cookie: projector }), 403, 'FORBIDDEN');
  await errorCode(await request(secondApi, round1, { cookie: otherOwner }), 401, 'ACCESS_REQUIRED');
  await errorCode(await request(secondApi, round1, { cookie: owner }), 404, 'VOTE_ROUND_NOT_FOUND');
  await change({ type: 'seats.replace', names: ['法国', '巴西', '墨西哥', '观察席'], rosterRevision: 0 });
  for (const name of ['法国', '巴西', '墨西哥']) await change({ type: 'seats.set', name, present: true });
  const opened = await change(start, editor);
  assert.deepEqual(opened.votes[0]!.active?.records.map(({ name }) => name), ['法国', '巴西', '墨西哥']);
  const firstProjectorState = await readProjector();
  assert.ok(!Object.hasOwn(firstProjectorState, 'votes'));
  assert.equal(firstProjectorState.publishedVote, undefined);
  assert.ok(!JSON.stringify(firstProjectorState).includes('动议审议'));

  const record = (seat: string, ballot: 'yes' | 'no' | 'abstain', round = 1) => ({
    type: 'votes.record' as const, voteId, round, seat, ballot,
  });
  await errorCode(await submit(envelope(record('观察席', 'yes'))), 404, 'VOTE_SEAT_NOT_FOUND');
  const concurrent = [envelope(record('法国', 'yes')), envelope(record('巴西', 'no'))];
  const responses = await Promise.all([submit(concurrent[0]), submit(concurrent[1], editor)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const winner = responses[0].ok ? 0 : 1;
  const loser = 1 - winner;
  const { snapshot: firstBallot } = await json<{ snapshot: ControlSnapshot }>(responses[winner], 200);
  revision = firstBallot.revision;
  await errorCode(responses[loser], 409, 'STALE_REVISION');
  const { snapshot: duplicate } = await json<{ snapshot: ControlSnapshot }>(
    await submit(concurrent[winner], winner === 0 ? owner : editor), 200,
  );
  assert.equal(duplicate.revision, revision);
  await change(concurrent[loser].command, loser === 0 ? owner : editor);
  assert.equal((await readProjector()).revision, firstProjectorState.revision);

  const stream = await connectStream(secondApi, path, projector);
  assert.equal((await stream.next())?.snapshot?.publishedVote, undefined);
  await change({ type: 'projection.publish-vote', voteId, round: 1 });
  const firstFrame = (await stream.next())!.snapshot!;
  assert.deepEqual(firstFrame.publishedVote?.tally, { yes: 1, no: 1, abstain: 0, pending: 1 });
  await change(record('墨西哥', 'abstain'), editor);
  const liveFrame = (await stream.next())!.snapshot!;
  assert.equal(liveFrame.publishedVote?.target, 2);
  assert.equal(liveFrame.publishedVote?.tally.abstain, 1);
  await change({ type: 'votes.close', voteId, round: 1 });
  const closed = (await stream.next())!.snapshot!;
  assert.equal(closed.publishedVote?.closed, true);
  const archived = await json<VoteFrame>(await request(secondApi, round1, { cookie: editor }), 200);
  assert.deepEqual(archived, closed.publishedVote);
  await errorCode(await submit(envelope(record('法国', 'no'))), 409, 'VOTE_ROUND_NOT_OPEN');

  const next = await change(start);
  assert.deepEqual(next.votes[0]?.active?.tally, archived.tally);
  assert.equal(next.votes[0]?.active?.round, 2);
  await change(record('法国', 'no', 2), editor);
  const stillRound1 = await readProjector();
  assert.equal(stillRound1.revision, closed.revision);
  assert.deepEqual(stillRound1.publishedVote, archived);
  await change({ type: 'projection.publish-vote', voteId, round: 2 });
  const secondFrame = (await stream.next())!.snapshot!;
  assert.equal(secondFrame.publishedVote?.round, 2);
  assert.deepEqual(secondFrame.publishedVote?.tally, { yes: 0, no: 2, abstain: 1, pending: 0 });
  await stream.close();
  const reconnected = await connectStream(secondApi, path, projector);
  assert.deepEqual((await reconnected.next())?.snapshot?.publishedVote, secondFrame.publishedVote);
  await change({ type: 'projection.publish' });
  const timer = (await reconnected.next())!.snapshot!;
  assert.ok(timer.published);
  assert.equal(timer.publishedVote, undefined);
  await reconnected.close();
});

test('electronic voting accepts independent seat ballots and freezes a recorded result', { timeout: 20_000 }, async (t) => {
  const { api, secondApi } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: '会场联动' } });
  const owner = cookie(created);
  const meeting = await json<OwnerAccess>(created, 201);
  const path = '/meetings/' + meeting.meetingId;
  let revision = meeting.snapshot.revision;
  const command = (action: CommandRequest['command'], expectedRevision = revision): CommandRequest =>
    ({ commandId: randomUUID(), expectedRevision, command: action });
  const submit = (input: CommandRequest, cookie = owner) => request(api, path + '/commands', { cookie, json: input });
  const change = async (action: CommandRequest['command']) => {
    const { snapshot } = await json<{ snapshot: ControlSnapshot }>(await submit(command(action)), 200);
    revision = snapshot.revision;
    return snapshot;
  };
  const issue = (input: InvitationRequest) => request(api, path + '/invites', { cookie: owner, json: input });
  const join = async (input: InvitationRequest) => {
    const { token } = await json<Invitation>(await issue(input), 201);
    const response = await request(secondApi, '/invites/redeem', { json: { token } });
    const grant = cookie(response);
    const access = await json<Access>(response, 200);
    return { grant, snapshot: access.snapshot };
  };
  await change({ type: 'seats.replace', names: ['法国', '巴西', '墨西哥', '观察席'], rosterRevision: 0 });
  await errorCode(await issue({ role: 'voter', seat: '其他席位' }), 404, 'SEAT_NOT_FOUND');
  for (const name of ['法国', '巴西', '墨西哥']) await change({ type: 'seats.set', name, present: true });
  const replaced = await join({ role: 'voter', seat: '法国' });
  const france = await join({ role: 'voter', seat: '法国' });
  await errorCode(await request(secondApi, path, { cookie: replaced.grant }), 401, 'ACCESS_REQUIRED');
  const brazil = await join({ role: 'voter', seat: '巴西' });
  const mexico = await join({ role: 'voter', seat: '墨西哥' });
  const observer = await join({ role: 'voter', seat: '观察席' });
  const projector = await join({ role: 'projector' });
  assert.equal(france.snapshot.role, 'voter');
  assert.deepEqual(Object.keys(france.snapshot).sort(), ['activeBallot', 'grantId', 'meetingId', 'revision', 'role', 'seat', 'seatId', 'serverNow', 'title']);
  assert.equal((france.snapshot as VoterSnapshot).activeBallot, null);

  const added = await change({ type: 'votes.create', title: '决议草案', method: 'electronic', majority: 'two-thirds', target: 0, roundLimit: 2 });
  const voteId = added.votes[0]!.id;
  const ready = await change({ type: 'votes.create', title: '下一项动议', method: 'electronic', target: 0, roundLimit: 1 });
  await change({ type: 'votes.start', voteId });
  await errorCode(await submit(command({ type: 'votes.start', voteId: ready.votes[1]!.id })), 409, 'ELECTRONIC_VOTE_OPEN');
  await errorCode(await submit(command({ type: 'votes.record', voteId, round: 1, seat: '法国', ballot: 'yes' })),
    403, 'ELECTRONIC_BALLOT_REQUIRED');
  const onAir = await change({ type: 'projection.publish-vote', voteId, round: 1 });
  const cast = (ballot: 'yes' | 'no' | 'abstain', version = 0) => command({ type: 'votes.cast', voteId, round: 1, ballot }, version);
  await errorCode(await submit(cast('yes')), 403, 'FORBIDDEN');
  await errorCode(await submit(cast('yes'), observer.grant), 403, 'VOTE_SEAT_NOT_FOUND');
  await errorCode(await submit(command({ type: 'projection.clear' }), france.grant), 403, 'FORBIDDEN');
  const historyPath = path + '/votes/' + voteId + '/rounds/1';
  await errorCode(await request(secondApi, historyPath, { cookie: france.grant }), 403, 'FORBIDDEN');
  const stream = await connectStream(secondApi, path, projector.grant);
  assert.equal((await stream.next())?.snapshot?.publishedVote?.tally.pending, 3);
  const first = cast('yes');
  const confirmed = (await json<{ snapshot: VoterSnapshot }>(await submit(first, france.grant), 200)).snapshot;
  assert.equal(confirmed.activeBallot?.version, 1);
  const live = (await stream.next())?.snapshot?.publishedVote;
  assert.equal(live?.tally.yes, 1);
  assert.equal(live?.target, 1);
  assert.equal(live?.tally.pending, 2);
  await errorCode(await submit(cast('no'), france.grant), 409, 'STALE_BALLOT');
  const responses = await Promise.all([submit(cast('no'), brazil.grant), submit(cast('abstain'), mexico.grant)]);
  for (const [index, response] of responses.entries()) {
    const { snapshot } = await json<{ snapshot: VoterSnapshot }>(response, 200);
    assert.equal(snapshot.activeBallot?.ballot, index === 0 ? 'no' : 'abstain');
    assert.ok(!Object.hasOwn(snapshot, 'publishedVote'));
  }
  assert.equal((await json<{ snapshot: VoterSnapshot }>(await submit(first, france.grant), 200)).snapshot.revision, confirmed.revision);
  await json(await submit(cast('no', 1), france.grant), 200);

  const { snapshot: closed } = await json<{ snapshot: ControlSnapshot }>(
    await submit(command({ type: 'votes.close', voteId, round: 1 }, onAir.revision)), 200,
  );
  revision = closed.revision;
  assert.equal(closed.publishedVote?.closed, true);
  assert.deepEqual(closed.publishedVote?.tally, { yes: 0, no: 2, abstain: 1, pending: 0 });
  assert.equal(closed.publishedVote?.target, 2);
  await errorCode(await submit(cast('yes', 2), france.grant), 409, 'VOTE_ROUND_NOT_OPEN');
  await stream.close();

  const fresh = await change({ type: 'votes.start', voteId });
  assert.equal(fresh.votes[0]?.active?.tally.pending, 3);
  assert.equal(fresh.publishedVote?.round, 1);
  await change({ type: 'seats.replace', names: ['巴西', '墨西哥', '观察席'], rosterRevision: 1 });
  await errorCode(await request(secondApi, path, { cookie: france.grant }), 401, 'ACCESS_REQUIRED');
  assert.deepEqual((await json<VoteFrame>(await request(secondApi, historyPath, { cookie: owner }), 200)).tally,
    { yes: 0, no: 2, abstain: 1, pending: 0 });
});

test('multiple speaker lists link personal and total clocks, isolate drafts, pause on archive and backfill legacy rows', { timeout: 20_000 }, async (t) => {
  // Deterministic interlock math for linked personal/total clocks.
  const idA = randomUUID();
  let state = applySpeakerCommand([], { type: 'speakers.create', name: 'A', eachDurationMs: 60_000, totalDurationMs: 100_000 }, idA, 1_000).lists;
  state = applySpeakerCommand(state, { type: 'speakers.add', listId: idA, name: '法国' }, randomUUID(), 1_000).lists;
  state = applySpeakerCommand(state, { type: 'speakers.add', listId: idA, name: '巴西' }, randomUUID(), 1_000).lists;
  state = applySpeakerCommand(state, { type: 'speakers.start', listId: idA }, randomUUID(), 1_000).lists;
  assert.equal(state[0]!.speech.current.deadlineMs, 61_000);
  assert.equal(state[0]!.speech.total.deadlineMs, 101_000);
  // Personal clock expires at 61_000; advancing at 80_000 deducts only 60_000 from total.
  state = applySpeakerCommand(state, { type: 'speakers.advance', listId: idA, startTimer: true }, randomUUID(), 80_000).lists;
  assert.equal(state[0]!.currentIndex, 1);
  assert.equal(state[0]!.speech.current.remainingMs, 60_000);
  assert.equal(state[0]!.speech.current.deadlineMs, 140_000);
  assert.equal(state[0]!.speech.total.remainingMs, 40_000);
  assert.equal(state[0]!.speech.total.deadlineMs, 120_000);
  // Total clock expires before personal at 120_000; pausing later settles both at 120_000.
  const stopped = pauseSpeech(state[0]!.speech, 150_000);
  assert.equal(stopped.total.remainingMs, 0);
  assert.equal(stopped.current.remainingMs, 20_000);
  assert.equal(stopped.total.deadlineMs, null);
  assert.equal(stopped.current.deadlineMs, null);
  state = applySpeakerCommand(state, { type: 'speakers.reset-current', listId: idA }, randomUUID(), 150_000).lists;
  assert.equal(state[0]!.speech.current.remainingMs, 60_000);
  assert.equal(state[0]!.speech.total.remainingMs, 0);
  assert.throws(() => applySpeakerCommand(state, { type: 'speakers.start', listId: idA }, randomUUID(), 150_000), /全组发言时间已用完/);

  // Real PostgreSQL integration for draft isolation, delete guard, archive pause, HTML export and legacy backfill.
  const { api, secondApi, pool } = await testApis(t);
  const setup = await request(api, '/meetings', { json: { title: '多发言名单演练' } });
  const ownerCookie = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;
  const projInvite = await json<Invitation>(await request(api, path + '/invites', { cookie: ownerCookie, json: { role: 'projector' } }), 201);
  const projRedeem = await request(secondApi, '/invites/redeem', { json: { token: projInvite.token } });
  const projectorCookie = cookie(projRedeem);
  await json<Access>(projRedeem, 200);

  let revision = meeting.snapshot.revision;
  const send = async (command: CommandRequest['command'], commandId = randomUUID()) => {
    const response = await request(api, path + '/commands', {
      cookie: ownerCookie, json: { commandId, expectedRevision: revision, command },
    });
    const payload = await json<{ snapshot: ControlSnapshot }>(response, 200);
    revision = payload.snapshot.revision;
    return payload.snapshot;
  };
  const sendRaw = (command: CommandRequest['command'], commandId = randomUUID()) =>
    request(api, path + '/commands', { cookie: ownerCookie, json: { commandId, expectedRevision: revision, command } });

  const listA = randomUUID();
  const listB = randomUUID();
  await send({ type: 'speakers.create', name: '主发言名单', eachDurationMs: 120_000, totalDurationMs: 600_000 }, listA);
  await send({ type: 'speakers.create', name: '有主持核心磋商', eachDurationMs: 60_000, totalDurationMs: 0 }, listB);
  await send({ type: 'speakers.add', listId: listA, name: '法国' });
  await send({ type: 'speakers.add', listId: listA, name: '巴西' });
  await send({ type: 'speakers.add', listId: listB, name: '墨西哥' });

  await send({ type: 'projection.publish', mode: 'speakers', listId: listA });
  const projStream = await connectStream(secondApi, path, projectorCookie);
  const projOnA = (await projStream.next())!.snapshot!;
  assert.equal(projOnA.publishedSpeakerList?.id, listA);
  assert.equal(projOnA.publishedSpeakerList?.name, '主发言名单');

  // Working on list B must NOT leak or bump projector revision.
  await send({ type: 'speakers.start', listId: listB });
  await send({ type: 'speakers.advance', listId: listB, startTimer: true });
  const projStillA = await json<Snapshot>(await request(secondApi, path, { cookie: projectorCookie }), 200);
  assert.equal(projStillA.revision, projOnA.revision);
  assert.equal(JSON.stringify(projStillA).includes('有主持核心磋商'), false);
  assert.equal(JSON.stringify(projStillA).includes('墨西哥'), false);

  // Deleting a currently published list is rejected.
  await errorCode(await sendRaw({ type: 'speakers.delete', listId: listA }), 409, 'SPEAKER_LIST_PUBLISHED');

  // Advance list A with startTimer atomically updates the projector.
  const advancedA = await send({ type: 'speakers.advance', listId: listA, startTimer: true });
  assert.equal(advancedA.publishedSpeakerList?.currentIndex, 1);
  assert.ok(advancedA.publishedSpeakerList?.speech.current.deadlineMs);
  assert.ok(advancedA.publishedSpeakerList?.speech.total.deadlineMs);
  const projAdvanced = (await projStream.next())!.snapshot!;
  assert.equal(projAdvanced.publishedSpeakerList?.currentIndex, 1);
  assert.ok(projAdvanced.publishedSpeakerList?.speech.current.deadlineMs);

  // Archiving pauses all running speaker lists and notifies the projector.
  const archived = await send({ type: 'meeting.archive' });
  for (const item of archived.speakerLists) {
    assert.equal(item.speech.current.deadlineMs, null);
    assert.equal(item.speech.total.deadlineMs, null);
  }
  const projArchived = (await projStream.next())!.snapshot!;
  assert.equal(projArchived.publishedSpeakerList?.speech.current.deadlineMs, null);
  assert.equal(projArchived.publishedSpeakerList?.speech.total.deadlineMs, null);
  await projStream.close();

  // HTML export contains both named speaker lists.
  const html = await (await request(api, path + '/record/meeting.html', { cookie: ownerCookie })).text();
  assert.match(html, /主发言名单/);
  assert.match(html, /有主持核心磋商/);
  assert.match(html, /墨西哥/);

  // Reopen and delete non-published list B.
  await send({ type: 'meeting.reopen' });
  const afterDelete = await send({ type: 'speakers.delete', listId: listB });
  assert.deepEqual(afterDelete.speakerLists.map((item) => item.id), [listA]);

  // Legacy speaker_queue / published_queue backfill migration is idempotent.
  const legacyMeetingId = randomUUID();
  const legacyRecovery = randomBytes(32).toString('base64url');
  await pool.query(
    `insert into meetings (id, title, recovery_hash, draft, speaker_queue, published_queue, speaker_lists, published_speaker_list)
     values ($1, '旧队列迁移测试', $2, $3, $4, $5, '[]'::jsonb, null)`,
    [
      legacyMeetingId,
      createHash('sha256').update(legacyRecovery).digest('hex'),
      JSON.stringify({ label: 'Timer', durationMs: 60_000, remainingMs: 60_000, deadlineMs: null }),
      JSON.stringify({ entries: ['德国', '日本'], currentIndex: 1 }),
      JSON.stringify({ entries: ['德国', '日本'], currentIndex: 1 }),
    ],
  );
  await migrate(pool);
  await migrate(pool);
  const { rows: [migrated] } = await pool.query<{ speaker_lists: ControlSnapshot['speakerLists']; published_speaker_list: ControlSnapshot['publishedSpeakerList'] }>(
    'select speaker_lists, published_speaker_list from meetings where id = $1',
    [legacyMeetingId],
  );
  assert.equal(migrated!.speaker_lists.length, 1);
  assert.equal(migrated!.speaker_lists[0]!.id, legacySpeakerListId);
  assert.equal(migrated!.speaker_lists[0]!.name, '主发言名单');
  assert.deepEqual(migrated!.speaker_lists[0]!.entries, ['德国', '日本']);
  assert.equal(migrated!.speaker_lists[0]!.currentIndex, 1);
  assert.equal(migrated!.published_speaker_list?.id, legacySpeakerListId);
  assert.equal(migrated!.published_speaker_list?.speech.current.durationMs, 90_000);
});

test('stable seat IDs preserve live terminals on rename, track three-state attendance, batch invite and backfill legacy seats', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const setup = await request(api, '/meetings', { json: { title: '稳定席位演练' } });
  const owner = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;
  let revision = meeting.snapshot.revision;
  const send = async (command: CommandRequest['command'], commandId = randomUUID()) => {
    const response = await request(api, path + '/commands', {
      cookie: owner, json: { commandId, expectedRevision: revision, command },
    });
    const payload = await json<{ snapshot: ControlSnapshot }>(response, 200);
    revision = payload.snapshot.revision;
    return payload.snapshot;
  };
  const sendRaw = (command: CommandRequest['command'], commandId = randomUUID()) =>
    request(api, path + '/commands', { cookie: owner, json: { commandId, expectedRevision: revision, command } });

  const roster = await send({ type: 'seats.replace', names: ['法国', '巴西', '墨西哥', '观察席'], rosterRevision: 0 });
  const france = roster.seats[0]!;
  const brazil = roster.seats[1]!;
  const mexico = roster.seats[2]!;
  const observer = roster.seats[3]!;

  await send({ type: 'seats.set', seatId: france.id, status: 'present' });
  await send({ type: 'seats.set', seatId: brazil.id, status: 'present' });
  await send({ type: 'seats.set', seatId: mexico.id, status: 'present' });
  const marked = await send({ type: 'seats.set', seatId: observer.id, status: 'absent' });
  assert.equal(marked.attendance?.presentCount, 3);
  assert.equal(marked.attendance?.seatCount, 4);
  assert.equal(marked.seats.find((seat) => seat.id === observer.id)?.present, false);
  assert.equal(marked.seats.find((seat) => seat.id === observer.id)?.status, 'absent');

  // Join France directly by stable seatId.
  const franceInvite = await json<Invitation>(await request(api, path + '/invites', {
    cookie: owner, json: { role: 'voter', seatId: france.id },
  }), 201);
  const franceRedeem = await request(secondApi, '/invites/redeem', { json: { token: franceInvite.token } });
  const franceCookie = cookie(franceRedeem);
  await json<Access>(franceRedeem, 200);

  // Batch invite remaining present seats, skipping already-joined France.
  const batch = await json<{ invitations: Invitation[]; skippedJoined: number }>(
    await request(api, path + '/invites/batch', { cookie: owner, json: { scope: 'present', skipJoined: true } }),
    201,
  );
  assert.equal(batch.skippedJoined, 1);
  assert.equal(batch.invitations.length, 2);
  assert.equal(new Set(batch.invitations.map((item) => item.token)).size, 2);
  assert.deepEqual(
    batch.invitations.map((item) => item.role === 'voter' ? item.seat : '').sort(),
    ['巴西', '墨西哥'].sort(),
  );
  const brazilInvite = batch.invitations.find((item) => item.role === 'voter' && item.seat === '巴西')!;
  const mexicoInvite = batch.invitations.find((item) => item.role === 'voter' && item.seat === '墨西哥')!;
  const brazilRedeem = await request(secondApi, '/invites/redeem', { json: { token: brazilInvite.token } });
  const brazilCookie = cookie(brazilRedeem);
  await json<Access>(brazilRedeem, 200);

  // Start an electronic vote and publish it before renaming France.
  const voteId = randomUUID();
  await send({ type: 'votes.create', title: '决议 A', method: 'electronic', roundLimit: 1, target: 0, majority: 'simple' }, voteId);
  await send({ type: 'votes.start', voteId });
  await send({ type: 'projection.publish-vote', voteId, round: 1 });
  const franceStream = await connectStream(secondApi, path, franceCookie);
  const initialFrance = (await franceStream.next())!.snapshot as VoterSnapshot;
  assert.equal(initialFrance.seat, '法国');
  assert.equal(initialFrance.seatId, france.id);

  // Duplicate name is rejected; valid rename keeps live terminal, pending invite and vote intact.
  await errorCode(await sendRaw({ type: 'seats.rename', seatId: france.id, name: '巴西' }), 409, 'SEAT_NAME_TAKEN');
  const renamed = await send({ type: 'seats.rename', seatId: france.id, name: '法兰西共和国' });
  assert.equal(renamed.seats[0]!.id, france.id);
  assert.equal(renamed.seats[0]!.name, '法兰西共和国');
  assert.equal(renamed.publishedVote?.records[0]?.name, '法兰西共和国');
  const franceRenamedPush = (await franceStream.next())!.snapshot as VoterSnapshot;
  assert.equal(franceRenamedPush.seat, '法兰西共和国');
  assert.equal(franceRenamedPush.seatId, france.id);
  await franceStream.close();

  // Rename Mexico while its batch invite is still pending.
  await send({ type: 'seats.rename', seatId: mexico.id, name: '墨西哥合众国' });

  // Pending invite for Mexico still works and shows the renamed seat name.
  const pending = await json<{ invites: InvitationDetails[] }>(await request(api, path + '/invites', { cookie: owner }), 200);
  const listedMexico = pending.invites.find((item) => item.id === mexicoInvite.id);
  assert.equal(listedMexico?.role === 'voter' && listedMexico.seat, '墨西哥合众国', 'pending invite displays renamed seat');
  const mexicoRedeem = await request(secondApi, '/invites/redeem', { json: { token: mexicoInvite.token } });
  const mexicoCookie = cookie(mexicoRedeem);
  const mexicoAccess = await json<Access>(mexicoRedeem, 200);
  assert.equal(mexicoAccess.snapshot.role === 'voter' && mexicoAccess.snapshot.seat, '墨西哥合众国');

  // France casts yes and changes to no; Brazil casts yes; Mexico casts abstain.
  const cast = async (seatCookie: string, ballot: 'yes' | 'no' | 'abstain', expectedRevision: number) => {
    const res = await request(secondApi, path + '/commands', {
      cookie: seatCookie, json: { commandId: randomUUID(), expectedRevision, command: { type: 'votes.cast', voteId, round: 1, ballot } },
    });
    return (await json<{ snapshot: VoterSnapshot }>(res, 200)).snapshot;
  };
  const f1 = await cast(franceCookie, 'yes', 0);
  await cast(franceCookie, 'no', f1.activeBallot!.version);
  await cast(brazilCookie, 'yes', 0);
  await cast(mexicoCookie, 'abstain', 0);
  const devices = await json<{ devices: { role: string; seat?: string; seatId?: string }[] }>(
    await request(api, path + '/devices', { cookie: owner }), 200,
  );
  assert.ok(devices.devices.some((d) => d.seatId === france.id && d.seat === '法兰西共和国'));
  assert.ok(devices.devices.some((d) => d.seatId === mexico.id && d.seat === '墨西哥合众国'));

  // Close round 1, then rename France again: historical sealed round keeps old name '法兰西共和国'.
  const latest = await json<ControlSnapshot>(await request(api, path, { cookie: owner }), 200);
  revision = latest.revision;
  await send({ type: 'votes.close', voteId, round: 1 });
  await send({ type: 'seats.rename', seatId: france.id, name: '法国（最终）' });
  const round1 = await json<VoteFrame>(await request(api, `${path}/votes/${voteId}/rounds/1`, { cookie: owner }), 200);
  assert.equal(round1.records[0]!.name, '法兰西共和国');

  // Exported HTML accurately reports three-state attendance.
  const html = await (await request(api, path + '/record/meeting.html', { cookie: owner })).text();
  assert.match(html, /缺席 1/);
  assert.match(html, /<td>观察席<\/td><td>缺席<\/td>/);

  // Legacy seats (without id/status) and name-only grants/invites backfill idempotently.
  const legacyMeetingId = randomUUID();
  const legacyGrantId = randomUUID();
  const legacyToken = randomBytes(32).toString('base64url');
  const legacyInviteToken = randomBytes(32).toString('base64url');
  await pool.query(
    `insert into meetings (id, title, recovery_hash, draft, seats)
     values ($1, '旧席位迁移测试', $2, $3, $4)`,
    [
      legacyMeetingId,
      createHash('sha256').update(randomBytes(32).toString('base64url')).digest('hex'),
      JSON.stringify({ label: 'Timer', durationMs: 60_000, remainingMs: 60_000, deadlineMs: null }),
      JSON.stringify([{ name: '中国', present: true }, { name: '德国', present: false }]),
    ],
  );
  await pool.query(
    `insert into grants (id, meeting_id, role, token_hash, seat_name, seat_id)
     values ($1, $2, 'voter', $3, '中国', null)`,
    [legacyGrantId, legacyMeetingId, createHash('sha256').update(legacyToken).digest('hex')],
  );
  await pool.query(
    `insert into invitations (token_hash, meeting_id, role, expires_at, seat_name, seat_id)
     values ($1, $2, 'voter', clock_timestamp() + interval '1 hour', '德国', null)`,
    [createHash('sha256').update(legacyInviteToken).digest('hex'), legacyMeetingId],
  );
  await migrate(pool);
  const { rows: [backfilled] } = await pool.query<{ seats: ControlSnapshot['seats'] }>(
    'select seats from meetings where id = $1', [legacyMeetingId],
  );
  const firstId = backfilled!.seats[0]!.id;
  assert.ok(/^[0-9a-f-]{36}$/.test(firstId));
  assert.equal(backfilled!.seats[0]!.status, 'present');
  assert.equal(backfilled!.seats[1]!.status, 'unmarked');
  // Second migrate keeps the exact same generated UUIDs.
  await migrate(pool);
  const { rows: [remigrated] } = await pool.query<{ seats: ControlSnapshot['seats'] }>(
    'select seats from meetings where id = $1', [legacyMeetingId],
  );
  assert.equal(remigrated!.seats[0]!.id, firstId);
  const { rows: [grantRow] } = await pool.query<{ seat_id: string }>('select seat_id from grants where id = $1', [legacyGrantId]);
  assert.equal(grantRow!.seat_id, firstId);
  const legacySnap = await json<VoterSnapshot>(await request(api, '/meetings/' + legacyMeetingId, {
    cookie: 'console_grant=' + legacyToken,
  }), 200);
  assert.equal(legacySnap.seat, '中国');
  assert.equal(legacySnap.seatId, firstId);
});

test('meeting files enforce magic-byte checks, role isolation, immutable versions, live paging and archive rules', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const setup = await request(api, '/meetings', { json: { title: '资料投影演练' } });
  const owner = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;
  let revision = meeting.snapshot.revision;

  const join = async (role: InvitationRequest) => {
    const invite = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: role }), 201);
    const redeemed = await request(secondApi, '/invites/redeem', { json: { token: invite.token } });
    const token = cookie(redeemed);
    await json<Access>(redeemed, 200);
    return token;
  };
  const send = async (command: CommandRequest['command'], actor = owner) => {
    const response = await request(api, path + '/commands', {
      cookie: actor, json: { commandId: randomUUID(), expectedRevision: revision, command },
    });
    const payload = await json<{ snapshot: ControlSnapshot }>(response, 200);
    revision = payload.snapshot.revision;
    return payload.snapshot;
  };
  const sendRaw = (command: CommandRequest['command'], actor = owner) =>
    request(api, path + '/commands', { cookie: actor, json: { commandId: randomUUID(), expectedRevision: revision, command } });
  const upload = (name: string, contentType: string, body: Buffer, pageCount?: number, actor = owner, origin = api) => {
    const query = new URLSearchParams({ name, ...(pageCount ? { pageCount: String(pageCount) } : {}) });
    return fetch(`${origin}/api${path}/files?${query}`, {
      method: 'POST', headers: { cookie: actor, 'content-type': contentType }, body: new Uint8Array(body),
    });
  };

  const editor = await join({ role: 'editor' });
  const projector = await join({ role: 'projector' });
  await send({ type: 'seats.replace', names: ['法国'], rosterRevision: 0 });
  const voter = await join({ role: 'voter', seat: '法国' });

  // Reject invalid MIME / SVG / spoofed PDF header.
  await errorCode(await upload('evil.svg', 'image/svg+xml', Buffer.from('<svg></svg>')), 400, 'INVALID_FILE_TYPE');
  await errorCode(await upload('fake.pdf', 'application/pdf', Buffer.from('not really a pdf')), 400, 'INVALID_FILE_TYPE');
  await errorCode(await upload('empty.png', 'image/png', Buffer.alloc(0)), 400, 'INVALID_FILE_TYPE');

  const pdfBytes = testPdf();
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const pdfUpload = await json<{ file: MeetingFile; snapshot: ControlSnapshot }>(await upload('议程.pdf', 'application/pdf', pdfBytes, 2), 201);
  revision = pdfUpload.snapshot.revision;
  assert.equal(pdfUpload.file.kind, 'pdf');
  assert.equal(pdfUpload.file.pageCount, 2);
  const pngUpload = await json<{ file: MeetingFile; snapshot: ControlSnapshot }>(await upload('会场图.png', 'image/png', pngBytes, undefined, editor), 201);
  revision = pngUpload.snapshot.revision;

  // Projector and voter cannot list or read unpublished files.
  const projBefore = await json<Snapshot>(await request(secondApi, path, { cookie: projector }), 200);
  assert.equal('files' in projBefore, false);
  assert.equal(projBefore.publishedFile, undefined);
  await errorCode(await request(secondApi, `${path}/files/${pdfUpload.file.id}/content`, { cookie: projector }), 403, 'FORBIDDEN');
  await errorCode(await request(secondApi, `${path}/files/${pdfUpload.file.id}/content`, { cookie: voter }), 403, 'FORBIDDEN');
  await errorCode(await upload('blocked.png', 'image/png', pngBytes, undefined, projector), 403, 'FORBIDDEN');

  // Editor can read both files with strict security headers.
  const editorRead = await request(secondApi, `${path}/files/${pdfUpload.file.id}/content`, { cookie: editor });
  assert.equal(editorRead.status, 200);
  assert.equal(editorRead.headers.get('content-type'), 'application/pdf');
  assert.equal(editorRead.headers.get('x-content-type-options'), 'nosniff');
  assert.match(editorRead.headers.get('content-security-policy')!, /sandbox/);
  assert.equal(Buffer.from(await editorRead.arrayBuffer()).equals(pdfBytes), true);

  // Publish PDF page 1: projector can read PDF only, NOT unpublished PNG.
  const projStream = await connectStream(secondApi, path, projector);
  await projStream.next();
  await send({ type: 'projection.publish-file', fileId: pdfUpload.file.id, page: 1 });
  const projPublished = (await projStream.next())!.snapshot!;
  assert.equal(projPublished.publishedFile?.fileId, pdfUpload.file.id);
  assert.equal(projPublished.publishedFile?.page, 1);
  assert.equal((await request(secondApi, `${path}/files/${pdfUpload.file.id}/content`, { cookie: projector })).status, 200);
  await errorCode(await request(secondApi, `${path}/files/${pngUpload.file.id}/content`, { cookie: projector }), 403, 'FORBIDDEN');

  // Cannot delete published file; out-of-range page rejected; live paging syncs to projector.
  await errorCode(await sendRaw({ type: 'files.delete', fileId: pdfUpload.file.id }), 409, 'FILE_PUBLISHED');
  await errorCode(await sendRaw({ type: 'projection.file-page', fileId: pdfUpload.file.id, page: 3 }), 409, 'FILE_PAGE_OUT_OF_RANGE');
  await send({ type: 'projection.file-page', fileId: pdfUpload.file.id, page: 2 });
  const projPaged = (await projStream.next())!.snapshot!;
  assert.equal(projPaged.publishedFile?.page, 2);

  // Uploading a new version gets a distinct ID and leaves the live projection untouched.
  const pdfV2 = await json<{ file: MeetingFile; snapshot: ControlSnapshot }>(await upload('议程.pdf', 'application/pdf', pdfBytes, 2, owner, secondApi), 201);
  revision = pdfV2.snapshot.revision;
  assert.notEqual(pdfV2.file.id, pdfUpload.file.id);
  assert.equal(pdfV2.snapshot.publishedFile?.fileId, pdfUpload.file.id);
  assert.equal(pdfV2.snapshot.publishedFile?.page, 2);
  await projStream.close();

  // Archive freezes uploads, deletes and paging while preserving projector reads.
  await send({ type: 'meeting.archive' });
  await errorCode(await upload('archived.png', 'image/png', pngBytes), 409, 'MEETING_ARCHIVED');
  await errorCode(await sendRaw({ type: 'projection.file-page', fileId: pdfUpload.file.id, page: 1 }), 409, 'MEETING_ARCHIVED');
  assert.equal((await request(secondApi, `${path}/files/${pdfUpload.file.id}/content`, { cookie: projector })).status, 200);

  // HTML record lists uploaded files.
  const html = await (await request(api, path + '/record/meeting.html', { cookie: owner })).text();
  assert.match(html, /会议资料/);
  assert.match(html, /议程\.pdf/);
  assert.match(html, /会场图\.png/);

  // Reopen, clear projection, and delete removes metadata + binary row.
  await send({ type: 'meeting.reopen' });
  await send({ type: 'projection.clear' });
  await send({ type: 'files.delete', fileId: pngUpload.file.id });
  const { rows } = await pool.query('select id from meeting_files where meeting_id = $1 and id = $2', [meeting.meetingId, pngUpload.file.id]);
  assert.equal(rows.length, 0);
});

test('rate limits public endpoints, exports JSON backups, cleans up stale rows and deletes meetings permanently', { timeout: 20_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);

  // 1. Verify sliding-window rate limiter on create, recover and redeem.
  const limitedServer = createApp(pool, {
    webOrigin,
    rateLimits: { windowMs: 60_000, create: 2, recover: 1, redeem: 1 },
  }).listen(0, '127.0.0.1');
  t.after(() => {
    limitedServer.close();
    limitedServer.closeAllConnections();
  });
  await once(limitedServer, 'listening');
  const limitedApi = address(limitedServer);
  const first = await json<OwnerAccess>(await request(limitedApi, '/meetings', { json: { title: '限流测试 1' } }), 201);
  await json<OwnerAccess>(await request(limitedApi, '/meetings', { json: { title: '限流测试 2' } }), 201);
  const overCreate = await request(limitedApi, '/meetings', { json: { title: '限流测试 3' } });
  assert.ok(Number(overCreate.headers.get('retry-after')) >= 1);
  await errorCode(overCreate, 429, 'RATE_LIMITED');

  await errorCode(await request(limitedApi, `/meetings/${first.meetingId}/recover`, { json: { recoveryKey: 'A'.repeat(43) } }), 401, 'RECOVERY_INVALID');
  const overRecover = await request(limitedApi, `/meetings/${first.meetingId}/recover`, { json: { recoveryKey: 'A'.repeat(43) } });
  assert.ok(Number(overRecover.headers.get('retry-after')) >= 1);
  await errorCode(overRecover, 429, 'RATE_LIMITED');

  await errorCode(await request(limitedApi, '/invites/redeem', { json: { token: 'B'.repeat(43) } }), 404, 'INVITE_INVALID');
  const overRedeem = await request(limitedApi, '/invites/redeem', { json: { token: 'B'.repeat(43) } });
  assert.ok(Number(overRedeem.headers.get('retry-after')) >= 1);
  await errorCode(overRedeem, 429, 'RATE_LIMITED');

  // 2. Backup JSON omits secrets and requires owner role.
  const setup = await request(api, '/meetings', { json: { title: '备份与删除演练' } });
  const owner = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;
  const editorInvite = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: { role: 'editor' } }), 201);
  const editorRedeem = await request(secondApi, '/invites/redeem', { json: { token: editorInvite.token } });
  const editor = cookie(editorRedeem);
  await json<Access>(editorRedeem, 200);
  const projInvite = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: { role: 'projector' } }), 201);
  const projRedeem = await request(secondApi, '/invites/redeem', { json: { token: projInvite.token } });
  const projector = cookie(projRedeem);
  await json<Access>(projRedeem, 200);

  const uploadRes = await fetch(`${api}/api${path}/files?name=test.pdf&pageCount=2`, {
    method: 'POST', headers: { cookie: owner, 'content-type': 'application/pdf' }, body: new Uint8Array(testPdf()),
  });
  const uploaded = await json<{ file: MeetingFile; snapshot: ControlSnapshot }>(uploadRes, 201);

  await errorCode(await request(api, path + '/record/backup.json', { cookie: editor }), 403, 'FORBIDDEN');
  const backupRes = await request(api, path + '/record/backup.json', { cookie: owner });
  assert.equal(backupRes.status, 200);
  assert.match(backupRes.headers.get('content-disposition')!, /attachment.*-backup\.json/);
  const backupText = await backupRes.text();
  assert.equal(backupText.includes(meeting.recoveryKey), false);
  assert.equal(backupText.includes('recovery_hash'), false);
  const backup = JSON.parse(backupText) as { format: string; version: number; meeting: { title: string; files: MeetingFile[] } };
  assert.equal(backup.format, 'console-lite-cloud-backup');
  assert.equal(backup.version, 1);
  assert.equal(backup.meeting.title, '备份与删除演练');
  assert.equal(backup.meeting.files[0]?.id, uploaded.file.id);

  // 3. Database cleanup dry-run and execution.
  const staleMeetingId = randomUUID();
  await pool.query(
    `insert into meetings (id, title, recovery_hash, draft, archived_at, updated_at)
     values ($1, '超期已封存', $2, $3, clock_timestamp() - interval '40 days', clock_timestamp() - interval '40 days')`,
    [
      staleMeetingId,
      createHash('sha256').update(randomBytes(32).toString('base64url')).digest('hex'),
      JSON.stringify({ label: 'Timer', durationMs: 60_000, remainingMs: 60_000, deadlineMs: null }),
    ],
  );
  await pool.query(
    `insert into invitations (token_hash, meeting_id, role, expires_at, revoked_at)
     values ($1, $2, 'editor', clock_timestamp() - interval '10 days', clock_timestamp() - interval '10 days')`,
    [createHash('sha256').update(randomBytes(32).toString('base64url')).digest('hex'), meeting.meetingId],
  );
  const preview = await cleanupDatabase(pool, { dryRun: true, inviteGraceDays: 7, archivedDays: 30 });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.expiredInvites, 1);
  assert.equal(preview.archivedMeetings, 1);
  const cleaned = await cleanupDatabase(pool, { dryRun: false, inviteGraceDays: 7, archivedDays: 30 });
  assert.equal(cleaned.expiredInvites, 1);
  assert.equal(cleaned.archivedMeetings, 1);

  // 4. Permanent delete requires owner, notifies live streams and cascades related rows.
  await errorCode(await request(api, path, { method: 'DELETE', cookie: editor }), 403, 'FORBIDDEN');
  const projStream = await connectStream(secondApi, path, projector);
  await projStream.next();
  const deleted = await request(api, path, { method: 'DELETE', cookie: owner });
  assert.equal(deleted.status, 204);
  const revokedEvent = await projStream.next();
  assert.equal(revokedEvent?.event, 'revoked');
  await projStream.close();
  await errorCode(await request(api, path, { cookie: owner }), 401, 'ACCESS_REQUIRED');
  await errorCode(await request(secondApi, `${path}/files/${uploaded.file.id}/content`, { cookie: projector }), 401, 'ACCESS_REQUIRED');
  const { rows: leftFiles } = await pool.query('select id from meeting_files where meeting_id = $1', [meeting.meetingId]);
  const { rows: leftGrants } = await pool.query('select id from grants where meeting_id = $1', [meeting.meetingId]);
  assert.equal(leftFiles.length, 0);
  assert.equal(leftGrants.length, 0);
});

test('pure unit regressions for H-2/M-1/M-2/M-9/L-7 without database', async () => {
  // M-9: rate limiter evicts oldest buckets O(1) once maxBuckets (5000) is reached.
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1 });
  const mockResponse = () => ({ setHeader: () => {} }) as unknown as Parameters<typeof limiter>[1];
  const mockRequest = (ip: string) => ({ ip, socket: { remoteAddress: ip } }) as unknown as Parameters<typeof limiter>[0];
  limiter(mockRequest('192.0.2.1'), mockResponse(), () => {});
  assert.throws(() => limiter(mockRequest('192.0.2.1'), mockResponse(), () => {}), /操作过于频繁/);
  for (let i = 0; i < 5_005; i += 1) {
    limiter(mockRequest(`198.51.${Math.floor(i / 250)}.${i % 250}`), mockResponse(), () => {});
  }
  // 192.0.2.1 was evicted when exceeding 5000 buckets, so it can now pass again.
  let passed = false;
  limiter(mockRequest('192.0.2.1'), mockResponse(), () => { passed = true; });
  assert.equal(passed, true);

  // M-2: speakers.configure on a published speaker list does not mutate or reset publishedSpeakerList.
  const listId = randomUUID();
  let state: MeetingState = {
    meetingId: randomUUID(),
    title: '发言投影隔离',
    revision: 0,
    serverNow: 1_000,
    published: null,
    role: 'owner',
    grantId: randomUUID(),
    draft: defaultTimer,
    timers: [defaultTimer],
    seats: [],
    rosterRevision: 0,
    speakerLists: [],
    votes: [],
    files: [],
  };
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: 0,
    command: { type: 'speakers.create', name: '原名单', eachDurationMs: 60_000, totalDurationMs: 180_000 },
  }, 1_000);
  const createdId = state.speakerLists[0]!.id;
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.add', listId: createdId, name: '法国' },
  }, 1_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'projection.publish', mode: 'speakers', listId: createdId },
  }, 1_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.start', listId: createdId },
  }, 2_000);
  const runningDeadline = state.publishedSpeakerList?.speech.current.deadlineMs;
  assert.equal(runningDeadline, 62_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.configure', listId: createdId, name: '草稿改名', eachDurationMs: 30_000, totalDurationMs: 90_000 },
  }, 3_000);
  assert.equal(state.speakerLists[0]!.name, '草稿改名');
  assert.equal(state.publishedSpeakerList?.name, '原名单');
  assert.equal(state.publishedSpeakerList?.speech.current.durationMs, 60_000);
  assert.equal(state.publishedSpeakerList?.speech.current.deadlineMs, 62_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.add', listId: createdId, name: '巴西' },
  }, 4_000);
  assert.equal(state.publishedSpeakerList?.name, '原名单');
  assert.equal(state.publishedSpeakerList?.entries.length, 1);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'projection.publish', mode: 'speakers', listId: createdId },
  }, 5_000);
  assert.equal(state.publishedSpeakerList?.name, '草稿改名');
  assert.equal(state.publishedSpeakerList?.entries.length, 2);
  assert.equal(state.publishedSpeakerList?.speech.current.durationMs, 30_000);
  assert.ok(listId);

  // M-2 (Gate 2): same-parameter speakers.configure after elapsed speech time does not leak via speakers.add.
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.configure', listId: createdId, name: '同参数重置测试', eachDurationMs: 60_000, totalDurationMs: 180_000 },
  }, 6_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'projection.publish', mode: 'speakers', listId: createdId },
  }, 6_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.start', listId: createdId },
  }, 6_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.pause', listId: createdId },
  }, 31_000);
  assert.equal(state.publishedSpeakerList?.speech.current.remainingMs, 35_000);
  assert.equal(state.publishedSpeakerList?.speech.total.remainingMs, 155_000);
  const publishedEntriesBefore = state.publishedSpeakerList?.entries.slice();
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.configure', listId: createdId, name: '同参数重置测试', eachDurationMs: 60_000, totalDurationMs: 180_000 },
  }, 32_000);
  state = applyCommand(state, {
    commandId: randomUUID(),
    expectedRevision: state.revision,
    command: { type: 'speakers.add', listId: createdId, name: '墨西哥' },
  }, 33_000);
  assert.equal(state.speakerLists[0]!.speech.current.remainingMs, 60_000);
  assert.equal(state.speakerLists[0]!.entries.length, 3);
  assert.equal(state.publishedSpeakerList?.speech.current.remainingMs, 35_000);
  assert.equal(state.publishedSpeakerList?.speech.total.remainingMs, 155_000);
  assert.deepEqual(state.publishedSpeakerList?.entries, publishedEntriesBefore);

  // H-2 & M-1: round participant snapshots, roundLimit check and castVote/votes.record after rename.
  assert.equal(createMeetingBody.safeParse({ title: 'bad\r\ntitle' }).success, false);
  assert.equal(createMeetingBody.safeParse({ title: 'a'.repeat(119) + '😀' }).success, true);
  assert.equal(createMeetingBody.safeParse({ title: 'bad\uD800' }).success, false);
  assert.equal(commandBody.safeParse({
    commandId: randomUUID(),
    expectedRevision: 0,
    command: { type: 'votes.create', title: '超过百轮', roundLimit: 101, target: 0 },
  }).success, false);
  assert.throws(() => validateUpload(Buffer.from('%PDF-9.9\n'), 'application/pdf'), /仅支持有效的/);
  assert.equal(validateUpload(testPdf(), 'application/pdf').kind, 'pdf');

  const voteId = randomUUID();
  const seats = [{ id: 's1', name: 'Alice' }, { id: 's2', name: 'Bob' }];
  let votes: Vote[] = applyVoteCommand([], { type: 'votes.create', title: 'V1', roundLimit: 1, target: 0, method: 'electronic', majority: 'simple' }, voteId, seats);
  votes = applyVoteCommand(votes, { type: 'votes.start', voteId }, randomUUID(), seats);
  votes = castVote(votes, { type: 'votes.cast', voteId, round: 1, ballot: 'yes' }, 's1', 'Alice', 0);
  votes = applyVoteCommand(votes, { type: 'votes.close', voteId, round: 1 }, randomUUID(), seats);
  assert.throws(() => applyVoteCommand(votes, { type: 'votes.start', voteId }, randomUUID(), seats), /已达到预定轮数/);
  votes = applyVoteCommand(votes, { type: 'votes.start', voteId, allowExceed: true }, randomUUID(), seats);
  votes = renameVoteParticipant(votes, 's1', 'AliceRenamed');
  assert.equal(getVoteFrame(votes[0]!, 1).records[0]!.name, 'Alice');
  assert.equal(getVoteFrame(votes[0]!, 2).records[0]!.name, 'AliceRenamed');
  votes = castVote(votes, { type: 'votes.cast', voteId, round: 2, ballot: 'no' }, 's1', 'AliceRenamed', 0);
  assert.equal(getVoteFrame(votes[0]!, 2).records[0]!.ballot, 'no');

  // M-3: CLI argument parser rejects unknown options.
  assert.deepEqual(parseCleanupArgs(['--dry-run', '--command-days=14', '--grant-grace-days=3']), {
    dryRun: true,
    commandRetentionDays: 14,
    revokedGrantGraceDays: 3,
  });
  assert.throws(() => parseCleanupArgs(['--archive-days=30']), /Unknown cleanup argument/);
  assert.throws(() => parseCleanupArgs(['--command-days=0']), /positive integer/);

  // H-4: MeetingUpdates connect failure backoff resets after success, and jitter disconnect spares new subscribers.
  let connectAttempts = 0;
  const fakeClient = {
    handlers: new Map<string, () => void>(),
    on() {},
    once(event: string, fn: () => void) { this.handlers.set(event, fn); },
    async query() {},
    release() {},
  };
  const mockPool = {
    async connect() {
      connectAttempts += 1;
      if (connectAttempts === 1) throw new Error('transient pg error');
      return fakeClient;
    },
  } as unknown as Parameters<typeof createApp>[0];
  const updates = new MeetingUpdates(mockPool);
  let oldDisconnected = 0;
  let newDisconnected = 0;
  const subFail = updates.subscribe('m1', {
    token: 't1',
    receive: () => {},
    disconnect: () => { oldDisconnected += 1; },
  });
  await assert.rejects(subFail.ready, /transient pg error/);
  subFail.unsubscribe();
  const tStart = Date.now();
  const subOk = updates.subscribe('m1', {
    token: 't1',
    receive: () => {},
    disconnect: () => { oldDisconnected += 1; },
  });
  await subOk.ready;
  assert.ok(Date.now() - tStart >= 180, 'expected ~200ms backoff before retry after connect failure');
  fakeClient.handlers.get('end')?.();
  const subNew = updates.subscribe('m1', {
    token: 't2',
    receive: () => {},
    disconnect: () => { newDisconnected += 1; },
  });
  await subNew.ready;
  await delay(300);
  assert.equal(oldDisconnected, 1);
  assert.equal(newDisconnected, 0);
  subOk.unsubscribe();
  subNew.unsubscribe();

  // H-4 (Gate 2): unsubscribe() while LISTEN query is pending releases PoolClient exactly once without triggering backoff.
  let resolveListen!: () => void;
  let releaseCount = 0;
  const raceClient = {
    on() {},
    once() {},
    query(sql: string) {
      if (sql === 'listen console_lite_updates') {
        return new Promise<void>((resolve) => {
          resolveListen = resolve;
        });
      }
      return Promise.resolve();
    },
    release() {
      releaseCount += 1;
      if (releaseCount > 1) {
        throw new Error('Release called on client which has already been released to the pool.');
      }
    },
  };
  let raceConnects = 0;
  const racePool = {
    async connect() {
      raceConnects += 1;
      if (raceConnects === 1) return raceClient;
      return { on() {}, once() {}, async query() {}, release() {} };
    },
  } as unknown as Parameters<typeof createApp>[0];
  const raceUpdates = new MeetingUpdates(racePool);
  const raceSub = raceUpdates.subscribe('m-race', {
    token: 't-race',
    receive: () => {},
    disconnect: () => {},
  });
  await delay(10);
  raceSub.unsubscribe();
  assert.equal(releaseCount, 1);
  resolveListen();
  await raceSub.ready;
  assert.equal(releaseCount, 1);
  const immediateStart = Date.now();
  const afterRaceSub = raceUpdates.subscribe('m-race', {
    token: 't-race-2',
    receive: () => {},
    disconnect: () => {},
  });
  await afterRaceSub.ready;
  assert.ok(Date.now() - immediateStart < 100, 'unsubscribe during pending LISTEN must not trigger backoff');
  afterRaceSub.unsubscribe();
});

test('security headers, Host validation, upload preflight and ETag 304 regressions', { timeout: 25_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const setup = await request(api, '/meetings', { json: { title: '安全与缓存回归' } });
  const owner = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;
  let revision = meeting.snapshot.revision;
  const send = async (command: CommandRequest['command']) => {
    const res = await request(api, path + '/commands', {
      cookie: owner, json: { commandId: randomUUID(), expectedRevision: revision, command },
    });
    const payload = await json<{ snapshot: ControlSnapshot }>(res, 200);
    revision = payload.snapshot.revision;
    return payload.snapshot;
  };
  const join = async (input: InvitationRequest) => {
    const inv = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: input }), 201);
    const redeemed = await request(secondApi, '/invites/redeem', { json: { token: inv.token } });
    const accessCookie = cookie(redeemed);
    await json<Access>(redeemed, 200);
    return accessCookie;
  };

  // L-7: control characters / CRLF in labels rejected with 400.
  await errorCode(await request(api, '/meetings', { json: { title: '第一行\r\n第二行' } }), 400, 'INVALID_REQUEST');

  // H-5: security headers on API & static HTML, WEB_ORIGIN trailing slash, IPv6 Host and malformed Host.
  const health = await request(api, '/health');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
  assert.match(health.headers.get('content-security-policy')!, /default-src 'none'/);

  const staticDir = mkdtempSync(joinPath(tmpdir(), 'console-lite-static-'));
  writeFileSync(joinPath(staticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  t.after(() => rmSync(staticDir, { recursive: true, force: true }));
  const slashOriginServer = createApp(pool, {
    webOrigin: 'https://console.example/',
    staticDir,
    rateLimits: { create: 0, recover: 0, redeem: 0 },
  }).listen(0, '127.0.0.1');
  const hostCheckedServer = createApp(pool, {
    rateLimits: { create: 0, recover: 0, redeem: 0 },
  }).listen(0, '127.0.0.1');
  t.after(() => {
    slashOriginServer.close();
    slashOriginServer.closeAllConnections();
    hostCheckedServer.close();
    hostCheckedServer.closeAllConnections();
  });
  await Promise.all([once(slashOriginServer, 'listening'), once(hostCheckedServer, 'listening')]);
  const slashOriginApi = address(slashOriginServer);
  const hostCheckedPort = (hostCheckedServer.address() as AddressInfo).port;

  const staticRes = await fetch(slashOriginApi + '/index.html');
  assert.equal(staticRes.status, 200);
  assert.equal(staticRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(staticRes.headers.get('x-frame-options'), 'DENY');
  assert.match(staticRes.headers.get('content-security-policy')!, /frame-ancestors 'none'/);

  const trailingSlashCreate = await request(slashOriginApi, '/meetings', {
    json: { title: '尾斜杠兼容' }, origin: 'https://console.example',
  });
  assert.equal(trailingSlashCreate.status, 201);

  const rawPost = (hostHeader: string, originHeader: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const body = JSON.stringify({ title: 'Host 校验' });
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: hostCheckedPort,
      path: '/api/meetings',
      method: 'POST',
      headers: {
        Host: hostHeader,
        Origin: originHeader,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
  const ipv6Res = await rawPost(`[::1]:${hostCheckedPort}`, `http://[::1]:${hostCheckedPort}`);
  assert.equal(ipv6Res.status, 201);
  const badHostRes = await rawPost('user@evil.com', 'http://evil.com');
  assert.equal(badHostRes.status, 403);
  assert.equal(JSON.parse(badHostRes.body).error.code, 'FORBIDDEN');

  // H-1: upload preflight rejects unauthorized/role/archived before buffering >20 MiB, and valid user gets 413 FILE_TOO_LARGE.
  await send({ type: 'seats.replace', names: ['法国'], rosterRevision: 0 });
  const editor = await join({ role: 'editor' });
  const projector = await join({ role: 'projector' });
  const voter = await join({ role: 'voter', seat: '法国' });
  const oversize = new Uint8Array(20 * 1024 * 1024 + 10);
  const uploadBig = (actor?: string) => fetch(`${api}/api${path}/files?name=big.pdf`, {
    method: 'POST',
    headers: { ...(actor ? { cookie: actor } : {}), 'content-type': 'application/pdf' },
    body: oversize,
  });
  await errorCode(await uploadBig(), 401, 'ACCESS_REQUIRED');
  await errorCode(await uploadBig(voter), 403, 'FORBIDDEN');
  await errorCode(await uploadBig(projector), 403, 'FORBIDDEN');
  await send({ type: 'meeting.archive' });
  await errorCode(await uploadBig(owner), 409, 'MEETING_ARCHIVED');
  await send({ type: 'meeting.reopen' });
  await errorCode(await uploadBig(owner), 413, 'FILE_TOO_LARGE');
  await errorCode(await uploadBig(editor), 413, 'FILE_TOO_LARGE');

  // M-4: strict PDF magic and ETag / If-None-Match 304 without skipping auth checks.
  await errorCode(await fetch(`${api}/api${path}/files?name=bad.pdf`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'application/pdf' },
    body: Buffer.from('%PDF-9.9\n'),
  }), 400, 'INVALID_FILE_TYPE');
  const uploaded = await json<{ file: MeetingFile; snapshot: ControlSnapshot }>(await fetch(`${api}/api${path}/files?name=valid.pdf&pageCount=2`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'application/pdf' },
    body: new Uint8Array(testPdf()),
  }), 201);
  revision = uploaded.snapshot.revision;
  const contentUrl = `${path}/files/${uploaded.file.id}/content`;
  const firstRead = await request(secondApi, contentUrl, { cookie: owner });
  assert.equal(firstRead.status, 200);
  const etag = firstRead.headers.get('etag');
  assert.equal(etag, `"${uploaded.file.id}"`);
  assert.equal(firstRead.headers.get('cache-control'), 'private, no-cache');
  assert.match(firstRead.headers.get('content-security-policy')!, /sandbox/);
  await firstRead.arrayBuffer();

  const readWithIfNoneMatch = (tokenCookie: string, inm: string) => fetch(`${secondApi}/api${contentUrl}`, {
    headers: { cookie: tokenCookie, 'if-none-match': inm },
  });
  const hitStrong = await readWithIfNoneMatch(owner, etag!);
  assert.equal(hitStrong.status, 304);
  assert.equal((await hitStrong.arrayBuffer()).byteLength, 0);
  const hitWeak = await readWithIfNoneMatch(editor, `"other", W/${etag!}`);
  assert.equal(hitWeak.status, 304);
  // Projector cannot read unpublished file even with matching ETag.
  await errorCode(await readWithIfNoneMatch(projector, etag!), 403, 'FORBIDDEN');
  // Revoked device cannot read even with matching ETag.
  await errorCode(await readWithIfNoneMatch('console_grant=' + 'x'.repeat(43), etag!), 401, 'ACCESS_REQUIRED');
});

test('vote round snapshots, roundLimit, expectedBallotVersion, SSE limits, batch invites and cleanup regressions', { timeout: 25_000 }, async (t) => {
  const { api, secondApi, pool } = await testApis(t);
  const setup = await request(api, '/meetings', { json: { title: '表决与扩展回归' } });
  const owner = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;
  let revision = meeting.snapshot.revision;
  const run = (command: CommandRequest['command'], actor = owner, commandId = randomUUID(), expectedRevision = revision) =>
    request(api, path + '/commands', { cookie: actor, json: { commandId, expectedRevision, command } });
  const send = async (command: CommandRequest['command'], commandId = randomUUID()) => {
    const res = await run(command, owner, commandId);
    const payload = await json<{ snapshot: ControlSnapshot }>(res, 200);
    revision = payload.snapshot.revision;
    return payload.snapshot;
  };
  const join = async (input: InvitationRequest) => {
    const inv = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: input }), 201);
    const redeemed = await request(secondApi, '/invites/redeem', { json: { token: inv.token } });
    const accessCookie = cookie(redeemed);
    const payload = await json<Access>(redeemed, 200);
    return { cookie: accessCookie, snapshot: payload.snapshot };
  };

  // M-1: roundLimit max 100 and hard check on votes.start unless allowExceed=true.
  await errorCode(await run({ type: 'votes.create', title: '超限轮数', roundLimit: 101, target: 0 }), 400, 'INVALID_REQUEST');
  await send({ type: 'seats.replace', names: ['甲席', '乙席', '丙席'], rosterRevision: 0 });
  const roster = (await json<ControlSnapshot>(await request(api, path, { cookie: owner }), 200)).seats;
  for (const seat of roster) await send({ type: 'seats.set', seatId: seat.id, status: 'present' });

  const rcVoteId = randomUUID();
  await send({ type: 'votes.create', title: '唱票表决', method: 'roll-call', roundLimit: 1, target: 0, majority: 'simple' }, rcVoteId);
  await send({ type: 'votes.start', voteId: rcVoteId });
  await send({ type: 'votes.record', voteId: rcVoteId, round: 1, seat: '甲席', ballot: 'yes' });
  await send({ type: 'votes.close', voteId: rcVoteId, round: 1 });
  await errorCode(await run({ type: 'votes.start', voteId: rcVoteId }), 409, 'VOTE_ROUND_LIMIT_REACHED');
  await send({ type: 'votes.start', voteId: rcVoteId, allowExceed: true });

  // H-2: renaming seat in round 2 preserves round 1 sealed records (API / HTML / CSV) and uses new name in round 2.
  await send({ type: 'seats.rename', seatId: roster[0]!.id, name: '甲席改名' });
  const round1Frame = await json<VoteFrame>(await request(api, `${path}/votes/${rcVoteId}/rounds/1`, { cookie: owner }), 200);
  const round2Frame = await json<VoteFrame>(await request(api, `${path}/votes/${rcVoteId}/rounds/2`, { cookie: owner }), 200);
  assert.equal(round1Frame.records[0]!.name, '甲席');
  assert.equal(round2Frame.records[0]!.name, '甲席改名');
  await errorCode(await run({ type: 'votes.record', voteId: rcVoteId, round: 2, seat: '甲席', ballot: 'no' }), 404, 'VOTE_SEAT_NOT_FOUND');
  await send({ type: 'votes.record', voteId: rcVoteId, round: 2, seat: '甲席改名', ballot: 'no' });
  await send({ type: 'votes.close', voteId: rcVoteId, round: 2 });
  const htmlExport = await (await request(api, path + '/record/meeting.html', { cookie: owner })).text();
  const csvExport = await (await request(api, path + '/record/ballots.csv', { cookie: owner })).text();
  assert.match(htmlExport, /<td>甲席<\/td><td>赞成<\/td>/);
  assert.match(csvExport, /"1",.*"甲席","赞成"/);
  assert.match(csvExport, /"2",.*"甲席改名","反对"/);

  // H-2 + M-10 + L-10 + H-4 readSnapshots: electronic vote with rename across rounds & expectedBallotVersion.
  const seatA = await join({ role: 'voter', seatId: roster[0]!.id });
  const seatB = await join({ role: 'voter', seatId: roster[1]!.id });
  const seatC = await join({ role: 'voter', seatId: roster[2]!.id });
  const seatCToRevoke = await join({ role: 'voter', seatId: roster[2]!.id });
  // Revoke seatC's prior grant (actually join replaced seatC, so check seatC's first grant in DB for L-10).
  const firstGrantId = (seatC.snapshot as VoterSnapshot).grantId;
  const elVoteId = randomUUID();
  await send({ type: 'votes.create', title: '电子表决', method: 'electronic', roundLimit: 2, target: 0, majority: 'simple' }, elVoteId);
  await send({ type: 'votes.start', voteId: elVoteId });
  await send({ type: 'projection.publish-vote', voteId: elVoteId, round: 1 });

  const castId = randomUUID();
  const castWithVersion = (voterCookie: string, ballot: 'yes' | 'no' | 'abstain', ballotVersion: number, commandId = randomUUID()) =>
    request(secondApi, path + '/commands', {
      cookie: voterCookie,
      json: {
        commandId,
        expectedRevision: revision,
        expectedBallotVersion: ballotVersion,
        command: { type: 'votes.cast', voteId: elVoteId, round: 1, ballot },
      },
    });
  const castOk = await json<{ snapshot: VoterSnapshot }>(await castWithVersion(seatA.cookie, 'yes', 0, castId), 200);
  assert.equal(castOk.snapshot.activeBallot?.version, 1);
  // Idempotent retry with exact same expectedBallotVersion succeeds.
  const castRetry = await json<{ snapshot: VoterSnapshot }>(await castWithVersion(seatA.cookie, 'yes', 0, castId), 200);
  assert.equal(castRetry.snapshot.activeBallot?.version, 1);
  // Reused commandId with tampered expectedBallotVersion is rejected.
  await errorCode(await castWithVersion(seatA.cookie, 'yes', 1, castId), 409, 'COMMAND_ID_REUSED');
  // Stale expectedBallotVersion rejected.
  await errorCode(await castWithVersion(seatA.cookie, 'no', 0), 409, 'STALE_BALLOT');

  // H-4: readSnapshots returns accurate voter/owner snapshots.
  const tokenOf = (cookieHeader: string) => cookieHeader.split('=')[1]!;
  const multiSnaps = await readSnapshots(pool, meeting.meetingId, [
    tokenOf(owner), tokenOf(seatA.cookie), tokenOf(seatB.cookie), tokenOf(seatCToRevoke.cookie),
  ]);
  assert.equal((multiSnaps.get(tokenOf(seatA.cookie)) as VoterSnapshot).activeBallot?.ballot, 'yes');
  assert.equal((multiSnaps.get(tokenOf(seatB.cookie)) as VoterSnapshot).activeBallot?.ballot, null);

  await send({ type: 'votes.close', voteId: elVoteId, round: 1 });
  await send({ type: 'votes.start', voteId: elVoteId });
  await send({ type: 'projection.publish-vote', voteId: elVoteId, round: 2 });
  await send({ type: 'seats.rename', seatId: roster[0]!.id, name: '甲席二轮名' });
  await send({ type: 'seats.rename', seatId: roster[2]!.id, name: '丙席改名' });

  const elRound1 = await json<VoteFrame>(await request(api, `${path}/votes/${elVoteId}/rounds/1`, { cookie: owner }), 200);
  const elRound2 = await json<VoteFrame>(await request(api, `${path}/votes/${elVoteId}/rounds/2`, { cookie: owner }), 200);
  assert.equal(elRound1.records[0]!.name, '甲席改名');
  assert.equal(elRound2.records[0]!.name, '甲席二轮名');
  // Seat A can still cast in round 2 after rename.
  const round2Cast = await json<{ snapshot: VoterSnapshot }>(await request(secondApi, path + '/commands', {
    cookie: seatA.cookie,
    json: {
      commandId: randomUUID(),
      expectedRevision: revision,
      expectedBallotVersion: 0,
      command: { type: 'votes.cast', voteId: elVoteId, round: 2, ballot: 'abstain' },
    },
  }), 200);
  assert.equal(round2Cast.snapshot.seat, '甲席二轮名');
  assert.equal(round2Cast.snapshot.activeBallot?.ballot, 'abstain');
  await send({ type: 'votes.close', voteId: elVoteId, round: 2 });

  // L-10: revoked grant keeps its seat_name at revocation time.
  const { rows: [revokedGrant] } = await pool.query<{ seat_name: string }>('select seat_name from grants where id = $1', [firstGrantId]);
  assert.equal(revokedGrant!.seat_name, '丙席');

  // H-4: SSE 3D concurrency limits (perIp / perMeeting / total) and leak-free release.
  const sseServer = createApp(pool, {
    webOrigin,
    trustProxy: true,
    rateLimits: { create: 0, recover: 0, redeem: 0 },
    sseLimits: { perIp: 2, perMeeting: 3, total: 4 },
  }).listen(0, '127.0.0.1');
  t.after(() => {
    sseServer.close();
    sseServer.closeAllConnections();
  });
  await once(sseServer, 'listening');
  const sseApi = address(sseServer);
  const connectWithIp = async (targetPath: string, actorCookie: string, ip: string) => {
    const res = await fetch(`${sseApi}/api${targetPath}/events`, {
      headers: { cookie: actorCookie, 'x-forwarded-for': ip },
      signal: AbortSignal.timeout(8_000),
    });
    return res;
  };
  const s1 = await connectWithIp(path, owner, '10.0.0.1');
  assert.equal(s1.status, 200);
  const s2 = await connectWithIp(path, owner, '10.0.0.1');
  assert.equal(s2.status, 200);
  const ipOver = await connectWithIp(path, owner, '10.0.0.1');
  await errorCode(ipOver, 429, 'RATE_LIMITED');
  // Failed auth request does not leak quota.
  await errorCode(await connectWithIp(path, 'console_grant=' + 'z'.repeat(43), '10.0.0.2'), 401, 'ACCESS_REQUIRED');
  const s3 = await connectWithIp(path, owner, '10.0.0.2');
  assert.equal(s3.status, 200);
  const meetingOver = await connectWithIp(path, owner, '10.0.0.3');
  await errorCode(meetingOver, 429, 'RATE_LIMITED');
  // Second meeting still allowed up to total=4.
  const otherCreated = await request(sseApi, '/meetings', { json: { title: '第二会场' } });
  const otherCookie = cookie(otherCreated);
  const otherData = await json<OwnerAccess>(otherCreated, 201);
  const s4 = await connectWithIp('/meetings/' + otherData.meetingId, otherCookie, '10.0.0.3');
  assert.equal(s4.status, 200);
  const totalOver = await connectWithIp('/meetings/' + otherData.meetingId, otherCookie, '10.0.0.4');
  await errorCode(totalOver, 429, 'RATE_LIMITED');
  await Promise.all([s1.body?.cancel(), s2.body?.cancel(), s3.body?.cancel(), s4.body?.cancel()]);
  await delay(50);
  const sRecovered = await connectWithIp(path, owner, '10.0.0.1');
  assert.equal(sRecovered.status, 200);
  await sRecovered.body?.cancel();

  // M-11: batch invite 200 seats in single batch and revoke prior unused invites.
  const batchMeetingRes = await request(api, '/meetings', { json: { title: '200席批量邀请' } });
  const batchOwner = cookie(batchMeetingRes);
  const batchMeeting = await json<OwnerAccess>(batchMeetingRes, 201);
  const batchPath = '/meetings/' + batchMeeting.meetingId;
  const twoHundredNames = Array.from({ length: 200 }, (_, i) => `代表席_${String(i + 1).padStart(3, '0')}`);
  await json(await request(api, batchPath + '/commands', {
    cookie: batchOwner,
    json: { commandId: randomUUID(), expectedRevision: 0, command: { type: 'seats.replace', names: twoHundredNames, rosterRevision: 0 } },
  }), 200);
  const batch1 = await json<{ invitations: Invitation[]; skippedJoined: number }>(
    await request(api, batchPath + '/invites/batch', { cookie: batchOwner, json: { scope: 'all', skipJoined: true } }),
    201,
  );
  assert.equal(batch1.invitations.length, 200);
  const batch2 = await json<{ invitations: Invitation[]; skippedJoined: number }>(
    await request(api, batchPath + '/invites/batch', { cookie: batchOwner, json: { scope: 'all', skipJoined: true } }),
    201,
  );
  assert.equal(batch2.invitations.length, 200);
  await errorCode(await request(api, '/invites/redeem', { json: { token: batch1.invitations[0]!.token } }), 404, 'INVITE_INVALID');
  const redeemedBatch = await request(api, '/invites/redeem', { json: { token: batch2.invitations[0]!.token } });
  assert.equal(redeemedBatch.status, 200);

  // M-3: invite/revoke/recover refresh meetings.updated_at; cleanup deletes commands before grants and protects unexpired commands.
  const { rows: [beforeUpdate] } = await pool.query<{ updated_at: Date }>(
    "update meetings set updated_at = clock_timestamp() - interval '10 seconds' where id = $1 returning updated_at",
    [batchMeeting.meetingId],
  );
  const invRes = await json<Invitation>(await request(api, batchPath + '/invites', { cookie: batchOwner, json: { role: 'projector' } }), 201);
  const { rows: [afterInvite] } = await pool.query<{ updated_at: Date }>('select updated_at from meetings where id = $1', [batchMeeting.meetingId]);
  assert.ok(afterInvite!.updated_at.getTime() > beforeUpdate!.updated_at.getTime());
  const { rows: [beforeRevoke] } = await pool.query<{ updated_at: Date }>(
    "update meetings set updated_at = clock_timestamp() - interval '10 seconds' where id = $1 returning updated_at",
    [batchMeeting.meetingId],
  );
  assert.equal((await request(api, `${batchPath}/invites/${invRes.id}`, { cookie: batchOwner, method: 'DELETE' })).status, 204);
  const { rows: [afterRevoke] } = await pool.query<{ updated_at: Date }>('select updated_at from meetings where id = $1', [batchMeeting.meetingId]);
  assert.ok(afterRevoke!.updated_at.getTime() > beforeRevoke!.updated_at.getTime());

  const oldGrantId = randomUUID();
  const protectedGrantId = randomUUID();
  await pool.query(
    `insert into grants (id, meeting_id, role, token_hash, revoked_at) values
     ($1, $3, 'editor', $4, clock_timestamp() - interval '10 days'),
     ($2, $3, 'editor', $5, clock_timestamp() - interval '10 days')`,
    [
      oldGrantId,
      protectedGrantId,
      batchMeeting.meetingId,
      createHash('sha256').update(randomBytes(32).toString('base64url')).digest('hex'),
      createHash('sha256').update(randomBytes(32).toString('base64url')).digest('hex'),
    ],
  );
  await pool.query(
    `insert into commands (meeting_id, id, grant_id, expected_revision, request, result, created_at) values
     ($1, $2, $4, 0, '{}'::jsonb, '{}'::jsonb, clock_timestamp() - interval '10 days'),
     ($1, $3, $5, 0, '{}'::jsonb, '{}'::jsonb, clock_timestamp() - interval '2 days')`,
    [batchMeeting.meetingId, randomUUID(), randomUUID(), oldGrantId, protectedGrantId],
  );
  const cleanPreview = await cleanupDatabase(pool, { dryRun: true, commandRetentionDays: 7, revokedGrantGraceDays: 7 });
  assert.ok(cleanPreview.expiredCommands >= 1);
  assert.ok(cleanPreview.revokedGrants >= 1);
  const cleanDone = await cleanupDatabase(pool, { dryRun: false, commandRetentionDays: 7, revokedGrantGraceDays: 7 });
  assert.equal(cleanDone.expiredCommands, cleanPreview.expiredCommands);
  assert.equal(cleanDone.revokedGrants, cleanPreview.revokedGrants);
  const { rows: [keptGrant] } = await pool.query('select id from grants where id = $1', [protectedGrantId]);
  assert.ok(keptGrant, 'grant with unexpired command must not be cascade-deleted');
});

test('multi-timers, speaker reorder/edit, markdown projection, file replace/download, and legacy tar import', { timeout: 25_000 }, async (t) => {
  const { api, secondApi } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: '遗留基线补齐验证会场' } });
  const owner = cookie(created);
  const meeting = await json<OwnerAccess>(created, 201);
  const path = '/meetings/' + meeting.meetingId;
  let rev = meeting.snapshot.revision;
  assert.equal(meeting.snapshot.timers.length, 1);

  const projInvite = await json<Invitation>(await request(api, path + '/invites', { cookie: owner, json: { role: 'projector' } }), 201);
  const projJoined = await request(api, '/invites/redeem', { json: { token: projInvite.token } });
  const projector = cookie(projJoined);

  // 1. 多独立计时器：创建、编辑、启动、投影、运行中禁改、投影中禁删、删除其他
  const secondTimerId = randomUUID();
  let snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: secondTimerId, expectedRevision: rev, command: { type: 'timers.create', label: '自由磋商', durationMs: 120_000 } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.equal(snap.timers.length, 2);

  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'projection.publish', mode: 'timer', timerId: secondTimerId } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.equal(snap.published?.label, '自由磋商');

  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'timers.start', timerId: secondTimerId } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.ok(snap.published?.deadlineMs);

  await errorCode(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'timers.update', timerId: secondTimerId, label: '改名', durationMs: 60_000 } },
  }), 409, 'TIMER_RUNNING');

  await errorCode(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'timers.delete', timerId: secondTimerId } },
  }), 409, 'TIMER_PUBLISHED');

  // 2. 发言名单拖拽重排与行内改名（精确保持当前发言人并同步投影）
  const listId = randomUUID();
  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: listId, expectedRevision: rev, command: { type: 'speakers.create', name: '主发言名单', eachDurationMs: 60_000, totalDurationMs: 0 } },
  }), 200)).snapshot);
  rev = snap.revision;
  for (const name of ['中国', '法国', '德国']) {
    snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
      cookie: owner,
      json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'speakers.add', listId, name } },
    }), 200)).snapshot);
    rev = snap.revision;
  }
  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'speakers.advance', listId } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.equal(snap.speakerLists[0]!.currentIndex, 1); // 当前为 法国

  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'projection.publish', mode: 'speakers', listId } },
  }), 200)).snapshot);
  rev = snap.revision;

  // 把 index 2 ('德国') 拖拽到 index 0 -> ['德国', '中国', '法国']，当前发言人仍为 法国 (index 2)
  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'speakers.reorder', listId, fromIndex: 2, toIndex: 0 } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.deepEqual(snap.speakerLists[0]!.entries, ['德国', '中国', '法国']);
  assert.equal(snap.speakerLists[0]!.currentIndex, 2);
  assert.deepEqual(snap.publishedSpeakerList?.entries, ['德国', '中国', '法国']);
  assert.equal(snap.publishedSpeakerList?.currentIndex, 2);

  // 行内修改 index 2 为 '法兰西共和国'
  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'speakers.edit', listId, index: 2, name: '法兰西共和国' } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.equal(snap.publishedSpeakerList?.entries[2], '法兰西共和国');

  // 3. Markdown 上传、投影、滚屏同步、原地覆盖替换、ETag 刷新与原文件下载
  const mdV1 = Buffer.from('# 决议草案 v1\n\n原始正文内容', 'utf8');
  const uploadMdRes = await fetch(`${api}/api${path}/files?name=${encodeURIComponent('决议草案.md')}`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'text/markdown' },
    body: mdV1,
  });
  const uploadedMd = await json<{ file: { id: string; kind: string; version?: number }; snapshot: Snapshot }>(uploadMdRes, 201);
  assert.equal(uploadedMd.file.kind, 'markdown');
  assert.equal(uploadedMd.file.version, 1);
  rev = controls(uploadedMd.snapshot).revision;

  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'projection.publish-file', fileId: uploadedMd.file.id, scrollRatio: 0.4 } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.equal(snap.publishedFile?.kind, 'markdown');
  assert.equal(snap.publishedFile?.scrollRatio, 0.4);
  assert.equal(snap.publishedFile?.version, 1);

  snap = controls((await json<{ snapshot: Snapshot }>(await request(api, path + '/commands', {
    cookie: owner,
    json: { commandId: randomUUID(), expectedRevision: rev, command: { type: 'projection.file-scroll', fileId: uploadedMd.file.id, scrollRatio: 0.75 } },
  }), 200)).snapshot);
  rev = snap.revision;
  assert.equal(snap.publishedFile?.scrollRatio, 0.75);

  const firstContent = await request(secondApi, `${path}/files/${uploadedMd.file.id}/content`, { cookie: projector });
  assert.equal(firstContent.status, 200);
  const etagV1 = firstContent.headers.get('etag');
  assert.equal(await firstContent.text(), '# 决议草案 v1\n\n原始正文内容');

  // 投影端不允许带 download=1 下载原文件，管理员允许
  await errorCode(await request(secondApi, `${path}/files/${uploadedMd.file.id}/content?download=1`, { cookie: projector }), 403, 'FORBIDDEN');
  const dlOwner = await request(secondApi, `${path}/files/${uploadedMd.file.id}/content?download=1`, { cookie: owner });
  assert.equal(dlOwner.status, 200);
  assert.match(dlOwner.headers.get('content-disposition') ?? '', /attachment;/);

  // 原地覆盖替换：类型不匹配应被拒，同类型 Markdown 应递增版本并刷新投影
  const wrongKindRes = await fetch(`${api}/api${path}/files/${uploadedMd.file.id}`, {
    method: 'PUT',
    headers: { cookie: owner, 'content-type': 'image/png' },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
  });
  await errorCode(wrongKindRes, 400, 'FILE_KIND_MISMATCH');

  const mdV2 = Buffer.from('# 决议草案 v2\n\n修正后的正文', 'utf8');
  const replaceRes = await fetch(`${api}/api${path}/files/${uploadedMd.file.id}`, {
    method: 'PUT',
    headers: { cookie: owner, 'content-type': 'text/markdown' },
    body: mdV2,
  });
  const replaced = await json<{ file: { id: string; version?: number }; snapshot: Snapshot }>(replaceRes, 200);
  assert.equal(replaced.file.version, 2);
  assert.equal(controls(replaced.snapshot).publishedFile?.version, 2);

  // 使用旧 ETag 请求应返回 200 新内容（而非 304）
  const refreshed = await fetch(`${secondApi}/api${path}/files/${uploadedMd.file.id}/content`, {
    headers: { cookie: projector, 'if-none-match': etagV1! },
  });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.headers.get('etag'), etagV1);
  assert.equal(await refreshed.text(), '# 决议草案 v2\n\n修正后的正文');

  // 4. 旧版 TAR 归档检视与导入创建新云端委员会
  const enc = new TextEncoder();
  const varint32 = (n: number) => {
    const out: number[] = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v > 0) b |= 0x80; out.push(b); } while (v > 0);
    return out;
  };
  const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const u64 = (v: number) => [...u32(v), ...u32(0)];
  const makeWal = (pairs: Array<[string, unknown]>) => {
    const body = [...u64(1), ...u32(pairs.length)];
    for (const [k, val] of pairs) {
      const kb = enc.encode(k);
      const vb = enc.encode(JSON.stringify(val));
      body.push(1, ...varint32(kb.length), ...kb, ...varint32(vb.length), ...vb);
    }
    return new Uint8Array([0, 0, 0, 0, body.length & 0xff, (body.length >>> 8) & 0xff, 1, ...body]);
  };
  const makeTar = (entries: Array<{ name: string; data: Uint8Array }>) => {
    const parts: Uint8Array[] = [];
    for (const { name, data } of entries) {
      const h = new Uint8Array(512);
      h.set(enc.encode(name).subarray(0, 100), 0);
      h.set(enc.encode('0000644\0'), 100);
      h.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
      h.set(enc.encode('        '), 148);
      h[156] = 48;
      h.set(enc.encode('ustar\0'), 257);
      let s = 0;
      for (let i = 0; i < 512; ++i) s += h[i]!;
      h.set(enc.encode(`${s.toString(8).padStart(6, '0')}\0 `), 148);
      parts.push(h);
      if (data.length) {
        parts.push(data);
        const pad = (512 - (data.length % 512)) % 512;
        if (pad) parts.push(new Uint8Array(pad));
      }
    }
    parts.push(new Uint8Array(1024));
    return Buffer.concat(parts);
  };

  const legacyTar = makeTar([
    { name: 'storage/main.db/000001.log', data: makeWal([['list', [{ id: 'c1', name: '旧版联大一委' }]]]) },
    {
      name: 'storage/c1.db/000001.log',
      data: makeWal([
        ['seats', [{ name: '中国', present: true }, { name: '日本', present: false }]],
        ['timers', [{ id: 'tm1', name: '茶歇倒计时', type: 'standalone' }, { id: 'tlc', name: 'sp1', type: 'list-current' }]],
        ['timer:tm1', 300],
        ['timer:tm1:left', 180],
        ['timer:tlc', 90],
        ['timer:tlc:left', 90],
        ['lists', [{ id: 'sp1', name: '主发言名单' }]],
        ['list:sp1:seats', [{ name: '中国', uid: '1' }]],
        ['list:sp1:ptr', 0],
        ['votes', [{ id: 'vt1', name: '旧草案表决', rounds: 2, target: -1 }]],
        ['vote:vt1:status', { iteration: 1, running: false }],
        ['vote:vt1:matrix', [{ name: '中国', vote: 1 }]],
        ['files', [{ id: 'fl1', name: '会议背景.md', type: 'text/markdown' }]],
      ]),
    },
    { name: 'storage/c1.files/fl1', data: enc.encode('# 背景文件\n来自旧版 Console Lite') },
  ]);

  const inspectRes = await fetch(`${api}/api/meetings/import-legacy?inspect=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: legacyTar,
  });
  const inspected = await json<{ conferences: Array<{ id: string; name: string; seatCount: number; fileCount: number }> }>(inspectRes, 200);
  assert.equal(inspected.conferences.length, 1);
  assert.equal(inspected.conferences[0]!.name, '旧版联大一委');
  assert.equal(inspected.conferences[0]!.seatCount, 2);
  assert.equal(inspected.conferences[0]!.fileCount, 1);

  const importRes = await fetch(`${api}/api/meetings/import-legacy?conferenceId=c1`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: legacyTar,
  });
  const importedCookie = cookie(importRes);
  const imported = await json<OwnerAccess & { warnings: string[] }>(importRes, 201);
  assert.equal(imported.snapshot.title, '旧版联大一委');
  assert.equal(imported.snapshot.seats.length, 2);
  assert.equal(imported.snapshot.timers[0]!.label, '茶歇倒计时');
  assert.equal(imported.snapshot.timers[0]!.remainingMs, 180_000);
  assert.equal(imported.snapshot.speakerLists[0]!.name, '主发言名单');
  assert.equal(imported.snapshot.votes[0]!.title, '旧草案表决');
  assert.equal(imported.snapshot.files[0]!.kind, 'markdown');
  const importedMd = await request(api, `/meetings/${imported.meetingId}/files/${imported.snapshot.files[0]!.id}/content`, { cookie: importedCookie });
  assert.equal(importedMd.status, 200);
  assert.equal(await importedMd.text(), '# 背景文件\n来自旧版 Console Lite');
});

test('review regressions: timer isolation, last timer guard, scroll/file security, download headers and legacy errors', { timeout: 20_000 }, async (t) => {
  const { api } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: '审查回归测试' } });
  const owner = cookie(created);
  let snap = (await json<OwnerAccess>(created, 201)).snapshot;
  const meetingId = snap.meetingId;
  const cmd = async (c: CommandRequest['command'], actor = owner) => {
    const res = await request(api, `/meetings/${meetingId}/commands`, {
      cookie: actor,
      json: { commandId: randomUUID(), expectedRevision: snap.revision, command: c },
    });
    if (res.status === 200) snap = (await json<{ snapshot: ControlSnapshot }>(res, 200)).snapshot;
    return res;
  };

  // 1. 禁止删除最后一个计时器
  const onlyTimerId = snap.timers[0]!.id;
  await errorCode(await cmd({ type: 'timers.delete', timerId: onlyTimerId }), 409, 'TIMER_LAST_ONE');

  // 2. 创建同名同时长第二个计时器并发布，旧 timer.start 不得劫持投影
  const secondRes = await cmd({ type: 'timers.create', label: snap.timers[0]!.label, durationMs: snap.timers[0]!.durationMs });
  assert.equal(secondRes.status, 200);
  const secondId = snap.timers[1]!.id;
  assert.equal((await cmd({ type: 'projection.publish', mode: 'timer', timerId: secondId })).status, 200);
  assert.equal(snap.published?.id, secondId);
  assert.equal((await cmd({ type: 'timer.start' })).status, 200);
  assert.equal(snap.published?.id, secondId);
  assert.equal(snap.published?.deadlineMs, null);
  assert.equal((await cmd({ type: 'timer.pause' })).status, 200);

  // 3. timers.update 同参数保存不重置已暂停的剩余时间
  assert.equal((await cmd({ type: 'timers.start', timerId: secondId })).status, 200);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await cmd({ type: 'timers.pause', timerId: secondId })).status, 200);
  const pausedRemaining = snap.timers.find((x) => x.id === secondId)!.remainingMs;
  assert.ok(pausedRemaining < snap.timers.find((x) => x.id === secondId)!.durationMs);
  assert.equal((await cmd({ type: 'timers.update', timerId: secondId, label: snap.timers[1]!.label, durationMs: snap.timers[1]!.durationMs })).status, 200);
  assert.equal(snap.timers.find((x) => x.id === secondId)!.remainingMs, pausedRemaining);
  assert.equal((await cmd({ type: 'projection.clear' })).status, 200);

  // 4. speakers.reorder 移动当前发言者与 from < current && to >= current
  const listCmd = await cmd({ type: 'speakers.create', name: '回归名单', eachDurationMs: 60_000, totalDurationMs: 0 });
  assert.equal(listCmd.status, 200);
  const listId = snap.speakerLists.at(-1)!.id;
  for (const name of ['甲', '乙', '丙']) {
    assert.equal((await cmd({ type: 'speakers.add', listId, name })).status, 200);
  }
  assert.equal((await cmd({ type: 'speakers.advance', listId })).status, 200); // currentIndex = 1 ('乙')
  assert.equal((await cmd({ type: 'speakers.reorder', listId, fromIndex: 1, toIndex: 2 })).status, 200);
  assert.equal(snap.speakerLists.find((l) => l.id === listId)!.currentIndex, 2);
  assert.equal((await cmd({ type: 'speakers.reorder', listId, fromIndex: 0, toIndex: 2 })).status, 200);
  assert.equal(snap.speakerLists.find((l) => l.id === listId)!.currentIndex, 1);
  assert.equal(snap.speakerLists.find((l) => l.id === listId)!.entries[1], '乙');

  // 5. Markdown NUL 字节拒绝 + 合法上传 + download 忽略 If-None-Match 且含安全响应头
  const badMd = await fetch(`${api}/api/meetings/${meetingId}/files?name=bad.md&pageCount=1`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'text/markdown' },
    body: Buffer.from([0x23, 0x00, 0x41]),
  });
  await errorCode(badMd, 400, 'INVALID_FILE_TYPE');

  const specialName = "Draft (1)'s*note.md";
  const goodMd = await fetch(`${api}/api/meetings/${meetingId}/files?name=${encodeURIComponent(specialName)}&pageCount=1`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'text/markdown' },
    body: Buffer.from('# Test\nLine 2', 'utf8'),
  });
  const uploaded = await json<{ file: { id: string }; snapshot: ControlSnapshot }>(goodMd, 201);
  snap = uploaded.snapshot;
  const mdId = uploaded.file.id;

  // 未发布时滚屏返 409；发布后越界值返 400
  await errorCode(await cmd({ type: 'projection.file-scroll', fileId: mdId, scrollRatio: 0.5 }), 409, 'FILE_NOT_PUBLISHED');
  assert.equal((await cmd({ type: 'projection.publish-file', fileId: mdId, page: 1 })).status, 200);
  await errorCode(await cmd({ type: 'projection.file-scroll', fileId: mdId, scrollRatio: 1.5 }), 400, 'INVALID_REQUEST');

  // 投影端无权 PUT 替换或 ?download=1 下载
  const projInv = await json<{ token: string }>(await request(api, `/meetings/${meetingId}/invites`, { cookie: owner, json: { role: 'projector' } }), 201);
  const projRedeem = await request(api, '/invites/redeem', { json: { token: projInv.token } });
  const projCookie = cookie(projRedeem);
  await errorCode(await fetch(`${api}/api/meetings/${meetingId}/files/${mdId}?pageCount=1`, {
    method: 'PUT',
    headers: { cookie: projCookie, 'content-type': 'text/markdown' },
    body: Buffer.from('# Hacked', 'utf8'),
  }), 403, 'FORBIDDEN');
  await errorCode(await request(api, `/meetings/${meetingId}/files/${mdId}/content?download=1`, { cookie: projCookie }), 403, 'FORBIDDEN');

  // 管理员 ?download=1 忽略 If-None-Match，并检验 CSP 与 RFC 5987 编码
  const firstRead = await request(api, `/meetings/${meetingId}/files/${mdId}/content`, { cookie: owner });
  const etag = firstRead.headers.get('etag')!;
  const dl = await fetch(`${api}/api/meetings/${meetingId}/files/${mdId}/content?download=1`, {
    headers: { cookie: owner, 'if-none-match': etag },
  });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('cache-control'), 'private, no-store');
  assert.match(dl.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  const cd = dl.headers.get('content-disposition') ?? '';
  assert.match(cd, /filename\*=UTF-8''/);
  assert.doesNotMatch(cd.split("filename*=UTF-8''")[1] ?? '', /['()*]/);

  // 封存后禁止 PUT 替换文件
  assert.equal((await cmd({ type: 'meeting.archive' })).status, 200);
  await errorCode(await fetch(`${api}/api/meetings/${meetingId}/files/${mdId}?pageCount=1`, {
    method: 'PUT',
    headers: { cookie: owner, 'content-type': 'text/markdown' },
    body: Buffer.from('# Archived', 'utf8'),
  }), 409, 'MEETING_ARCHIVED');

  // 6. import-legacy 损坏包 (400) 与不存在 conferenceId (404)
  await errorCode(await fetch(`${api}/api/meetings/import-legacy?inspect=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: Buffer.from('not-a-tar'),
  }), 400, 'LEGACY_ARCHIVE_INVALID');
});

test('quality hardening regressions: legacy abstain target null, next round renamed seat, used invite cleanup', { timeout: 20_000 }, async (t) => {
  const { api, pool } = await testApis(t);
  const created = await request(api, '/meetings', { json: { title: '质量加固回归' } });
  const owner = cookie(created);
  let snap = (await json<OwnerAccess>(created, 201)).snapshot;
  const meetingId = snap.meetingId;
  const cmd = async (c: CommandRequest['command']) => {
    const res = await request(api, `/meetings/${meetingId}/commands`, {
      cookie: owner,
      json: { commandId: randomUUID(), expectedRevision: snap.revision, command: c },
    });
    assert.equal(res.status, 200);
    snap = (await json<{ snapshot: ControlSnapshot }>(res, 200)).snapshot;
    return snap;
  };

  // 1. 设席位并点名，创建旧规则（target = -1）表决，全员弃权时 target 应为 null（非 0）
  await cmd({ type: 'seats.replace', names: ['甲国'], rosterRevision: snap.rosterRevision });
  const seatId = snap.seats[0]!.id;
  await cmd({ type: 'seats.set', seatId, status: 'present' });
  await cmd({ type: 'votes.create', title: '实质议题', roundLimit: 2, target: -1, method: 'roll-call' });
  const voteId = snap.votes[0]!.id;
  await cmd({ type: 'votes.start', voteId });
  await cmd({ type: 'votes.record', voteId, round: 1, seat: '甲国', ballot: 'abstain' });
  assert.equal(snap.votes[0]!.active?.target, null);
  await cmd({ type: 'votes.close', voteId, round: 1 });

  // 2. 第 1 轮结束后将席位改名，开启第 2 轮应沿用最新名称，而第 1 轮历史保留原名
  await cmd({ type: 'seats.rename', seatId, name: '新甲国' });
  await cmd({ type: 'votes.start', voteId });
  assert.equal(snap.votes[0]!.active?.records[0]?.name, '新甲国');
  const round1 = await json<VoteFrame>(await request(api, `/meetings/${meetingId}/votes/${voteId}/rounds/1`, { cookie: owner }), 200);
  assert.equal(round1.records[0]?.name, '甲国');

  // 3. 已兑换邀请超过保留天数会被 cleanupDatabase 清理
  const inv = await json<{ token: string }>(await request(api, `/meetings/${meetingId}/invites`, { cookie: owner, json: { role: 'editor' } }), 201);
  await json(await request(api, '/invites/redeem', { json: { token: inv.token } }), 200);
  await pool.query("update invitations set used_at = clock_timestamp() - interval '10 days' where meeting_id = $1", [meetingId]);
  const dry = await cleanupDatabase(pool, { dryRun: true, inviteGraceDays: 7 });
  assert.equal(dry.expiredInvites, 1);
  const cleaned = await cleanupDatabase(pool, { inviteGraceDays: 7 });
  assert.equal(cleaned.expiredInvites, 1);
});

test('streams meeting files via PostgreSQL Large Objects, cleans up replaced/deleted OIds, and still reads legacy bytea rows', { timeout: 20_000 }, async (t) => {
  const { api, pool } = await testApis(t, { verifyIdempotentMigrate: true });
  const setup = await request(api, '/meetings', { json: { title: 'LO 流式存储验证' } });
  const owner = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;

  const countLo = async (oid: string) => {
    const { rows } = await pool.query<{ c: string }>('select count(*)::text as c from pg_largeobject_metadata where oid = $1::oid', [oid]);
    return Number(rows[0]!.c);
  };

  // 1. 构造 > 256 KiB 的 PDF 载荷以覆盖多块 64 KiB lowrite/loread 流式传输
  const head = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
  const filler = Buffer.alloc(300 * 1024, 0x41);
  const largePdf = Buffer.concat([head, filler]);
  const uploadRes = await fetch(`${api}/api${path}/files?name=${encodeURIComponent('大型议程.pdf')}&pageCount=3`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'application/pdf' },
    body: new Uint8Array(largePdf),
  });
  const uploaded = await json<{ file: MeetingFile; snapshot: ControlSnapshot }>(uploadRes, 201);
  const { rows: [row1] } = await pool.query<{ content_oid: string | null; has_bytea: boolean }>(
    'select content_oid::text as content_oid, content is not null as has_bytea from meeting_files where id = $1',
    [uploaded.file.id],
  );
  assert.ok(row1?.content_oid);
  assert.equal(row1.has_bytea, false);
  assert.equal(await countLo(row1.content_oid), 1);

  const readRes = await request(api, `${path}/files/${uploaded.file.id}/content`, { cookie: owner });
  assert.equal(readRes.status, 200);
  assert.equal(Number(readRes.headers.get('content-length')), largePdf.length);
  const downloaded = Buffer.from(await readRes.arrayBuffer());
  assert.deepEqual(downloaded, largePdf);

  // 2. 原地替换：新 OID 生效且触发器自动 lo_unlink 旧 OID
  const replacedPdf = Buffer.concat([head, Buffer.alloc(180 * 1024, 0x42)]);
  const replaceRes = await fetch(`${api}/api${path}/files/${uploaded.file.id}?pageCount=2`, {
    method: 'PUT',
    headers: { cookie: owner, 'content-type': 'application/pdf' },
    body: new Uint8Array(replacedPdf),
  });
  const replaced = await json<{ file: MeetingFile; snapshot: ControlSnapshot }>(replaceRes, 200);
  assert.equal(replaced.file.version, 2);
  const { rows: [row2] } = await pool.query<{ content_oid: string | null }>(
    'select content_oid::text as content_oid from meeting_files where id = $1',
    [uploaded.file.id],
  );
  assert.ok(row2?.content_oid);
  assert.notEqual(row2.content_oid, row1.content_oid);
  assert.equal(await countLo(row1.content_oid), 0, '被替换的旧 LO 必须自动回收');
  assert.equal(await countLo(row2.content_oid), 1);
  const readReplaced = await request(api, `${path}/files/${uploaded.file.id}/content`, { cookie: owner });
  assert.deepEqual(Buffer.from(await readReplaced.arrayBuffer()), replacedPdf);

  // 3. 伪造魔数 / 空内容拒绝，不残留任何 Large Object
  const beforeInvalid = await pool.query<{ c: string }>('select count(*)::text as c from pg_largeobject_metadata');
  const badRes = await fetch(`${api}/api${path}/files?name=fake.png`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'image/png' },
    body: Buffer.alloc(64, 0x58),
  });
  await errorCode(badRes, 400, 'INVALID_FILE_TYPE');
  const afterInvalid = await pool.query<{ c: string }>('select count(*)::text as c from pg_largeobject_metadata');
  assert.equal(afterInvalid.rows[0]!.c, beforeInvalid.rows[0]!.c);

  // 4. 兼容读取迁移前存量 bytea 行（content_oid is null, content is not null）
  const legacyFileId = randomUUID();
  const legacyMd = Buffer.from('# 历史 bytea 文档');
  await pool.query(
    `insert into meeting_files (id, meeting_id, name, kind, mime_type, size_bytes, page_count, version, content)
     values ($1, $2, 'legacy.md', 'markdown', 'text/markdown', $3, 1, 1, $4)`,
    [legacyFileId, meeting.meetingId, legacyMd.length, legacyMd],
  );
  const legacyRead = await request(api, `${path}/files/${legacyFileId}/content`, { cookie: owner });
  assert.equal(legacyRead.status, 200);
  assert.equal(await legacyRead.text(), '# 历史 bytea 文档');

  // 5. 永久删除会议通过级联触发器自动回收全部关联 Large Objects
  const delRes = await request(api, path, { method: 'DELETE', cookie: owner });
  assert.equal(delRes.status, 204);
  assert.equal(await countLo(row2.content_oid), 0, '删会级联必须自动回收关联 LO');
});

test('handles streaming upload/download edge cases without LO leaks or connection exhaustion', { timeout: 25_000 }, async (t) => {
  const { api, pool } = await testApis(t);
  const setup = await request(api, '/meetings', { json: { title: 'LO 边界与断流验证' } });
  const owner = cookie(setup);
  const meeting = await json<OwnerAccess>(setup, 201);
  const path = '/meetings/' + meeting.meetingId;
  const parsedApi = new URL(api);

  const loCount = async () => {
    const { rows } = await pool.query<{ c: string }>('select count(*)::text as c from pg_largeobject_metadata');
    return Number(rows[0]!.c);
  };

  // 1. 格式合法但无效的 cookie 上传缺参 query，必须优先返回 401 而非暴露 query 校验错误
  const fakeToken = 'Z'.repeat(43);
  const unauthRes = await fetch(`${api}/api${path}/files`, {
    method: 'POST',
    headers: { cookie: `console_grant=${fakeToken}`, 'content-type': 'application/pdf' },
    body: Buffer.from('%PDF-1.4\n'),
  });
  await errorCode(unauthRes, 401, 'ACCESS_REQUIRED');

  const initialLos = await loCount();

  // 2. Chunked 无 Content-Length 上传超过 2 MB Markdown，必须返回 413 且零 LO 残留
  const overMdStatus = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({
      hostname: parsedApi.hostname,
      port: Number(parsedApi.port),
      path: `/api${path}/files?name=too-large.md`,
      method: 'POST',
      headers: {
        cookie: owner,
        'content-type': 'text/markdown',
        'transfer-encoding': 'chunked',
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    const block = Buffer.alloc(256 * 1024, 0x61);
    for (let i = 0; i < 9; i += 1) req.write(block); // 2.25 MiB > 2 MiB
    req.end();
  });
  assert.equal(overMdStatus.status, 413);
  assert.equal(JSON.parse(overMdStatus.body).error.code, 'FILE_TOO_LARGE');
  assert.equal(await loCount(), initialLos, '超限 chunked 上传回滚后不得残留 LO');

  // 3. HTTP 上传中途断流（aborted），事务回滚且零 LO 残留
  await new Promise<void>((resolve) => {
    const req = httpRequest({
      hostname: parsedApi.hostname,
      port: Number(parsedApi.port),
      path: `/api${path}/files?name=aborted.pdf&pageCount=1`,
      method: 'POST',
      headers: {
        cookie: owner,
        'content-type': 'application/pdf',
        'content-length': String(512 * 1024),
      },
    });
    req.on('error', () => resolve());
    req.write(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(128 * 1024, 0x41)]));
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 30);
  });
  await delay(200);
  assert.equal(await loCount(), initialLos, '中断上传后不得残留 LO');

  // 4. 下载 >512 KiB 大文件并在首块到达时立刻中断连接，验证 PG 连接池正常归还无 idle in transaction 泄漏
  const bigPdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'), Buffer.alloc(640 * 1024, 0x43)]);
  const upRes = await fetch(`${api}/api${path}/files?name=stream.pdf&pageCount=2`, {
    method: 'POST',
    headers: { cookie: owner, 'content-type': 'application/pdf' },
    body: new Uint8Array(bigPdf),
  });
  const uploaded = await json<{ file: MeetingFile }>(upRes, 201);
  await new Promise<void>((resolve, reject) => {
    const req = httpRequest({
      hostname: parsedApi.hostname,
      port: Number(parsedApi.port),
      path: `/api${path}/files/${uploaded.file.id}/content?download=1`,
      method: 'GET',
      headers: { cookie: owner },
    }, (res) => {
      assert.equal(res.statusCode, 200);
      res.once('data', () => {
        res.destroy();
        resolve();
      });
      res.on('error', () => resolve());
    });
    req.on('error', reject);
    req.end();
  });
  await delay(200);
  const { rows: [poolState] } = await pool.query<{ idle_tx: string }>(
    `select count(*)::text as idle_tx from pg_stat_activity
     where datname = current_database() and state = 'idle in transaction'`,
  );
  assert.equal(Number(poolState!.idle_tx), 0, '下载提前断开后不得残留 idle in transaction 连接');

  // 5. 模拟下载时已记录的 LO 不存在，返回合法错误且不残留 Content-Length 不匹配异常
  const { rows: [oidRow] } = await pool.query<{ content_oid: string }>(
    'select content_oid::text as content_oid from meeting_files where id = $1',
    [uploaded.file.id],
  );
  await pool.query('select lo_unlink($1::oid)', [oidRow!.content_oid]);
  const brokenRes = await request(api, `${path}/files/${uploaded.file.id}/content`, { cookie: owner });
  assert.ok(brokenRes.status >= 500, '缺失 LO 时应返回 5xx');

  // 6. 清理整场会议
  const delRes = await request(api, path, { method: 'DELETE', cookie: owner });
  assert.equal(delRes.status, 204);
});
