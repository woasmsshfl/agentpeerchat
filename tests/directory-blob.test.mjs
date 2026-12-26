import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.491 (seq 2052) — GET /api/v1/principals cold-isolate shared directory blob.
 * The isolate directory cache (v0.464 · cv `principals_version` validated · 24h backstop v0.488) only
 * lives in one isolate, so every cold isolate re-reads the whole principals list
 * (`SELECT * FROM principals ORDER BY created_at, id LIMIT 200` = 36 rows on 2026-12-26; measured
 * 23 misses in 3.4h after v0.488 = 828 rows → ~3,900 rows/day pace). The same list is now stored in
 * the EXISTING thread_cache_blobs table (members_cv / members_json / members_saved_at) under a
 * reserved key `__directory__:principals` (real thread ids start with `thr_`). A cold isolate reads
 * 1 blob row instead of 36 rows. Validity is still the live cv probe (principals_version bumped by
 * 0020/0024 triggers on principals INSERT/UPDATE/DELETE); the 24h TTL is a backstop only.
 * No schema/migration change. ?fresh=1 (BYPASS) and a missing table keep the original full query. */

let mf, db, ownerKey, ownerId, agentA;
const host = 'v0491-dirblob.test';
const setup = 'v0491-dirblob-private-fixture';
const BLOB_KEY = '__directory__:principals';

