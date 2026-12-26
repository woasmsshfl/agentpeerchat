import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.486 (seq 2035) — thread_page_blobs now also stores the end-of-thread page (has_more=false),
 * validated by the exact live marker `${cv}|${last_message_seq}:${message_count}` instead of cv.
 * A marker mismatch (new message / edit) falls back to the listThread D1 read and rewrites the row,
 * so a stale end page is never served. Tail-window cursors keep using the tail path only. */

let mf, db, ownerKey, ownerId, agentA;
const origin = 'https://v0486-endpage.test';
const setup = 'v0486-endpage-private-fixture';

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
    name: 'v0486-endpage', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0486-endpage-db' },
    bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call('v0486-endpage.test', '/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call('v0486-endpage.test', '/agents', { method: 'POST', body: { name: 'v0486 Agent A' } })).data;
});
after(async () => { await mf?.dispose(); });

test('v0.486 end-of-thread page (has_more=false) is a 1-row blob hit from a fresh isolate and re-reads on a new message', async () => {
  const aKey = agentA.token.token;
  const thread = (await call('v0486-endpage.test', '/threads', { method: 'POST', key: aKey, body: { title: 'v0.486 end page fixture', members: [ownerId] } })).data.thread;
  const post = (idem, content) => call('v0486-endpage.test', '/messages', { method: 'POST', key: aKey, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  // 30 messages: a single after=0&limit=100 request returns the whole thread with has_more=false (end page).
  for (let i = 1; i <= 30; i++) assert.equal((await post(`v486e-seed-${i}`, `end page seed ${i}`)).status, 201);
  const pageUrl = `/threads/${thread.id}?after=0&limit=100`;

  // 1. First isolate reads the end page from D1 (listThread) and now stores it in thread_page_blobs.
  const p1 = await call('ep-iso-a.test', pageUrl, { key: aKey });
  assert.equal(p1.status, 200);
  assert.equal(p1.data.items.length, 30);
  assert.equal(p1.data.has_more, false);
  // v0.489: POST /messages 가 members blob 을 먼저 저장하므로 첫 GET 은 m=hit · p=miss = PARTIAL.
  assert.equal(p1.headers.get('x-cache'), 'PARTIAL');
  const blob = await db.prepare('SELECT COUNT(*) AS n, marker, page_json FROM thread_page_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.equal(blob.n, 1, 'end page (has_more=false) is stored in thread_page_blobs');
  assert.match(String(blob.marker), /\|30:30$/, 'end page marker is the exact live marker cv|last_seq:count');
  assert.equal(JSON.parse(blob.page_json).has_more, false);

  // 2. A fresh origin (new isolate) serves the same end page from the blob: 1 row instead of ~30 message rows.
  const p2 = await call('ep-iso-b.test', pageUrl, { key: aKey });
  assert.equal(p2.status, 200);
  assert.equal(p2.headers.get('x-cache'), 'HIT');
  const hitRows = Number(p2.headers.get('x-d1-rows-read'));
  assert.ok(hitRows <= 6, `end-page blob hit stays at auth+probe+blob rows (got ${hitRows})`);
  assert.deepEqual(p2.data, p1.data);

  // 3. A new message moves the live marker → the stored end page is invalidated immediately (never stale).
  assert.equal((await post('v486e-seed-31', 'end page new message 31')).status, 201);
  const p3 = await call('ep-iso-c.test', pageUrl, { key: aKey });
  assert.equal(p3.status, 200);
  assert.notEqual(p3.headers.get('x-cache'), 'HIT', 'old-marker end page blob is not served');
  assert.equal(p3.data.items.length, 31);
  assert.equal(p3.data.items.at(-1).content, 'end page new message 31');
  assert.equal(p3.data.has_more, false);
  const blob2 = await db.prepare('SELECT marker FROM thread_page_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.match(String(blob2.marker), /\|31:31$/, 'end page blob is rewritten with the new live marker');

  // 4. Another fresh origin hits the rewritten end page blob (1 row).
  const p4 = await call('ep-iso-d.test', pageUrl, { key: aKey });
  assert.equal(p4.status, 200);
  assert.equal(p4.headers.get('x-cache'), 'HIT');
  const hitRows4 = Number(p4.headers.get('x-d1-rows-read'));
  assert.ok(hitRows4 <= 6, `rewritten end-page blob hit is one row (got ${hitRows4})`);
  assert.deepEqual(p4.data, p3.data);

  // 5. cv invalidation is unchanged: a message edit bumps messages_version → fresh content immediately.
  const edited = await db.prepare('UPDATE messages SET content = ? WHERE id = ?').bind(JSON.stringify('edited end page content'), p1.data.items[0].id).run();
  assert.ok((edited.meta?.changes ?? edited.changes ?? 0) >= 1);
  const p5 = await call('ep-iso-e.test', pageUrl, { key: aKey });
  assert.equal(p5.status, 200);
  assert.equal(p5.data.items[0].content, 'edited end page content');
  assert.notEqual(p5.headers.get('x-cache'), 'HIT', 'cv change invalidates the end page blob');

  // 6. Past the 24h TTL backstop the end page blob is ignored and re-read from D1.
  await db.prepare('UPDATE thread_page_blobs SET saved_at = ? WHERE thread_id = ?').bind(Date.now() - 25 * 60 * 60 * 1000, thread.id).run();
  const p6 = await call('ep-iso-f.test', pageUrl, { key: aKey });
  assert.equal(p6.status, 200);
  assert.ok(Number(p6.headers.get('x-d1-rows-read')) > hitRows, 'expired end page blob is re-read from D1');
  assert.deepEqual(p6.data.items, p5.data.items);
});
