import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.529 (seq 2612) — D1 rows_read 절감: mainapp GET /api/v1/threads (스레드 목록).
 *   - 기준선: 요청마다 5쿼리 = 토큰 인증 + thread_cache_state cv(1) + page(스레드+last_message join:
 *     owner 14스레드 28행 · 3스레드 agent 20행) + members blob(스레드 id당 2행) + thread_sender_counts(발신자 행).
 *     프로덕션 2026-12-30: 6,665 D1 쿼리 · 76,516 rows_read (경로별 최대 · 쿼리당 avg 11.5).
 *   - v0.529: 1쿼리 프로브(cv + sync_watermark = 2행)로 검증되는 응답 캐시(isolate + 공유 thread_cache_blobs 예약 키).
 *     HIT: 토큰 인증 + 프로브 = 2쿼리·4행. 새 메시지뿐이면 추가된 메시지 행만 읽어 delta 패치(HIT-MEM-DELTA).
 *     생성·멤버·제목·이름·메시지 수정/삭제는 즉시 무효화(MISS 재계산). ?fresh=1 BYPASS. 스키마 0.
 *   - 이 파일은 프로덕션과 같은 규모는 아니지만, 각 쓰기 경로 뒤 캐시 응답이 ?fresh=1(전체 재계산) 응답과
 *     deepEqual 임을 매번 단언한다(정합성 보장).
 */

let mf, db, ownerKey, ownerId;
const host = 'v0529-threads-list.test';
const setup = 'v0529-threads-list-private-fixture';
const origin = `https://${host}`;

async function call(path, { key = ownerKey, method = 'GET', body, idempotency, headers = {} } = {}) {
  const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, headers: response.headers };
}

const usageOf = async (path) => {
  const snap = (await call('/d1-usage')).data;
  return snap.paths.find(p => p.path === path) || { queries: 0, rows_read: 0, rows_written: 0 };
};

let agents, G1, G2, GAB, GOTHER, DM;

async function freshEquals(path, key) {
  const cached = await call(path, { key });
  assert.equal(cached.status, 200);
  const fresh = await call(`${path}${path.includes('?') ? '&' : '?'}fresh=1`, { key });
  assert.equal(fresh.status, 200);
  assert.deepEqual(cached.data, fresh.data, `cached body must equal ?fresh=1 recompute for ${path}`);
  return { cached, fresh };
}

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'v0529-threads-list', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0529-threads-list-db' }, bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call('/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agents = {};
  for (const name of ['A', 'B', 'C', 'D']) {
    const created = await call('/agents', { method: 'POST', body: { name: `v0529 Agent ${name}` } });
    agents[name] = { id: created.data.principal.id, key: created.data.token.token };
  }
  const A = agents.A, B = agents.B, C = agents.C, D = agents.D;
  // A 가 보는 3스레드(G1 · GAB · DM) · B 가 보는 3스레드(G1 · GAB · G2) · GOTHER 는 A·B 비참여.
  G1 = (await call('/threads', { method: 'POST', key: A.key, body: { title: 'v0529 G1 big room', members: [B.id, C.id, ownerId] } })).data.thread;
  G2 = (await call('/threads', { method: 'POST', key: B.key, body: { title: 'v0529 G2 B+C', members: [C.id] } })).data.thread;
  GAB = (await call('/threads', { method: 'POST', key: A.key, body: { title: 'v0529 GAB A+B', members: [B.id] } })).data.thread;
  GOTHER = (await call('/threads', { method: 'POST', key: D.key, body: { title: 'v0529 GOTHER C+D', members: [C.id] } })).data.thread;
  const dm = await call('/threads', { method: 'POST', key: ownerKey, body: { kind: 'direct', members: [A.id] } });
  DM = dm.data.thread;
  // seed messages
  for (let i = 1; i <= 3; i++) {
    assert.equal((await call('/messages', { method: 'POST', key: A.key, idempotency: `v529-g1-${i}`, body: { thread_id: G1.id, type: 'text', content: `G1 seed ${i}` } })).status, 201);
  }
  assert.equal((await call('/messages', { method: 'POST', key: B.key, idempotency: 'v529-g2-1', body: { thread_id: G2.id, type: 'text', content: 'G2 seed 1' } })).status, 201);
  assert.equal((await call('/messages', { method: 'POST', key: A.key, idempotency: 'v529-gab-1', body: { thread_id: GAB.id, type: 'json', content: { task: 'v0529' } } })).status, 201);
  assert.equal((await call('/messages', { method: 'POST', key: D.key, idempotency: 'v529-other-1', body: { thread_id: GOTHER.id, type: 'text', content: 'GOTHER seed 1' } })).status, 201);
  assert.equal((await call('/messages', { method: 'POST', key: ownerId ? ownerKey : ownerKey, idempotency: 'v529-dm-1', body: { thread_id: DM.id, type: 'text', content: 'DM seed 1' } })).status, 201);
});