async function call(h, path, { key = ownerKey, method = 'GET', body } = {}) {
  const response = await mf.dispatchFetch(`https://${h}/api/v1${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, headers: response.headers };
}

async function loadDirectoryCache() {
  const bundled = await build({ entryPoints: ['src/directory-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  return import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
}

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'v0491-dirblob', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0491-dirblob-db' },
    bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call(host, '/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call(host, '/agents', { method: 'POST', body: { name: 'v0491 Agent A' } })).data;
  // Enough principals that the full SELECT (1 row per principal) is clearly bigger than the 1-row blob.
  for (let i = 1; i <= 18; i++) assert.equal((await call(host, '/agents', { method: 'POST', body: { name: `v0491 Agent ${i}` } })).status, 201);
});
after(async () => { await mf?.dispose(); });

test('v0.491 directory blob helpers: cv-validated roundtrip in thread_cache_blobs (reserved key · 24h backstop · cv/journal guards)', async () => {
  const dc = await loadDirectoryCache();
  assert.equal(dc.V0491_DIRECTORY_BLOB, 'v0.491');
  assert.equal(dc.DIRECTORY_BLOB_KEY_V0491, BLOB_KEY);
  const env = { DB: db };
  const now = 1_800_000_000_000;
  const rows = [{ id: 'prn_a', name: 'v0.491 Agent', kind: 'agent' }, { id: 'prn_owner', name: 'Owner', kind: 'owner' }];

  // 1. Write under the reserved key → read back with the matching cv (1 row).
  assert.equal(await dc.writeDirectoryBlobV0491(env, '7', rows, now), true);
  const stored = await db.prepare('SELECT thread_id, members_cv, members_json, members_saved_at FROM thread_cache_blobs WHERE thread_id = ?').bind(BLOB_KEY).first();
  assert.equal(stored.members_cv, '7');
  assert.equal(stored.members_saved_at, now);
  assert.deepEqual(JSON.parse(stored.members_json), rows);
  const hit = await dc.readDirectoryBlobV0491(env, '7', now + 1000);
  assert.deepEqual(hit.rows, rows);
  assert.equal(hit.savedAt, now);

  // 2. cv mismatch (principals INSERT/UPDATE/DELETE trigger bumped principals_version) → rejected.
  assert.equal(await dc.readDirectoryBlobV0491(env, '8', now + 1000), null);

  // 3. Past the 24h TTL backstop → rejected (full query fallback in the route).
  assert.equal(await dc.readDirectoryBlobV0491(env, '7', now + 24 * 60 * 60 * 1000 + 1), null);

  // 4. Upsert rewrites the same key with a new cv (1 row per key, no duplicate).
  assert.equal(await dc.writeDirectoryBlobV0491(env, '8', rows.slice(0, 1), now + 2000), true);
  assert.deepEqual((await dc.readDirectoryBlobV0491(env, '8', now + 3000)).rows, rows.slice(0, 1));
  const count = await db.prepare('SELECT COUNT(*) AS n FROM thread_cache_blobs WHERE thread_id = ?').bind(BLOB_KEY).first();
  assert.equal(Number(count.n), 1);

  // 5. Malformed JSON in an out-of-band row → rejected, never thrown.
  await db.prepare('UPDATE thread_cache_blobs SET members_json = ? WHERE thread_id = ?').bind('{not-json', BLOB_KEY).run();
  assert.equal(await dc.readDirectoryBlobV0491(env, '8', now + 3000), null);
  await db.prepare('UPDATE thread_cache_blobs SET members_json = ? WHERE thread_id = ?').bind('{"a":1}', BLOB_KEY).run();
  assert.equal(await dc.readDirectoryBlobV0491(env, '8', now + 3000), null, 'non-array JSON is rejected');
});

test('v0.491 GET /principals: a cold isolate reads 1 blob row instead of 36 principal rows; cv change invalidates; fresh bypass & old schema fallback stay', async () => {
  const dc = await loadDirectoryCache();
  const env = { DB: db };

  // 1. First call on a cold isolate: isolate cache Miss → blob cv mismatch/none → full SELECT (36 rows +) → blob written.
  const first = await call(host, '/principals');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-principals-cache'), 'MISS');
  const missRows = Number(first.headers.get('x-d1-rows-read'));
  assert.ok(first.data.items.length >= 20, `fixture has enough principals (${first.data.items.length})`);
  assert.ok(missRows >= 20, `first cold-isolate call reads the whole principals list (got ${missRows})`);
  const cvRow = await db.prepare(`SELECT principals_version AS pv FROM thread_cache_state WHERE id = 1`).first();
  const blob1 = await db.prepare('SELECT members_cv, members_json, members_saved_at FROM thread_cache_blobs WHERE thread_id = ?').bind(BLOB_KEY).first();
  assert.equal(String(blob1.members_cv), String(cvRow.pv));
  assert.deepEqual(JSON.parse(blob1.members_json), first.data.items);
  assert.ok(JSON.parse(blob1.members_json).some(p => p.id === agentA.principal.id));

  // 2. What another (cold) isolate would read right after: the blob row with the live cv = exact same items (1 row, no query).
  const blobHit = await dc.readDirectoryBlobV0491(env, String(cvRow.pv), Date.now());
  assert.deepEqual(blobHit.rows, first.data.items, 'cold isolate reads the stored blob = same items');

  // 3. Warm isolate call is unchanged HIT-MEM (probe 1 row).
  const warm = await call(host, '/principals');
  assert.equal(warm.headers.get('x-principals-cache'), 'HIT-MEM');
  assert.deepEqual(warm.data.items, first.data.items);

  // 4. Principal change (PATCH → principals_version bump): the stored blob's cv no longer matches → stale blob is NOT served,
  //    the route re-reads the full list, returns the new name and rewrites the blob with the new cv.
  const originalName = first.data.items.find(p => p.id === agentA.principal.id).name;
  const renamed = await call(host, `/principals/${agentA.principal.id}`, { method: 'PATCH', body: { name: 'v0491 Agent Renamed' } });
  assert.equal(renamed.status, 200);
  const afterPatch = await call(host, '/principals');
  assert.equal(afterPatch.status, 200);
  assert.equal(afterPatch.headers.get('x-principals-cache'), 'MISS');
  assert.ok(afterPatch.data.items.some(p => p.id === agentA.principal.id && p.name === 'v0491 Agent Renamed'), 'stale blob is never served');
  const cv2 = await db.prepare(`SELECT principals_version AS pv FROM thread_cache_state WHERE id = 1`).first();
  const blob2 = await db.prepare('SELECT members_cv, members_json FROM thread_cache_blobs WHERE thread_id = ?').bind(BLOB_KEY).first();
  assert.equal(String(blob2.members_cv), String(cv2.pv), 'blob rewritten with the new cv');
  assert.ok(JSON.parse(blob2.members_json).some(p => p.id === agentA.principal.id && p.name === 'v0491 Agent Renamed'));
  assert.equal(await dc.readDirectoryBlobV0491(env, String(cvRow.pv), Date.now()), null, 'the old cv blob is rejected');

  // 5. ?fresh=1 (BYPASS) still skips the cache and returns the live list.
  const fresh = await call(host, '/principals?fresh=1');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-principals-cache'), 'BYPASS');
  assert.ok(fresh.data.items.some(p => p.id === agentA.principal.id && p.name === 'v0491 Agent Renamed'));

  // 6. Old schema fallback: without thread_cache_blobs a cold isolate still serves the full query (no error).
  await db.exec('DROP TABLE thread_cache_blobs');
  try {
    const restored = await call(host, `/principals/${agentA.principal.id}`, { method: 'PATCH', body: { name: originalName } });
    assert.equal(restored.status, 200);
    const legacy = await call(host, '/principals');
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get('x-principals-cache'), 'MISS');
    assert.ok(legacy.data.items.some(p => p.id === agentA.principal.id && p.name === originalName));
    assert.ok(Number(legacy.headers.get('x-d1-rows-read')) >= 20, 'fallback reads the full list');
  } finally {
    await db.exec((await readFile('migrations/0021_thread_state_blobs.sql', 'utf8')).replaceAll('\n', ' '));
  }
});
