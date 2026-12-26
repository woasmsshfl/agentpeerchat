import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.489 (seq 2046) — thread members blob TTL 1h → 24h + POST /messages reuses the cv-validated members blob.
 * The shared members list (thread_cache_blobs.members_json · thread_cache_blobs.members_saved_at) is served
 * only while the live cv probe (`principals_version:members_version:messages_version`) matches; member
 * add/remove bumps members_version and a principal change bumps principals_version, so the TTL is only a
 * storage/safety backstop. The 1h backstop expired the blob while cv was unchanged (`0:0:0`), so the first
 * request past the hour re-read the whole thread_members JOIN (36 rows on the main thread · 04:09Z/05:09Z
 * exactly 1h apart · 06:10~06:11Z 8×36 after the 05:09Z save). POST /messages also ran that JOIN on every
 * post (06:10Z 6×36 = 216 rows); it now reads the same blob (cv probe 1 row + blob 1 row) and falls back to
 * the live JOIN (and rewrites the blob) only when the blob is missing/stale. No schema change. */

let mf, db, ownerKey, ownerId, agentA, agentB;
const setup = 'v0489-membersblob-private-fixture';

async function call(host, path, { key = ownerKey, method = 'GET', body, idempotency } = {}) {
  const response = await mf.dispatchFetch(`https://${host}/api/v1${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, headers: response.headers };
}

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'v0489-membersblob', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0489-membersblob-db' },
    bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call('v0489-membersblob.test', '/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call('v0489-membersblob.test', '/agents', { method: 'POST', body: { name: 'v0489 Agent A' } })).data;
  agentB = (await call('v0489-membersblob.test', '/agents', { method: 'POST', body: { name: 'v0489 Agent B' } })).data;
});
after(async () => { await mf?.dispose(); });

test('v0.489 thread members TTL constant is 24h (was 1h)', async () => {
  const bundled = await build({ entryPoints: ['src/thread-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const tc = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  assert.equal(tc.THREAD_MEMBERS_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(tc.V0489_THREAD_MEMBERS_TTL_MS, 24 * 60 * 60 * 1000);
});

test('v0.489 POST /messages reuses the cv-validated members blob (2 rows instead of the thread_members JOIN) and the blob survives past the old 1h TTL', async () => {
  const aKey = agentA.token.token;
  const thread = (await call('v0489-membersblob.test', '/threads', { method: 'POST', key: aKey, body: { title: 'v0.489 members blob fixture', members: [agentB.principal.id, ownerId] } })).data.thread;
  assert.equal(thread.members.length, 3);
  const post = (host, key, idem, content) => call(host, '/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });

  // 1. No blob yet (fresh thread): the first post falls back to the live thread_members JOIN and stores the blob.
  const p1 = await post('v0489-iso-a.test', aKey, 'v0489-post-1', 'members blob seed 1');
  assert.equal(p1.status, 201);
  const firstRows = Number(p1.headers.get('x-d1-rows-read'));
  assert.ok(firstRows > 0, 'first post reports X-D1-Rows-Read');
  const blob = await db.prepare('SELECT members_cv, members_saved_at, members_json FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.ok(blob?.members_json && blob.members_saved_at > 0, 'members blob stored in D1 after the fallback JOIN');
  assert.equal(JSON.parse(blob.members_json).length, 3);

  // 2. Another fresh origin (no isolate memory cache) posts: the members blob (1 row) replaces the 3-member JOIN.
  const p2 = await post('v0489-iso-b.test', aKey, 'v0489-post-2', 'members blob hit 2');
  assert.equal(p2.status, 201);
  const hitRows = Number(p2.headers.get('x-d1-rows-read'));
  assert.ok(hitRows < firstRows, `blob hit post reads fewer rows than the fallback JOIN post (hit ${hitRows} < first ${firstRows})`);

  // 3. Backdate the blob past the old 1h TTL (90 minutes) → still a blob hit under the 24h TTL.
  const agedAt = Date.now() - 90 * 60 * 1000;
  await db.prepare('UPDATE thread_cache_blobs SET members_saved_at = ? WHERE thread_id = ?').bind(agedAt, thread.id).run();
  const p3 = await post('v0489-iso-c.test', aKey, 'v0489-post-3', 'members blob aged 90m');
  assert.equal(p3.status, 201);
  assert.equal(Number(p3.headers.get('x-d1-rows-read')), hitRows, '90m-old members blob is still a 2-row hit (old 1h TTL expired it → JOIN again)');
  const aged = await db.prepare('SELECT members_saved_at FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.equal(aged.members_saved_at, agedAt, 'blob hit does not rewrite the blob');
  // GET /threads/:id reads the same aged blob as a members hit too (no thread_members JOIN).
  const g1 = await call('v0489-iso-d.test', `/threads/${thread.id}?after=0&limit=50`, { key: aKey });
  assert.equal(g1.status, 200);
  assert.match(String(g1.headers.get('x-thread-cache')), /m=hit/);

  // 4. Past the new 24h TTL the blob is ignored → live JOIN fallback (backstop) and the blob is rewritten.
  await db.prepare('UPDATE thread_cache_blobs SET members_saved_at = ? WHERE thread_id = ?').bind(Date.now() - 25 * 60 * 60 * 1000, thread.id).run();
  const p4 = await post('v0489-iso-e.test', aKey, 'v0489-post-4', 'members blob aged 25h');
  assert.equal(p4.status, 201);
  assert.ok(Number(p4.headers.get('x-d1-rows-read')) > hitRows, 'beyond 24h the members blob is a miss and the JOIN is re-read');
  const rewritten = await db.prepare('SELECT members_saved_at FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.ok(rewritten.members_saved_at > Date.now() - 60 * 1000, 'miss rewrites the members blob with the new save time');

  // 5. cv invalidation is unchanged: adding a member bumps members_version → the blob is ignored at once.
  const agentC = (await call('v0489-membersblob.test', '/agents', { method: 'POST', body: { name: 'v0489 Agent C' } })).data;
  const added = await call('v0489-membersblob.test', `/threads/${thread.id}/members`, { method: 'POST', key: aKey, body: { members: [agentC.principal.id] } });
  assert.equal(added.status, 200);
  const cv = await db.prepare('SELECT principals_version || \':\' || members_version || \':\' || messages_version AS cv FROM thread_cache_state WHERE id = 1').first();
  assert.notEqual(cv.cv, blob.members_cv, 'member add bumped the live cv');
  const p5 = await post('v0489-iso-f.test', aKey, 'v0489-post-5', 'members blob after add');
  assert.equal(p5.status, 201);
  const delivered = await db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE message_seq = ? AND recipient_id = ?').bind(p5.data.message.seq, agentC.principal.id).first();
  assert.equal(delivered.n, 1, 'new member receives the message (cv mismatch → live JOIN, not the stale blob)');
  const afterAdd = await db.prepare('SELECT members_cv, members_json FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.equal(afterAdd.members_cv, cv.cv, 'blob rewritten under the new cv');
  assert.equal(JSON.parse(afterAdd.members_json).length, 4);
});