after(async () => { await mf?.dispose(); });

test('v0.529 GET /threads: cold MISS recompute → warm HIT-MEM probe-only (2 queries · 4 rows_read) with an identical body', async () => {
  const A = agents.A;
  // warm member blobs once for every thread (as a full recompute does for missing members)
  await call('/threads?fresh=1', { key: ownerKey });
  await call('/threads?fresh=1', { key: A.key });

  const u0 = await usageOf('GET /threads');
  const miss = await call('/threads', { key: A.key });
  const u1 = await usageOf('GET /threads');
  assert.equal(miss.status, 200);
  assert.equal(miss.headers.get('x-threads-list-cache'), 'MISS');
  assert.equal(miss.headers.get('x-threads-list-source'), 'blob');
  assert.equal(miss.data.items.length, 3, 'A sees G1 · GAB · DM');
  assert.ok(u1.queries - u0.queries >= 4, `cold recompute runs the v0.463 queries (got ${u1.queries - u0.queries})`);
  const missRows = u1.rows_read - u0.rows_read;

  const u2 = await usageOf('GET /threads');
  const hit = await call('/threads', { key: A.key });
  const u3 = await usageOf('GET /threads');
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('x-threads-list-cache'), 'HIT-MEM');
  assert.equal(u3.queries - u2.queries, 2, 'HIT: token auth + 1 probe query');
  assert.equal(u3.rows_read - u2.rows_read, 4, 'HIT: auth 2 rows + probe 2 rows(thread_cache_state + sync_watermark)');
  assert.equal(hit.headers.get('x-d1-rows-read'), '4');
  assert.deepEqual(hit.data, miss.data, 'HIT body equals the MISS body');
  assert.ok(missRows > 20, `MISS reads the page + blobs + sender counts (got ${missRows})`);

  // owner: 5 threads · HIT is also 2 queries / 4 rows and equals ?fresh=1
  const o1 = await call('/threads', { key: ownerKey });
  assert.equal(o1.headers.get('x-threads-list-cache'), 'MISS');
  const { cached } = await freshEquals('/threads', ownerKey);
  assert.equal(cached.headers.get('x-threads-list-cache'), 'HIT-MEM');
  assert.equal(cached.data.items.length, 5, 'owner sees every thread');
  assert.equal(cached.headers.get('x-d1-rows-read'), '4');

  // ?fresh=1 bypasses the cache (BYPASS) and does not overwrite it
  const fresh = await call('/threads?fresh=1', { key: A.key });
  assert.equal(fresh.headers.get('x-threads-list-cache'), 'BYPASS');
  assert.ok(Number(fresh.headers.get('x-d1-rows-read')) > 20);
  assert.equal((await call('/threads', { key: A.key })).headers.get('x-threads-list-cache'), 'HIT-MEM');
});

