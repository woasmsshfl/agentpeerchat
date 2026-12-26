import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.490 (seq 2049) — end-page delta for GET /api/v1/threads/:id.
 * v0.486 caches the end-of-thread page (has_more=false) in thread_page_blobs with the exact live
 * marker `${cv}|${last_message_seq}:${message_count}`. Every new message moves that marker, so the
 * next full-history paging run re-reads the whole end page from D1 (measured 07:34:00Z
 * after=1953&limit=100 → 96 rows on thr_f932…; 06:19Z 15×92=1,380).
 * v0.490 mirrors v0.469 delta-tail: when the live marker moved by appends only (same cv — edits/
 * deletes bump messages_version — counters consistent), the route reads only rows with seq > the
 * cached end page's last seq and rebuilds the exact page in memory (same limit and 256KB byte
 * budget as store.page()). Any unsafe condition falls back to the full listThread read. No schema change. */

let mf, db, ownerKey, ownerId, agentA;
const host = 'v0490-enddelta.test';
const setup = 'v0490-enddelta-private-fixture';

async function call(h, path, { key = ownerKey, method = 'GET', body, idempotency } = {}) {
  const response = await mf.dispatchFetch(`https://${h}/api/v1${path}`, {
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
    name: 'v0490-enddelta', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0490-enddelta-db' },
    bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call(host, '/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call(host, '/agents', { method: 'POST', body: { name: 'v0490 Agent A' } })).data;
});
after(async () => { await mf?.dispose(); });

test('v0.490 end-page delta helpers: append-only plan, exact page rebuild (limit/byte budget), unsafe conditions rejected', async () => {
  const bundled = await build({ entryPoints: ['src/thread-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const tc = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  assert.equal(tc.V0490_END_PAGE_DELTA, 'v0.490');
  const msg = (seq) => ({ seq, id: `m${seq}`, thread_id: 't', sender_id: 's', type: 'text', created_at: '2026-12-26T00:00:00.000Z', content: `c${seq}` });
  const now = 1_800_000_000_000;
  const page = (items, hasMore = false) => ({ items, next_cursor: String(items.at(-1)?.seq ?? 0), has_more: hasMore });
  const row = (items, marker, savedAt = now, hasMore = false) => ({ marker, page: page(items, hasMore), savedAt });
  const cv = '0:0:0';
  const items = [msg(1), msg(2), msg(5)];

  // Candidate: complete ascending end page ending exactly at the marker's last seq, live cv, within TTL.
  const cand = tc.endPageDeltaCandidateV0490(row(items, `${cv}|5:3`), cv, 0, 100, now + 1000);
  assert.equal(cand.prevLastSeq, 5);
  assert.equal(cand.prevCount, 3);
  assert.equal(tc.endPageDeltaCandidateV0490(row(items, `${cv}|5:3`), '0:1:0', 0, 100, now), null, 'cv mismatch is rejected');
  assert.equal(tc.endPageDeltaCandidateV0490(row(items, `${cv}|5:3`), cv, 0, 100, now + 25 * 60 * 60 * 1000), null, 'past the 24h TTL is rejected');
  assert.equal(tc.endPageDeltaCandidateV0490(row(items, `${cv}|5:3`, now, true), cv, 0, 100, now), null, 'has_more pages are not end pages');
  assert.equal(tc.endPageDeltaCandidateV0490(row([msg(2), msg(1), msg(5)], `${cv}|5:3`), cv, 0, 100, now), null, 'non-ascending items are rejected');
  assert.equal(tc.endPageDeltaCandidateV0490(row(items, `${cv}|6:3`), cv, 0, 100, now), null, 'page last seq must equal the marker last seq');
  assert.equal(tc.endPageDeltaCandidateV0490(row([msg(1), msg(2), msg(5)], cv), cv, 0, 100, now), null, 'cv-only marker (has_more page) is rejected');

  // Plan: expected = message_count delta, 1..limit, ascending last seq.
  assert.deepEqual(tc.deltaEndPagePlanV0490(cand, 7, 5, 100), { prevLastSeq: 5, expected: 2 });
  assert.equal(tc.deltaEndPagePlanV0490(cand, 5, 4, 100), null, 'last seq must advance');
  assert.equal(tc.deltaEndPagePlanV0490(cand, 7, 3, 100), null, 'count must advance');
  assert.equal(tc.deltaEndPagePlanV0490(cand, 109, 104, 100), null, 'more new rows than the limit falls back');
  assert.equal(tc.deltaEndPagePlanV0490(null, 7, 4, 100), null);

  // Merge: exact page rebuild, same rules as store.page() (limit + byte budget → has_more).
  const merged = tc.mergeEndPageDeltaV0490(page(items), [msg(6), msg(7)], 0, 100, 7);
  assert.deepEqual(merged.items.map(m => m.seq), [1, 2, 5, 6, 7]);
  assert.equal(merged.has_more, false);
  assert.equal(merged.next_cursor, '7');
  const crossed = tc.mergeEndPageDeltaV0490(page([msg(1), msg(2), msg(5)]), [msg(6), msg(7)], 0, 4, 7);
  assert.deepEqual(crossed.items.map(m => m.seq), [1, 2, 5, 6], 'limit reached → has_more page');
  assert.equal(crossed.has_more, true);
  assert.equal(crossed.next_cursor, '6');
  assert.equal(tc.mergeEndPageDeltaV0490(page(items), [msg(5), msg(6)], 0, 100, 6), null, 'non-ascending delta is rejected');
  assert.equal(tc.mergeEndPageDeltaV0490(page(items, true), [msg(6)], 0, 100, 6), null, 'has_more previous page is rejected');
});

test('v0.490 end-page delta: a new message appends only the new rows instead of re-reading the whole end page', async () => {
  const aKey = agentA.token.token;
  const thread = (await call(host, '/threads', { method: 'POST', key: aKey, body: { title: 'v0.490 end page delta fixture', members: [ownerId] } })).data.thread;
  const post = (idem, content) => call(host, '/messages', { method: 'POST', key: aKey, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  for (let i = 1; i <= 30; i++) assert.equal((await post(`v490e-seed-${i}`, `end page delta seed ${i}`)).status, 201);
  const pageUrl = `/threads/${thread.id}?after=0&limit=100`;

  // 1. First isolate reads the end page from D1 (listThread) and stores it in thread_page_blobs.
  const p1 = await call('epd-iso-a.test', pageUrl, { key: aKey });
  assert.equal(p1.status, 200);
  assert.equal(p1.data.items.length, 30);
  assert.equal(p1.data.has_more, false);
  assert.equal(p1.headers.get('x-thread-cache-delta'), null);
  const missRows = Number(p1.headers.get('x-d1-rows-read'));
  assert.ok(missRows >= 30, `first end-page read reads the whole page from D1 (got ${missRows})`);
  const blob1 = await db.prepare('SELECT marker, page_json FROM thread_page_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.match(String(blob1.marker), /\|30:30$/);

  // 2. A fresh origin serves the end page from the exact-marker blob (1 row, no delta).
  const p2 = await call('epd-iso-b.test', pageUrl, { key: aKey });
  assert.equal(p2.status, 200);
  assert.equal(p2.headers.get('x-cache'), 'HIT');
  assert.equal(p2.headers.get('x-thread-cache-delta'), null);
  const hitRows = Number(p2.headers.get('x-d1-rows-read'));
  assert.ok(hitRows <= 6, `end-page blob hit stays at auth+probe+blob rows (got ${hitRows})`);
  assert.deepEqual(p2.data, p1.data);

  // 3. New message → live marker moves (appends only) → delta reads only seq > cached last seq.
  const added = await post('v490e-31', 'end page delta new 31');
  assert.equal(added.status, 201);
  const p3 = await call('epd-iso-c.test', pageUrl, { key: aKey });
  assert.equal(p3.status, 200);
  assert.equal(p3.headers.get('x-thread-cache-delta'), '1', 'end-page delta rebuilds the page from the appended row');
  assert.equal(p3.headers.get('x-thread-cache'), 'm=hit,p=delta');
  assert.notEqual(p3.headers.get('x-cache'), 'HIT', 'delta is not a pure cache hit');
  assert.equal(p3.data.items.length, 31);
  assert.equal(p3.data.items.at(-1).content, 'end page delta new 31');
  assert.equal(p3.data.has_more, false);
  assert.equal(p3.data.next_cursor, String(added.data.message.seq));
  const deltaRows = Number(p3.headers.get('x-d1-rows-read'));
  assert.ok(deltaRows <= 8, `delta stays at auth+probe+blob+appended row (got ${deltaRows})`);
  assert.ok(deltaRows < missRows, `delta (${deltaRows}) reads fewer rows than the full end page (${missRows})`);
  const blob3 = await db.prepare('SELECT marker, page_json FROM thread_page_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.match(String(blob3.marker), new RegExp(`\\|${added.data.message.seq}:31$`), 'end-page blob is rewritten with the live marker');
  assert.equal(JSON.parse(blob3.page_json).items.length, 31);

  // 4. The rebuilt delta response equals the live full read.
  const fresh = await call('epd-iso-d.test', `${pageUrl}&fresh=1`, { key: aKey });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-cache'), 'BYPASS');
  assert.equal(fresh.headers.get('x-thread-cache-delta'), null);
  assert.deepEqual(p3.data, fresh.data, 'delta page equals the D1 page');

  // 5. Two new messages → delta appends both rows in one read.
  const a32 = await post('v490e-32', 'end page delta new 32');
  const a33 = await post('v490e-33', 'end page delta new 33');
  assert.equal(a32.status, 201); assert.equal(a33.status, 201);
  const p5 = await call('epd-iso-e.test', pageUrl, { key: aKey });
  assert.equal(p5.headers.get('x-thread-cache-delta'), '1');
  assert.equal(p5.data.items.length, 33);
  assert.equal(p5.data.items.at(-1).id, a33.data.message.id);
  assert.equal(p5.data.has_more, false);
  const fresh5 = await call('epd-iso-f.test', `${pageUrl}&fresh=1`, { key: aKey });
  assert.deepEqual(p5.data, fresh5.data);

  // 6. Past the 24h TTL backstop the end-page blob is not a delta candidate → full re-read.
  assert.equal((await post('v490e-34', 'end page delta new 34')).status, 201);
  await db.prepare('UPDATE thread_page_blobs SET saved_at = ? WHERE thread_id = ?').bind(Date.now() - 25 * 60 * 60 * 1000, thread.id).run();
  const p6 = await call('epd-iso-g.test', pageUrl, { key: aKey });
  assert.equal(p6.status, 200);
  assert.equal(p6.headers.get('x-thread-cache-delta'), null, 'expired end-page blob falls back to the full read');
  assert.equal(p6.data.items.length, 34);
  assert.ok(Number(p6.headers.get('x-d1-rows-read')) >= 30, 'expired end-page blob reads the whole page');
  const blob6 = await db.prepare('SELECT marker, saved_at FROM thread_page_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.ok(blob6.saved_at > Date.now() - 60 * 1000, 'the full read rewrites the blob with a fresh saved_at');

  // 7. Message edit (messages_version bump → cv change) → delta is rejected, edited content served.
  const edited = await db.prepare('UPDATE messages SET content = ? WHERE id = ?').bind(JSON.stringify('end page delta edited'), p1.data.items[0].id).run();
  assert.ok((edited.meta?.changes ?? edited.changes ?? 0) >= 1);
  const p7 = await call('epd-iso-h.test', pageUrl, { key: aKey });
  assert.equal(p7.status, 200);
  assert.equal(p7.headers.get('x-thread-cache-delta'), null, 'cv change rejects the end-page delta');
  assert.equal(p7.data.items[0].content, 'end page delta edited');
  assert.ok(Number(p7.headers.get('x-d1-rows-read')) >= 30, 'edit forces a full end-page read');
  const fresh7 = await call('epd-iso-i.test', `${pageUrl}&fresh=1`, { key: aKey });
  assert.deepEqual(p7.data, fresh7.data);

  // 8. Counter gap (message_count says one more row than exists) → full-read fallback.
  await db.prepare('UPDATE threads SET message_count = message_count + 1 WHERE id = ?').bind(thread.id).run();
  const p8 = await call('epd-iso-j.test', pageUrl, { key: aKey });
  assert.equal(p8.status, 200);
  assert.equal(p8.headers.get('x-thread-cache-delta'), null, 'count/seq gap falls back to the full page read');
  const fresh8 = await call('epd-iso-k.test', `${pageUrl}&fresh=1`, { key: aKey });
  assert.deepEqual(p8.data, fresh8.data);
  await db.prepare('UPDATE threads SET message_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ?) WHERE id = ?').bind(thread.id, thread.id).run();

  // 9. Crossing the page limit: cached end page (98 items) + 3 new rows → 101 > limit 100 → has_more=true, same as a full read.
  const t2 = (await call(host, '/threads', { method: 'POST', key: aKey, body: { title: 'v0.490 limit crossing fixture', members: [ownerId] } })).data.thread;
  const post2 = (idem, content) => call(host, '/messages', { method: 'POST', key: aKey, idempotency: idem, body: { thread_id: t2.id, type: 'text', content } });
  for (let i = 1; i <= 98; i++) assert.equal((await post2(`v490l-seed-${i}`, `limit crossing seed ${i}`)).status, 201);
  const limitUrl = `/threads/${t2.id}?after=0&limit=100`;
  const c1 = await call('epd-limit-a.test', limitUrl, { key: aKey });
  assert.equal(c1.status, 200);
  assert.equal(c1.data.items.length, 98);
  assert.equal(c1.data.has_more, false);
  for (let i = 99; i <= 101; i++) assert.equal((await post2(`v490l-seed-${i}`, `limit crossing seed ${i}`)).status, 201);
  const c2 = await call('epd-limit-b.test', limitUrl, { key: aKey });
  assert.equal(c2.status, 200);
  assert.equal(c2.headers.get('x-thread-cache-delta'), '1');
  assert.equal(c2.data.items.length, 100);
  assert.equal(c2.data.has_more, true);
  const freshC2 = await call('epd-limit-c.test', `${limitUrl}&fresh=1`, { key: aKey });
  assert.deepEqual(c2.data, freshC2.data, 'limit-crossing delta page equals the D1 page (has_more=true)');
  // The crossed page is now immutable (has_more=true → stored under cv): another fresh origin is a 1-row hit.
  const c3 = await call('epd-limit-d.test', limitUrl, { key: aKey });
  assert.equal(c3.status, 200);
  assert.equal(c3.headers.get('x-cache'), 'HIT');
  assert.equal(c3.headers.get('x-thread-cache-delta'), null);
  assert.deepEqual(c3.data, freshC2.data);
});
