import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.487 (seq 2039) — thread_cache_blobs tail-window (last 50 seqs) TTL 10m → 24h.
 * The 10-minute backstop expired the shared tail window every 10 minutes while the exact live
 * marker `${cv}|${last_message_seq}:${message_count}` was unchanged, so the minute-by-minute
 * tail-window poller (?after=last_message_seq-40&limit=50) re-read the 50-message tail from D1
 * (store.listThread, 50 rows) every ~10 minutes and lost its delta candidate.
 * Validity is still decided by the exact live marker; the TTL is only a safety backstop.
 * No schema change. */

let mf, db, ownerKey, ownerId, agentA;
const setup = 'v0487-tailttl-private-fixture';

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
  return { status: response.status, data: await response.json(), headers: response.headers };
}

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'v0487-tailttl', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0487-tailttl-db' },
    bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call('v0487-tailttl.test', '/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call('v0487-tailttl.test', '/agents', { method: 'POST', body: { name: 'v0487 Agent A' } })).data;
});
after(async () => { await mf?.dispose(); });

test('v0.487 tail window TTL constant is 24h (was 10m)', async () => {
  const bundled = await build({ entryPoints: ['src/thread-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const tc = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  assert.equal(tc.THREAD_TAIL_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(tc.V0487_TAIL_WINDOW_TTL_MS, 24 * 60 * 60 * 1000);
});

test('v0.487 tail window blob stays a 1-row hit past the old 10m TTL (90m) and re-reads only after 24h; new message still invalidates', async () => {
  const aKey = agentA.token.token;
  const thread = (await call('v0487-tailttl.test', '/threads', { method: 'POST', key: aKey, body: { title: 'v0.487 tail ttl fixture', members: [ownerId] } })).data.thread;
  const post = (idem, content) => call('v0487-tailttl.test', '/messages', { method: 'POST', key: aKey, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  let lastSeq = 0;
  for (let i = 1; i <= 5; i++) { const r = await post(`v487t-seed-${i}`, `tail ttl seed ${i}`); assert.equal(r.status, 201); lastSeq = r.data.message.seq; }
  // after=0 with a 5-message thread: tailAfter = max(0, lastSeq-50) = 0 → tail-window cursor (limit 50).
  const tailUrl = `/threads/${thread.id}?after=0&limit=50`;

  // 1. First isolate reads the tail from D1 (listThread) and writes the shared tail blob.
  const t1 = await call('ttl-iso-a.test', tailUrl, { key: aKey });
  assert.equal(t1.status, 200);
  assert.equal(t1.headers.get('x-thread-cache-tail'), '1');
  assert.equal(t1.data.items.length, 5);
  const blob = await db.prepare('SELECT tail_marker, tail_saved_at, tail_json FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.ok(blob?.tail_marker && blob.tail_saved_at > 0, 'tail blob stored in D1');

  // 2. A fresh origin (no isolate/page/tail cache) serves the tail from the D1 blob: auth+probe+blob rows.
  const t2 = await call('ttl-iso-b.test', tailUrl, { key: aKey });
  assert.equal(t2.status, 200);
  assert.equal(t2.headers.get('x-thread-cache-tail'), '1');
  assert.equal(t2.headers.get('x-cache'), 'HIT');
  const hitRows = Number(t2.headers.get('x-d1-rows-read'));
  assert.ok(hitRows <= 6, `tail-blob hit stays at auth+probe+blob rows (got ${hitRows})`);
  assert.deepEqual(t2.data, t1.data);

  // 3. Backdate the tail blob past the old 10m TTL (90 minutes) → still a blob hit under the 24h TTL.
  await db.prepare('UPDATE thread_cache_blobs SET tail_saved_at = ? WHERE thread_id = ?').bind(Date.now() - 90 * 60 * 1000, thread.id).run();
  const t3 = await call('ttl-iso-c.test', tailUrl, { key: aKey });
  assert.equal(t3.status, 200);
  assert.equal(t3.headers.get('x-cache'), 'HIT', '90m-old tail blob is still served (old 10m TTL expired it)');
  assert.equal(t3.headers.get('x-thread-cache-tail'), '1');
  const t3Rows = Number(t3.headers.get('x-d1-rows-read'));
  assert.ok(t3Rows <= 6, `90m-old tail blob is one row read, not a 50-message tail re-read (got ${t3Rows})`);
  assert.deepEqual(t3.data, t2.data);

  // 4. Past the new 24h TTL the blob is ignored and the tail is re-read from D1 (backstop).
  await db.prepare('UPDATE thread_cache_blobs SET tail_saved_at = ? WHERE thread_id = ?').bind(Date.now() - 25 * 60 * 60 * 1000, thread.id).run();
  const t4 = await call('ttl-iso-d.test', tailUrl, { key: aKey });
  assert.equal(t4.status, 200);
  assert.ok(Number(t4.headers.get('x-d1-rows-read')) > hitRows, 'beyond 24h the tail blob is a miss and D1 is re-read');
  assert.equal(t4.headers.get('x-thread-cache-tail'), '1');
  assert.deepEqual(t4.data.items, t2.data.items);

  // 5. Marker invalidation is unchanged: a new message changes the live marker → fresh tail immediately.
  const added = await post('v487t-new-1', 'tail ttl new message');
  assert.equal(added.status, 201);
  const t5 = await call('ttl-iso-e.test', tailUrl, { key: aKey });
  assert.equal(t5.status, 200);
  assert.equal(t5.data.items.at(-1).id, added.data.message.id, 'new message is served (marker mismatch)');
  assert.equal(t5.data.items.length, 6);
});