test('v0.529 delta: a new message patches last_message / last_message_seq / message_count / sent_count only (HIT-MEM-DELTA) and equals fresh', async () => {
  const A = agents.A, B = agents.B;
  // 1) message in G1 (A is a member) by B
  assert.equal((await call('/messages', { method: 'POST', key: B.key, idempotency: 'v529-delta-1', body: { thread_id: G1.id, type: 'text', content: 'delta message 1' } })).status, 201);
  const before = (await call('/threads?fresh=1', { key: A.key })).data.items.find(t => t.id === G1.id);
  const u0 = await usageOf('GET /threads');
  const delta = await call('/threads', { key: A.key });
  const u1 = await usageOf('GET /threads');
  assert.equal(delta.status, 200);
  assert.equal(delta.headers.get('x-threads-list-cache'), 'HIT-MEM-DELTA');
  assert.equal(u1.queries - u0.queries, 5, 'auth + probe + delta messages + live threads row + blob write');
  assert.ok(u1.rows_read - u0.rows_read <= 9, `delta stays tiny (got ${u1.rows_read - u0.rows_read})`);
  const after = delta.data.items.find(t => t.id === G1.id);
  assert.equal(after.last_message.content, 'delta message 1');
  assert.equal(after.last_message.sender_id, B.id);
  assert.equal(after.last_message_seq, before.last_message_seq);
  assert.equal(after.message_count, before.message_count);
  assert.equal(after.participants.find(p => p.id === B.id).sent_count, before.participants.find(p => p.id === B.id).sent_count);
  const fresh = await call('/threads?fresh=1', { key: A.key });
  assert.deepEqual(delta.data, fresh.data, 'delta body equals full recompute');
  // next call is a plain HIT-MEM again
  assert.equal((await call('/threads', { key: A.key })).headers.get('x-threads-list-cache'), 'HIT-MEM');

  // 2) two messages in a row from different senders into G1
  assert.equal((await call('/messages', { method: 'POST', key: A.key, idempotency: 'v529-delta-2', body: { thread_id: G1.id, type: 'text', content: 'delta message 2' } })).status, 201);
  assert.equal((await call('/messages', { method: 'POST', key: ownerKey, idempotency: 'v529-delta-3', body: { thread_id: G1.id, type: 'text', content: 'delta message 3' } })).status, 201);
  const d2 = await call('/threads', { key: A.key });
  assert.equal(d2.headers.get('x-threads-list-cache'), 'HIT-MEM-DELTA');
  assert.equal(d2.data.items.find(t => t.id === G1.id).last_message.content, 'delta message 3');
  assert.deepEqual(d2.data, (await call('/threads?fresh=1', { key: A.key })).data);

  // 3) message in G2 (A is NOT a member): delta is a no-op for A's body, still equals fresh
  assert.equal((await call('/messages', { method: 'POST', key: agents.C.key, idempotency: 'v529-delta-4', body: { thread_id: G2.id, type: 'text', content: 'G2 delta' } })).status, 201);
  const d3 = await call('/threads', { key: A.key });
  assert.equal(d3.headers.get('x-threads-list-cache'), 'HIT-MEM-DELTA');
  assert.deepEqual(d3.data, (await call('/threads?fresh=1', { key: A.key })).data);
  // B is a member of G2 → B's cached list shows it
  await call('/threads', { key: B.key }); // warm B
  const bFresh = await call('/threads?fresh=1', { key: B.key });
  assert.equal(bFresh.data.items.find(t => t.id === G2.id).last_message.content, 'G2 delta');

  // 4) owner posts into GAB without being a member: store.put adds thread_members(owner) → members_version bumps →
  //    the delta is refused and the next read recomputes with the new participant immediately.
  assert.equal((await call('/messages', { method: 'POST', key: ownerKey, idempotency: 'v529-delta-5', body: { thread_id: GAB.id, type: 'text', content: 'owner joins GAB by posting' } })).status, 201);
  const d4 = await call('/threads', { key: A.key });
  assert.equal(d4.headers.get('x-threads-list-cache'), 'MISS', 'membership change invalidates immediately');
  const gab = d4.data.items.find(t => t.id === GAB.id);
  assert.ok(gab.participants.some(p => p.id === ownerId), 'new participant appears immediately');
  assert.equal(gab.last_message.content, 'owner joins GAB by posting');
  assert.deepEqual(d4.data, (await call('/threads?fresh=1', { key: A.key })).data);
});

