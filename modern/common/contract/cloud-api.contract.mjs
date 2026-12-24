import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function extractGrantCookie(response) {
  const setCookie = response.headers.get('set-cookie');
  assert.ok(setCookie, 'Expected Set-Cookie header');
  const pair = setCookie.split(';')[0];
  assert.match(pair, /^console_grant=[A-Za-z0-9_-]{43}$/);
  return pair;
}

/**
 * 与具体后端实现无关的共享云端 API 契约测试套。
 * 仅依赖 baseUrl，可同时针对 Node.js + PostgreSQL 私有化后端与 Cloudflare Workers + Durable Objects + R2 边缘后端执行，
 * 防止双实现随演进发生语义漂移。
 * @param {string} baseUrl
 * @param {{ label?: string, origin?: string, expectedRealtime?: 'ws' | 'sse' }} [options]
 */
export async function runCloudApiContractTests(baseUrl, options = {}) {
  const origin = options.origin ?? new URL(baseUrl).origin;
  const label = options.label ?? baseUrl;

  const jsonPost = (path, body, cookie) => fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });

  const sendCommand = async (cookie, expectedRevision, command, extra = {}) => {
    const commandId = extra.commandId ?? randomUUID();
    const res = await jsonPost(`/api/meetings/${meetingId}/commands`, {
      commandId,
      expectedRevision,
      ...(extra.expectedBallotVersion !== undefined ? { expectedBallotVersion: extra.expectedBallotVersion } : {}),
      command,
    }, cookie);
    const payload = await res.json();
    return { status: res.status, payload, commandId };
  };

  // 1. 健康检查与实时协议宣告契约
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200, `[${label}] /api/health must return 200`);
  const advertisedRealtime = healthRes.headers.get('x-console-realtime');
  assert.ok(advertisedRealtime === 'ws' || advertisedRealtime === 'sse', `[${label}] invalid X-Console-Realtime: ${advertisedRealtime}`);
  if (options.expectedRealtime) {
    assert.equal(advertisedRealtime, options.expectedRealtime, `[${label}] unexpected realtime protocol`);
  }
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.realtime, advertisedRealtime);

  // 2. 输入与跨源边界契约
  assert.equal((await fetch(`${baseUrl}/api/meetings/%ZZ`)).status, 400);
  const csrfRes = await fetch(`${baseUrl}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ title: 'Cross Origin Blocked' }),
  });
  assert.equal(csrfRes.status, 403);

  // 3. 匿名建会与无凭证拦截
  const createRes = await jsonPost('/api/meetings', { title: '契约验证安理会' });
  assert.equal(createRes.status, 201);
  const ownerCookie = extractGrantCookie(createRes);
  const { meetingId, recoveryKey, snapshot: initial } = await createRes.json();
  assert.match(recoveryKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(initial.role, 'owner');
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}`)).status, 401);

  // 4. 重复查询参数、非 JSON 格式拦截（且兼容 +json 媒体类型）
  const badContentType = await fetch(`${baseUrl}/api/meetings/${meetingId}/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: origin, Cookie: ownerCookie },
    body: 'not-json',
  });
  assert.equal(badContentType.status, 415);

  const plusJsonRes = await fetch(`${baseUrl}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/problem+json', Origin: origin },
    body: JSON.stringify({}),
  });
  assert.equal(plusJsonRes.status, 400, `[${label}] +json content type must be parsed as JSON (400 schema error, not 415)`);

  const dupQueryRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/files?name=a.md&name=b.md`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown', Origin: origin, Cookie: ownerCookie },
    body: '# dup',
  });
  assert.equal(dupQueryRes.status, 400);

  // 5. 命令幂等与冲突语义契约
  let rev = initial.revision;
  const seatCmd = await sendCommand(ownerCookie, rev, {
    type: 'seats.replace', rosterRevision: initial.rosterRevision, names: ['中国', '法国', '英国'],
  });
  assert.equal(seatCmd.status, 200);
  const replay = await sendCommand(ownerCookie, rev, {
    type: 'seats.replace', rosterRevision: initial.rosterRevision, names: ['中国', '法国', '英国'],
  }, { commandId: seatCmd.commandId });
  assert.equal(replay.status, 200);
  const reused = await sendCommand(ownerCookie, rev, { type: 'timer.start' }, { commandId: seatCmd.commandId });
  assert.equal(reused.status, 409);
  assert.equal(reused.payload.error.code, 'COMMAND_ID_REUSED');
  const stale = await sendCommand(ownerCookie, rev, { type: 'timer.start' });
  assert.equal(stale.status, 409);
  assert.equal(stale.payload.error.code, 'STALE_REVISION');

  rev = seatCmd.payload.snapshot.revision;
  const chinaId = seatCmd.payload.snapshot.seats.find((s) => s.name === '中国').id;
  const franceId = seatCmd.payload.snapshot.seats.find((s) => s.name === '法国').id;

  let res = await sendCommand(ownerCookie, rev, { type: 'seats.set', seatId: chinaId, status: 'present' });
  rev = res.payload.snapshot.revision;
  res = await sendCommand(ownerCookie, rev, { type: 'seats.set', seatId: franceId, status: 'present' });
  rev = res.payload.snapshot.revision;

  // 6. 邀请令牌格式、大写 UUID 规范化、5 分钟 attempt 重试窗与角色隔离矩阵
  const issueInvite = async (body) => {
    const r = await jsonPost(`/api/meetings/${meetingId}/invites`, body, ownerCookie);
    assert.equal(r.status, 201);
    return await r.json();
  };
  const editorInv = await issueInvite({ role: 'editor' });
  const projInv = await issueInvite({ role: 'projector' });
  const voterInv = await issueInvite({ role: 'voter', seatId: chinaId });
  assert.ok(projInv.token.startsWith(`${meetingId}.`), `[${label}] invite must use scoped <meetingId>.<secret> token`);

  const upperProjToken = `${meetingId.toUpperCase()}.${projInv.token.slice(meetingId.length + 1)}`;
  const attempt = 'C'.repeat(43);
  const projRedeem = await jsonPost('/api/invites/redeem', { token: upperProjToken, attempt });
  assert.equal(projRedeem.status, 200);
  const projCookie = extractGrantCookie(projRedeem);
  const projRetry = await jsonPost('/api/invites/redeem', { token: projInv.token, attempt });
  assert.equal(projRetry.status, 200);
  assert.equal(extractGrantCookie(projRetry), projCookie);

  const editorCookie = extractGrantCookie(await jsonPost('/api/invites/redeem', { token: editorInv.token }));
  const voterCookie = extractGrantCookie(await jsonPost('/api/invites/redeem', { token: voterInv.token }));

  // projector 禁写、editor 禁管设备与封存、voter 仅可见本席选票
  assert.equal((await sendCommand(projCookie, rev, { type: 'timer.start' })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/devices`, { headers: { Cookie: editorCookie } })).status, 403);
  assert.equal((await sendCommand(editorCookie, rev, { type: 'meeting.archive' })).status, 403);
  const voterSnap = await (await fetch(`${baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: voterCookie } })).json();
  assert.equal(voterSnap.role, 'voter');
  assert.equal(voterSnap.seats, undefined);

  // 7. 席位改名保活与电子记名表决契约（大会口径分母仅赞成+反对）
  res = await sendCommand(ownerCookie, rev, { type: 'seats.rename', seatId: chinaId, name: '中华人民共和国' });
  assert.equal(res.status, 200);
  rev = res.payload.snapshot.revision;
  const renamedVoterSnap = await (await fetch(`${baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: voterCookie } })).json();
  assert.equal(renamedVoterSnap.seat, '中华人民共和国');

  res = await sendCommand(ownerCookie, rev, {
    type: 'votes.create', title: '契约电子表决', roundLimit: 2, target: 0, method: 'electronic', majority: 'simple',
  });
  rev = res.payload.snapshot.revision;
  const voteId = res.payload.snapshot.votes[0].id;
  res = await sendCommand(ownerCookie, rev, { type: 'votes.start', voteId });
  rev = res.payload.snapshot.revision;
  const cast = await sendCommand(voterCookie, rev, { type: 'votes.cast', voteId, round: 1, ballot: 'yes' }, { expectedBallotVersion: 0 });
  assert.equal(cast.status, 200);
  assert.equal(cast.payload.snapshot.activeBallot.ballot, 'yes');
  rev = cast.payload.snapshot.revision;
  res = await sendCommand(ownerCookie, rev, { type: 'votes.close', voteId, round: 1 });
  assert.equal(res.status, 200);
  rev = res.payload.snapshot.revision;
  const lateCast = await sendCommand(voterCookie, rev, { type: 'votes.cast', voteId, round: 1, ballot: 'no' }, { expectedBallotVersion: 1 });
  assert.equal(lateCast.status, 409);

  // 8. 附件上传、魔数拒绝、原地替换、安全头、ETag 304 与下载
  for (const body of [Buffer.from('not-a-png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')]) {
    const fakePng = await fetch(`${baseUrl}/api/meetings/${meetingId}/files?name=bad.png`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Origin: origin, Cookie: ownerCookie },
      body,
    });
    assert.equal(fakePng.status, 400, `[${label}] invalid or truncated PNG must be rejected`);
  }

  const mdUpload = await fetch(`${baseUrl}/api/meetings/${meetingId}/files?name=${encodeURIComponent('draft.md')}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown', Origin: origin, Cookie: ownerCookie },
    body: '# v1 草案',
  });
  assert.equal(mdUpload.status, 201);
  const { file, snapshot: afterUpload } = await mdUpload.json();
  rev = afterUpload.revision;

  const mdReplace = await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${file.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/markdown', Origin: origin, Cookie: ownerCookie },
    body: '# v2 修订',
  });
  assert.equal(mdReplace.status, 200);
  const { file: replacedFile, snapshot: afterReplace } = await mdReplace.json();
  assert.equal(replacedFile.version, 2);
  rev = afterReplace.revision;

  const readRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${file.id}/content`, { headers: { Cookie: ownerCookie } });
  assert.equal(readRes.status, 200);
  assert.equal(readRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(readRes.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(await readRes.text(), '# v2 修订');
  const etag = readRes.headers.get('etag');
  assert.ok(etag);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${file.id}/content`, {
    headers: { Cookie: ownerCookie, 'If-None-Match': etag },
  })).status, 304);
  const dlRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${file.id}/content?download=1`, { headers: { Cookie: ownerCookie } });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') ?? '', /attachment;/);

  // 9. 封存冻结与重新开放契约
  res = await sendCommand(ownerCookie, rev, { type: 'meeting.archive' });
  assert.equal(res.status, 200);
  rev = res.payload.snapshot.revision;
  assert.equal((await sendCommand(ownerCookie, rev, { type: 'timer.start' })).status, 409);
  res = await sendCommand(ownerCookie, rev, { type: 'meeting.reopen' });
  assert.equal(res.status, 200);
  rev = res.payload.snapshot.revision;

  // 10. 4 态出席（含出席并投票禁弃权）、6 种计票口径（按出席席位过半数/三分之二）与导出文案契约
  const fourStateSetup = await jsonPost('/api/meetings', { title: '四态与六口径契约验证' });
  assert.equal(fourStateSetup.status, 201);
  const fsOwnerCookie = extractGrantCookie(fourStateSetup);
  const { meetingId: fsId, snapshot: fsInit } = await fourStateSetup.json();
  const fsCmd = async (cookie, expectedRevision, command, extra = {}) => {
    const commandId = extra.commandId ?? randomUUID();
    const r = await jsonPost(`/api/meetings/${fsId}/commands`, {
      commandId,
      expectedRevision,
      ...(extra.expectedBallotVersion !== undefined ? { expectedBallotVersion: extra.expectedBallotVersion } : {}),
      command,
    }, cookie);
    return { status: r.status, payload: await r.json() };
  };
  let fsRev = fsInit.revision;
  let fsRes = await fsCmd(fsOwnerCookie, fsRev, { type: 'seats.replace', rosterRevision: fsInit.rosterRevision, names: ['甲国', '乙国', '丙国', '丁国'] });
  assert.equal(fsRes.status, 200);
  fsRev = fsRes.payload.snapshot.revision;
  const [seatA, seatB, seatC, seatD] = fsRes.payload.snapshot.seats;
  fsRev = (await fsCmd(fsOwnerCookie, fsRev, { type: 'seats.set', seatId: seatA.id, status: 'voting' })).payload.snapshot.revision;
  fsRev = (await fsCmd(fsOwnerCookie, fsRev, { type: 'seats.set', seatId: seatB.id, status: 'present' })).payload.snapshot.revision;
  fsRes = await fsCmd(fsOwnerCookie, fsRev, { type: 'seats.set', seatId: seatC.id, status: 'absent' });
  fsRev = fsRes.payload.snapshot.revision;
  assert.equal(fsRes.payload.snapshot.attendance.presentCount, 2, `[${label}] voting must count toward presentCount`);
  assert.equal(fsRes.payload.snapshot.attendance.votingCount, 1, `[${label}] votingCount must track present-and-voting seats`);
  assert.equal(seatD.status, 'unmarked');

  // 批量邀请 scope: 'present' 必须同时包含 voting 与 present 席位
  const fsBatchRes = await jsonPost(`/api/meetings/${fsId}/invites/batch`, { scope: 'present', skipJoined: true }, fsOwnerCookie);
  assert.equal(fsBatchRes.status, 201);
  const fsBatch = await fsBatchRes.json();
  assert.deepEqual(fsBatch.invitations.map((item) => item.seat).sort(), ['甲国', '乙国'].sort());
  const seatAInv = fsBatch.invitations.find((item) => item.seat === '甲国');
  const seatACookie = extractGrantCookie(await jsonPost('/api/invites/redeem', { token: seatAInv.token }));

  // 电子表决：voting 席位禁弃权，且 present-simple 按出席总席位（2 席）计算门槛
  fsRes = await fsCmd(fsOwnerCookie, fsRev, {
    type: 'votes.create', title: '按出席过半数电子表决', roundLimit: 1, target: 0, method: 'electronic', majority: 'present-simple',
  });
  fsRev = fsRes.payload.snapshot.revision;
  const fsElVoteId = fsRes.payload.snapshot.votes[0].id;
  fsRes = await fsCmd(fsOwnerCookie, fsRev, { type: 'votes.start', voteId: fsElVoteId });
  fsRev = fsRes.payload.snapshot.revision;
  const fsVoterSnap = await (await fetch(`${baseUrl}/api/meetings/${fsId}`, { headers: { Cookie: seatACookie } })).json();
  assert.equal(fsVoterSnap.activeBallot.canAbstain, false, `[${label}] voting voter activeBallot must mark canAbstain=false`);
  const forbidAbstainEl = await fsCmd(seatACookie, fsRev, { type: 'votes.cast', voteId: fsElVoteId, round: 1, ballot: 'abstain' }, { expectedBallotVersion: 0 });
  assert.equal(forbidAbstainEl.status, 409);
  assert.equal(forbidAbstainEl.payload.error.code, 'ABSTAIN_NOT_ALLOWED');
  fsRes = await fsCmd(seatACookie, fsRev, { type: 'votes.cast', voteId: fsElVoteId, round: 1, ballot: 'yes' }, { expectedBallotVersion: 0 });
  assert.equal(fsRes.status, 200);
  fsRev = fsRes.payload.snapshot.revision;
  fsRes = await fsCmd(fsOwnerCookie, fsRev, { type: 'votes.close', voteId: fsElVoteId, round: 1 });
  assert.equal(fsRes.status, 200);
  fsRev = fsRes.payload.snapshot.revision;
  assert.equal(fsRes.payload.snapshot.votes[0].rounds[0].target, 2, `[${label}] present-simple target must be floor(2/2)+1=2`);

  // 逐席唱票：voting 席位禁弃权、present 席位允许弃权，present-two-thirds 按出席总席位（2 席）计算门槛
  fsRes = await fsCmd(fsOwnerCookie, fsRev, {
    type: 'votes.create', title: '按出席三分之二唱票', roundLimit: 1, target: 0, method: 'roll-call', majority: 'present-two-thirds',
  });
  fsRev = fsRes.payload.snapshot.revision;
  const fsRcVoteId = fsRes.payload.snapshot.votes[1].id;
  fsRev = (await fsCmd(fsOwnerCookie, fsRev, { type: 'votes.start', voteId: fsRcVoteId })).payload.snapshot.revision;
  const forbidAbstainRc = await fsCmd(fsOwnerCookie, fsRev, { type: 'votes.record', voteId: fsRcVoteId, round: 1, seat: '甲国', ballot: 'abstain' });
  assert.equal(forbidAbstainRc.status, 409);
  assert.equal(forbidAbstainRc.payload.error.code, 'ABSTAIN_NOT_ALLOWED');
  fsRev = (await fsCmd(fsOwnerCookie, fsRev, { type: 'votes.record', voteId: fsRcVoteId, round: 1, seat: '乙国', ballot: 'abstain' })).payload.snapshot.revision;
  // 从点名表移除席位后，已开启的唱票名单仍保留其名称和选票。
  fsRes = await fsCmd(fsOwnerCookie, fsRev, {
    type: 'seats.replace', rosterRevision: fsRes.payload.snapshot.rosterRevision, names: ['甲国', '丙国', '丁国'],
  });
  fsRev = fsRes.payload.snapshot.revision;
  const renameA = { type: 'seats.rename', seatId: seatA.id, name: '乙国' };
  const conflict = await fsCmd(fsOwnerCookie, fsRev, renameA);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.payload.error.code, 'VOTE_PARTICIPANT_NAME_TAKEN');
  fsRes = await fsCmd(fsOwnerCookie, fsRev, { type: 'votes.close', voteId: fsRcVoteId, round: 1 });
  assert.equal(fsRes.status, 200);
  assert.equal(fsRes.payload.snapshot.votes[1].rounds[0].target, 2, `[${label}] present-two-thirds target must be ceil(2*2/3)=2`);

  // 封票后允许改名，但续轮按 ID 更新名称时仍须保证每席可单独计票。
  fsRev = (await fsCmd(fsOwnerCookie, fsRes.payload.snapshot.revision, renameA)).payload.snapshot.revision;
  const nextRound = { type: 'votes.start', voteId: fsRcVoteId, allowExceed: true };
  const duplicate = await fsCmd(fsOwnerCookie, fsRev, nextRound);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.payload.error.code, 'VOTE_PARTICIPANT_NAME_TAKEN');
  fsRev = (await fsCmd(fsOwnerCookie, fsRev, { ...renameA, name: '甲方' })).payload.snapshot.revision;
  fsRes = await fsCmd(fsOwnerCookie, fsRev, nextRound);
  assert.deepEqual(fsRes.payload.snapshot.votes[1].active.records.map(r => [r.name, r.ballot]), [
    ['甲方', null], ['乙国', 'abstain'],
  ]);
  const firstRound = await fetch(`${baseUrl}/api/meetings/${fsId}/votes/${fsRcVoteId}/rounds/1`, { headers: { Cookie: fsOwnerCookie } });
  assert.deepEqual((await firstRound.json()).records.map(r => r.name), ['甲国', '乙国']);

  const fsHtml = await (await fetch(`${baseUrl}/api/meetings/${fsId}/record/meeting.html`, { headers: { Cookie: fsOwnerCookie } })).text();
  assert.match(fsHtml, /出席并投票/);
  assert.match(fsHtml, /按出席席位过半数/);
  assert.match(fsHtml, /按出席席位三分之二/);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${fsId}`, { method: 'DELETE', headers: { Origin: origin, Cookie: fsOwnerCookie } })).status, 204);

  // 11. 恢复密钥轮换与 5 分钟重试窗 + 永久删除整场会议
  const recoverAttempt = 'R'.repeat(43);
  const recoverRes = await jsonPost(`/api/meetings/${meetingId}/recover`, { recoveryKey, attempt: recoverAttempt });
  assert.equal(recoverRes.status, 200);
  const newOwnerCookie = extractGrantCookie(recoverRes);
  const recovered = await recoverRes.json();
  const recoverRetry = await jsonPost(`/api/meetings/${meetingId}/recover`, { recoveryKey, attempt: recoverAttempt });
  assert.equal(recoverRetry.status, 200);
  assert.equal((await recoverRetry.json()).recoveryKey, recovered.recoveryKey);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: ownerCookie } })).status, 401);

  const delRes = await fetch(`${baseUrl}/api/meetings/${meetingId}`, {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: newOwnerCookie },
  });
  assert.equal(delRes.status, 204);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: newOwnerCookie } })).status, 401);

  console.log(`PASS Shared API Contract [${label}] (11/11 contract groups verified).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node common/contract/cloud-api.contract.mjs <baseUrl>');
    process.exit(1);
  }
  await runCloudApiContractTests(target);
}
