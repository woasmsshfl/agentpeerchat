import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/* v0.488 (seq 2042) — GET /api/v1/principals·/agents/presence directory cache TTL 10m → 24h.
 * Entries are validated on every request by the live cv probe from thread_cache_state
 * (principals_version · principals_version:receiving_version), so a principal change invalidates
 * immediately. The 10-minute backstop expired entries while cv was unchanged (`0:0:0`), so a
 * /api/v1/principals poll more than 10 minutes after the previous one re-read all principal rows
 * (36 rows · 39 rows_read including auth+probe) instead of the 3-row hit.
 * No schema change. */

async function loadDirectoryCache() {
  const bundled = await build({ entryPoints: ['src/directory-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  return import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
}

function fakeEnv(cv) {
  return { DB: { prepare: () => ({ first: async () => ({ cv }) }) } };
}

test('v0.488 directory cache TTL constant is 24h (was 10m)', async () => {
  const dc = await loadDirectoryCache();
  assert.equal(dc.V0464_DIRECTORY_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(dc.V0488_DIRECTORY_CACHE_TTL_MS, 24 * 60 * 60 * 1000);
});

test('v0.488 directory cache entry stays HIT-MEM past the old 10m TTL (90m) and re-reads only after 24h; cv change still invalidates', async () => {
  const dc = await loadDirectoryCache();
  const url = new URL('https://v0488.test/api/v1/principals');
  const rows = [{ id: 'prn_a', name: 'v0.488 Agent' }];
  const env = fakeEnv('0:0:0');

  // 1. A 90-minute-old entry (old 10m TTL expired it) is still a HIT-MEM with the 24h backstop.
  dc.storeDirectoryCacheV0464('principals', '0:0:0', rows, Date.now() - 90 * 60 * 1000);
  const old90 = await dc.lookupDirectoryCacheV0464(env, 'principals', url);
  assert.equal(old90.hit, true, '90m-old principals entry is still served (old 10m TTL expired it)');
  assert.equal(old90.state, 'HIT-MEM');
  assert.deepEqual(old90.rows, rows);

  // 2. Past the new 24h TTL the entry is ignored → MISS (re-read + store).
  dc.storeDirectoryCacheV0464('principals', '0:0:0', rows, Date.now() - 25 * 60 * 60 * 1000);
  const old25h = await dc.lookupDirectoryCacheV0464(env, 'principals', url);
  assert.equal(old25h.hit, false);
  assert.equal(old25h.state, 'MISS');

  // 3. cv change still invalidates immediately (principals_version bumped by the 0020/0024 triggers).
  dc.storeDirectoryCacheV0464('principals', '0:0:0', rows, Date.now() - 90 * 60 * 1000);
  const changed = await dc.lookupDirectoryCacheV0464(fakeEnv('1:0:0'), 'principals', url);
  assert.equal(changed.hit, false);
  assert.equal(changed.state, 'MISS');

  // 4. ?fresh=1 still bypasses the cache.
  const fresh = await dc.lookupDirectoryCacheV0464(env, 'principals', new URL('https://v0488.test/api/v1/principals?fresh=1'));
  assert.equal(fresh.hit, false);
  assert.equal(fresh.state, 'BYPASS');

  // 5. v0.466 presence incremental path keeps working past the old 10m TTL: cv differing only in
  //    receiving_version returns the previous rows for the activity-only incremental refresh.
  dc.storeDirectoryCacheV0464('presence', '0:5', rows, Date.now() - 90 * 60 * 1000);
  const incr = await dc.lookupDirectoryCacheV0464(fakeEnv('0:6'), 'presence', url);
  assert.equal(incr.hit, false);
  assert.equal(incr.state, 'MISS');
  assert.deepEqual(incr.previous, rows, 'presence previous rows handed to the v0.466 incremental path');
  assert.equal(incr.cv, '0:6');
});
