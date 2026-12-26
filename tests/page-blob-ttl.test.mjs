import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.482 (seq 2014) — thread_page_blobs (immutable full-history page blobs) TTL 1h → 24h.
 * The 1h backstop expired every immutable page once an hour while the cv still matched, so a
 * full-history paging caller (CLI `thread`, after=0,100,… limit=100) re-read ~101 message rows
 * per page from D1 hourly. Validity is still decided by the live cv probe; the TTL is only a
 * safety backstop. No schema change. */

let mf, db, ownerKey, ownerId, agentA;
const origin = 'https://v0482-pageblob.test';
const setup = 'v0482-pageblob-private-fixture';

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
    name: 'v0482-pageblob', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0482-pageblob-db' },
    bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call('v0482-pageblob.test', '/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call('v0482-pageblob.test', '/agents', { method: 'POST', body: { name: 'v0482 Agent A' } })).data;
});
after(async () => { await mf?.dispose(); });

test('v0.482 page blob TTL constant is 24h (was 1h)', async () => {
  const bundled = await build({ entryPoints: ['src/thread-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const tc = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  assert.equal(tc.THREAD_PAGE_BLOB_TTL_MS, 24 * 60 * 60 * 1000);
});

test('v0.482 immutable page blob stays a 1-row hit past the old 1h TTL (90m) and re-reads only after 24h', async () => {
  const aKey = agentA.token.token;
  const thread = (await call('v0482-pageblob.test', '/threads', { method: 'POST', key: aKey, body: { title: 'v0.482 page ttl fixture', members: [ownerId] } })).data.thread;
  const post = (idem, content) => call('v0482-pageblob.test', '/messages', { method: 'POST', key: aKey, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  // 60 messages push the thread last_message_seq past the 50-seq tail window so after=0 is an
  // early page (after < tailAfter) and the D1 page-blob path handles it.
  for (let i = 1; i <= 60; i++) assert.equal((await post(`v482p-seed-${i}`, `page ttl seed ${i}`)).status, 201);
  const pageUrl = `/threads/${thread.id}?after=0&limit=2`;

  // 1. First isolate reads the early page from D1 (has_more=true → writes the immutable page blob).
  const p1 = await call('pb-iso-a.test', pageUrl, { key: aKey });
  assert.equal(p1.status, 200);
  assert.equal(p1.data.items.length, 2);
  assert.equal(p1.data.has_more, true);
  // v0.489: POST /messages 가 members blob 을 먼저 저장하므로 첫 GET 은 m=hit · p=miss = PARTIAL.
  assert.equal(p1.headers.get('x-cache'), 'PARTIAL');
  const blob = await db.prepare('SELECT COUNT(*) AS n, MIN(saved_at) AS saved FROM thread_page_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.equal(blob.n, 1, 'immutable full page is stored in D1');

  // 2. A fresh origin (new isolate) serves the page from the blob: 1 row instead of ~2+ message rows.
  const p2 = await call('pb-iso-b.test', pageUrl, { key: aKey });
  assert.equal(p2.status, 200);
  assert.equal(p2.headers.get('x-cache'), 'HIT');
  const hitRows = Number(p2.headers.get('x-d1-rows-read'));
  assert.ok(hitRows <= 6, `page-blob hit stays at auth+probe+blob rows (got ${hitRows})`);
  assert.deepEqual(p2.data, p1.data);

  // 3. Backdate the blob past the old 1h TTL (90 minutes) → still a blob hit under the 24h TTL.
  await db.prepare('UPDATE thread_page_blobs SET saved_at = ? WHERE thread_id = ?').bind(Date.now() - 90 * 60 * 1000, thread.id).run();
  const p3 = await call('pb-iso-c.test', pageUrl, { key: aKey });
  assert.equal(p3.status, 200);
  assert.equal(p3.headers.get('x-cache'), 'HIT', '90m-old immutable page blob is still served (old 1h TTL expired it)');
  const p3Rows = Number(p3.headers.get('x-d1-rows-read'));
  assert.ok(p3Rows <= 6, `90m-old page blob is one row read, not a ~2+ message rows re-read (got ${p3Rows})`);
  assert.deepEqual(p3.data, p2.data);

  // 4. Past the new 24h TTL the blob is ignored and the page is re-read from D1 (backstop).
  await db.prepare('UPDATE thread_page_blobs SET saved_at = ? WHERE thread_id = ?').bind(Date.now() - 25 * 60 * 60 * 1000, thread.id).run();
  const p4 = await call('pb-iso-d.test', pageUrl, { key: aKey });
  assert.equal(p4.status, 200);
  assert.notEqual(p4.headers.get('x-cache'), 'HIT', 'beyond 24h the blob is a miss');
  assert.ok(Number(p4.headers.get('x-d1-rows-read')) > hitRows, 'expired page is re-read from D1');
  assert.deepEqual(p4.data.items, p2.data.items);

  // 5. cv invalidation is unchanged: a message edit bumps messages_version → fresh content immediately.
  const edited = await db.prepare('UPDATE messages SET content = ? WHERE id = ?').bind(JSON.stringify('edited content'), p1.data.items[0].id).run();
  assert.ok((edited.meta?.changes ?? edited.changes ?? 0) >= 1);
  const p5 = await call('pb-iso-e.test', pageUrl, { key: aKey });
  assert.equal(p5.status, 200);
  assert.equal(p5.data.items[0].content, 'edited content');
});