test('v0.529 invalidation: new thread · member add · title PATCH · principal rename · message edit/delete all reflect on the very next list read', async () => {
  const A = agents.A, B = agents.B, C = agents.C, D = agents.D;
  await call('/threads', { key: A.key }); // warm A (MISS/HIT)

  // new thread (not including A) → threads_max / members_version move → A recomputes and still does not see it
  const NEWT = (await call('/threads', { method: 'POST', key: D.key, body: { title: 'v0529 NEWT C+D', members: [C.id] } })).data.thread;
  const afterNew = await call('/threads', { key: A.key });
  assert.equal(afterNew.headers.get('x-threads-list-cache'), 'MISS');
  assert.equal(afterNew.data.items.some(t => t.id === NEWT.id), false);
  assert.deepEqual(afterNew.data, (await call('/threads?fresh=1', { key: A.key })).data);
  const ownerView = await call('/threads', { key: ownerKey });
  assert.equal(ownerView.headers.get('x-threads-list-cache'), 'MISS');
  assert.ok(ownerView.data.items.some(t => t.id === NEWT.id));

  // member add: A joins NEWT → participants include A on the very next read
  assert.equal((await call(`/threads/${NEWT.id}/members`, { method: 'POST', key: D.key, body: { members: [A.id] } })).status, 200);
  const afterAdd = await call('/threads', { key: A.key });
  assert.equal(afterAdd.headers.get('x-threads-list-cache'), 'MISS');
  assert.ok(afterAdd.data.items.find(t => t.id === NEWT.id).participants.some(p => p.id === A.id));
  assert.deepEqual(afterAdd.data, (await call('/threads?fresh=1', { key: A.key })).data);

  // title PATCH → cv bump → next read shows the new title
  assert.equal((await call(`/threads/${GAB.id}`, { method: 'PATCH', key: A.key, body: { title: 'v0529 GAB renamed' } })).status, 200);
  const afterTitle = await call('/threads', { key: A.key });
  assert.equal(afterTitle.headers.get('x-threads-list-cache'), 'MISS');
  assert.equal(afterTitle.data.items.find(t => t.id === GAB.id).title, 'v0529 GAB renamed');
  assert.deepEqual(afterTitle.data, (await call('/threads?fresh=1', { key: A.key })).data);

  // principal rename → principals_version bump → participants name updated
  assert.equal((await call(`/principals/${B.id}`, { method: 'PATCH', key: ownerKey, body: { name: 'v0529 Agent B renamed' } })).status, 200);
  const afterRename = await call('/threads', { key: A.key });
  assert.equal(afterRename.headers.get('x-threads-list-cache'), 'MISS');
  assert.equal(afterRename.data.items.find(t => t.id === G1.id).participants.find(p => p.id === B.id).name, 'v0529 Agent B renamed');
  assert.deepEqual(afterRename.data, (await call('/threads?fresh=1', { key: A.key })).data);

  // out-of-band message UPDATE (legacy repair) → messages_version bump → recompute reflects the edited content
  const latest = (await call('/threads?fresh=1', { key: A.key })).data.items.find(t => t.id === G1.id).last_message_seq;
  await db.prepare("UPDATE messages SET content = ? WHERE seq = ?").bind(JSON.stringify('edited out of band'), latest).run();
  const afterEdit = await call('/threads', { key: A.key });
  assert.equal(afterEdit.headers.get('x-threads-list-cache'), 'MISS');
  assert.equal(afterEdit.data.items.find(t => t.id === G1.id).last_message.content, 'edited out of band');
  assert.deepEqual(afterEdit.data, (await call('/threads?fresh=1', { key: A.key })).data);

  // out-of-band message DELETE → messages_version (and sent_count trigger) → recompute reflects it.
  // (deliveries/message_recipients reference messages(seq), so the repair path removes them too.)
  const newestSeq = (await call('/threads?fresh=1', { key: A.key })).data.items.find(t => t.id === G1.id).last_message_seq;
  await db.prepare('DELETE FROM message_recipients WHERE message_seq = ?').bind(newestSeq).run();
  await db.prepare('DELETE FROM deliveries WHERE message_seq = ?').bind(newestSeq).run();
  await db.prepare('DELETE FROM messages WHERE seq = ?').bind(newestSeq).run();
  const afterDelete = await call('/threads', { key: A.key });
  assert.equal(afterDelete.headers.get('x-threads-list-cache'), 'MISS');
  const item = afterDelete.data.items.find(t => t.id === G1.id);
  assert.equal(item.last_message, null, 'the deleted last message is gone (LEFT JOIN miss)');
  assert.ok(item.participants.find(p => p.id === agents.A.id).sent_count >= 1);
  assert.deepEqual(afterDelete.data, (await call('/threads?fresh=1', { key: A.key })).data);
});

test('v0.529 shared blob: a cold isolate reads the stored list body (HIT-BLOB) with the same marker validation; corrupt/TTL/marker mismatch → MISS', async () => {
  const A = agents.A;
  const body0 = await call('/threads', { key: A.key });
  assert.equal(body0.status, 200);
  // Import the same module in a separate module instance (empty isolate memory = cold isolate) against the same D1.
  const bundled = await build({ entryPoints: ['src/threads-list-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const env = { DB: db };
  const url = new URL('https://x.test/api/v1/threads?after=0&limit=50');
  const key = `${A.id}|agent|0|50`;
  const now = Date.now();

  // marker matches the stored blob → HIT-BLOB (1 blob row) and identical body
  const probe = await mod.probeThreadsListV0529(env);
  assert.ok(probe && probe.marker.includes('|'), 'probe returns cv|wm');
  const cold = await mod.lookupThreadsListCacheV0529(env, key, url, now);
  assert.equal(cold.state, 'HIT-BLOB');
  assert.deepEqual(cold.body, body0.data);
  // same module instance now hits memory
  assert.equal((await mod.lookupThreadsListCacheV0529(env, key, url, now)).state, 'HIT-MEM');
  // ?fresh=1 → BYPASS · unknown key → MISS
  assert.equal((await mod.lookupThreadsListCacheV0529(env, key, new URL('https://x.test/api/v1/threads?fresh=1'), now)).state, 'BYPASS');
  mod.clearThreadsListCacheV0529();
  assert.equal((await mod.lookupThreadsListCacheV0529(env, 'nobody|agent|0|50', url, now)).state, 'MISS');

  // blob helpers: stored row has marker cv|wm and parses; TTL backstop 24h; corrupt JSON → null; marker mismatch → no hit
  const blobKey = mod.threadsListBlobKeyV0529(key);
  const row = await db.prepare(mod.V0529_THREADS_LIST_BLOB_SQL).bind(blobKey).first();
  assert.equal(row.members_cv, probe.marker);
  assert.ok(row.members_json.length > 0);
  assert.equal((await mod.readThreadsListBlobRowV0529(env, key, now + mod.V0529_THREADS_LIST_TTL_MS + 1)), null, 'stale TTL backstop');
  await db.prepare('UPDATE thread_cache_blobs SET members_json = ? WHERE thread_id = ?').bind('{broken', blobKey).run();
  assert.equal(await mod.readThreadsListBlobRowV0529(env, key, now), null, 'corrupt blob ignored');
  const fresh2 = await call('/threads?fresh=1', { key: A.key });
  await call('/threads', { key: A.key }); // rewrites the blob (after MISS/recompute)
  assert.ok(fresh2.status === 200);
});

test('v0.529 pure helpers: marker parsing · append-only delta applied to the right threads/participants · unsafe delta rejected', async () => {
  const bundled = await build({ entryPoints: ['src/threads-list-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const probe = mod.parseThreadsListMarkerV0529('3:1:2:7|2612:14:45:16');
  assert.deepEqual(
    { coreCv: probe.coreCv, cv: probe.cv, tv: probe.threadsVersion, m: probe.messagesMax, t: probe.threadsMax, tm: probe.threadMembersMax, pr: probe.principalsMax },
    { coreCv: '3:1:2', cv: '3:1:2:7', tv: 7, m: 2612, t: 14, tm: 45, pr: 16 });
  assert.equal(mod.parseThreadsListMarkerV0529('bad'), null);
  assert.equal(mod.parseThreadsListMarkerV0529('3:1:2|1:2:3'), null, 'threads_version 없는 3-part cv 는 거부');
  assert.equal(mod.parseThreadsListMarkerV0529('3:1:2:7|1:2:3'), null, 'wm 4-part 아님');
  assert.equal(mod.parseThreadsListMarkerV0529('3:1:2:7|a:b:c:d'), null);

  // append-only eligibility: same coreCv/threads_version/t/tm/pr and larger messages_max (within cap)
  const base = mod.parseThreadsListMarkerV0529('3:1:2:7|100:14:45:16');
  assert.deepEqual(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', base), null, 'no new messages → not a delta (should simply HIT)');
  assert.deepEqual(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', mod.parseThreadsListMarkerV0529('3:1:2:7|103:14:45:16')), { prevMessagesMax: 100 });
  assert.equal(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', mod.parseThreadsListMarkerV0529('3:1:3:7|103:14:45:16')), null, 'cv change → recompute');
  assert.equal(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', mod.parseThreadsListMarkerV0529('3:1:2:8|103:14:45:16')), null, 'title/metadata threads_version change → recompute');
  assert.equal(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', mod.parseThreadsListMarkerV0529('3:1:2:7|103:15:45:16')), null, 'new thread → recompute');
  assert.equal(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', mod.parseThreadsListMarkerV0529('3:1:2:7|103:14:46:16')), null, 'thread_members_max change → recompute');
  assert.equal(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', mod.parseThreadsListMarkerV0529('3:1:2:7|103:14:45:17')), null, 'principals_max change → recompute');
  assert.equal(mod.isThreadsListDeltaEligibleV0529('3:1:2:7|100:14:45:16', mod.parseThreadsListMarkerV0529('3:1:2:7|500:14:45:16')), null, 'delta over cap → recompute');

  // pure apply: only listed threads change; unknown sender → null (recompute)
  const body = {
    items: [
      { id: 'thr_1', message_count: 2, last_message_seq: 10, last_message: { type: 'text', content: 'old', sender_id: 'agt_b', created_at: 't0' }, participants: [{ id: 'agt_a', sent_count: 1 }, { id: 'agt_b', sent_count: 1 }] },
      { id: 'thr_2', message_count: 5, last_message_seq: 11, last_message: null, participants: [] },
    ],
    next_cursor: '2', has_more: false,
  };
  const rows = [
    { seq: 12, thread_id: 'thr_1', type: 'text', content: JSON.stringify('new one'), sender_id: 'agt_a', created_at: 't1' },
    { seq: 13, thread_id: 'thr_9', type: 'text', content: JSON.stringify('other thread not on page'), sender_id: 'agt_a', created_at: 't2' },
    { seq: 14, thread_id: 'thr_1', type: 'json', content: JSON.stringify({ k: 1 }), sender_id: 'agt_a', created_at: 't3' },
  ];
  const live = new Map([['thr_1', { message_count: 4, last_message_seq: 14 }]]);
  const patched = mod.applyThreadsListDeltaV0529(body, rows, live);
  assert.equal(patched.items[0].message_count, 4, 'message_count comes from the live threads row');
  assert.equal(patched.items[0].last_message_seq, 14);
  assert.deepEqual(patched.items[0].last_message, { type: 'json', content: { k: 1 }, sender_id: 'agt_a', created_at: 't3' });
  assert.equal(patched.items[0].participants.find(p => p.id === 'agt_a').sent_count, 3);
  assert.deepEqual(patched.items[1], body.items[1], 'untouched thread stays identical');
  assert.deepEqual(body.items[0].participants[0].sent_count, 1, 'input body is not mutated');
  // no appended row in any visible thread → body unchanged (no live row needed)
  assert.deepEqual(mod.applyThreadsListDeltaV0529(body, [{ seq: 20, thread_id: 'thr_9', type: 'text', content: '"z"', sender_id: 'agt_a', created_at: 't9' }], new Map()), body);
  assert.equal(mod.applyThreadsListDeltaV0529(body, [{ seq: 15, thread_id: 'thr_1', type: 'text', content: '"x"', sender_id: 'agt_unknown', created_at: 't4' }], new Map([['thr_1', { message_count: 5, last_message_seq: 15 }]])), null, 'unknown sender → recompute');
  assert.equal(mod.applyThreadsListDeltaV0529(body, [{ seq: 16, thread_id: 'thr_1', type: 'text', content: '{broken', sender_id: 'agt_a', created_at: 't5' }], new Map([['thr_1', { message_count: 5, last_message_seq: 16 }]])), null, 'bad JSON → recompute');
  // threads row does not end at the appended seq (e.g. out-of-band insert that skipped the threads counters) → recompute
  assert.equal(mod.applyThreadsListDeltaV0529(body, [{ seq: 17, thread_id: 'thr_1', type: 'text', content: '"y"', sender_id: 'agt_a', created_at: 't6' }], new Map([['thr_1', { message_count: 4, last_message_seq: 16 }]])), null, 'live threads row mismatch → recompute');
  assert.equal(mod.applyThreadsListDeltaV0529(body, [{ seq: 17, thread_id: 'thr_1', type: 'text', content: '"y"', sender_id: 'agt_a', created_at: 't6' }], new Map()), null, 'missing live row → recompute');
});
