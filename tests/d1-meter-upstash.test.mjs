// v0.449 - main-app D1 path metering flushed to the shared Upstash d1_by_path hash (relay /admin/db-usage).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

async function importTs(entry) {
  const bundled = await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', write: false });
  return await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
}

test('v0.449 main-app path labels keep /api/v1 and mark mainapp: scope', async () => {
  const meter = await importTs('src/d1-meter.ts');
  assert.equal(meter.normalizeMainAppLabel('GET', '/api/v1/threads'), 'mainapp:GET /api/v1/threads');
  assert.equal(meter.normalizeMainAppLabel('get', '/api/v1/threads/thr_abc123/messages/42/'), 'mainapp:GET /api/v1/threads/:id/messages/:n');
  assert.equal(meter.normalizeMainAppLabel('POST', '/api/v1/messages'), 'mainapp:POST /api/v1/messages');
  assert.equal(meter.utcDayKey(Date.parse('2026-12-22T21:00:00.000Z')), '2026-12-22');
});

test('v0.449 flushD1ByPathToUpstash writes relay-compatible HINCRBY pipeline', async () => {
  const meter = await importTs('src/d1-meter.ts');
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response('[1,1,1,1]', { status: 200 });
  };
  const env = { UPSTASH_REDIS_REST_URL: 'https://mock.upstash.io/', UPSTASH_REDIS_REST_TOKEN: 'tok_test' };
  const counter = { queries: 3, rows_read: 27, rows_written: 4 };
  const res = await meter.flushD1ByPathToUpstash(env, 'mainapp:GET /api/v1/threads', counter, {
    now: Date.parse('2026-12-22T10:00:00.000Z'), fetchImpl,
  });
  assert.equal(res.ok, true);
  assert.equal(res.key, 'apc:d1_by_path:2026-12-22');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://mock.upstash.io/pipeline');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok_test');
  assert.deepEqual(calls[0].body, [
    ['HINCRBY', 'apc:d1_by_path:2026-12-22', 'mainapp:GET /api/v1/threads|calls', '3'],
    ['HINCRBY', 'apc:d1_by_path:2026-12-22', 'mainapp:GET /api/v1/threads|rows_read', '27'],
    ['HINCRBY', 'apc:d1_by_path:2026-12-22', 'mainapp:GET /api/v1/threads|rows_written', '4'],
    ['EXPIRE', 'apc:d1_by_path:2026-12-22', '172800'],
  ]);

  // no D1 calls -> no network; missing Upstash binding -> skipped, not failed request
  assert.equal((await meter.flushD1ByPathToUpstash(env, 'mainapp:GET /api/v1/threads', { queries: 0, rows_read: 0, rows_written: 0 }, { fetchImpl })).skipped, true);
  const unconfigured = await meter.flushD1ByPathToUpstash({}, 'mainapp:GET /api/v1/threads', counter, { fetchImpl });
  assert.equal(unconfigured.skipped, true);
  assert.equal(unconfigured.reason, 'upstash_not_configured');
  assert.equal(calls.length, 1);

  const failing = await meter.flushD1ByPathToUpstash(env, 'mainapp:GET /api/v1/threads', counter, { fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(failing.ok, false);
  assert.equal(failing.reason, 'fetch_failed');
});

test('v0.449 main-app fetch handler flushes metered D1 path to Upstash', async () => {
  const worker = (await importTs('src/index.ts')).default;
  const mkStmt = () => {
    const s = { bind: () => s, all: async () => ({ results: [], meta: { rows_read: 4, rows_written: 0 } }), run: async () => ({ meta: { rows_read: 0, rows_written: 0 } }) };
    return s;
  };
  const db = { prepare: () => mkStmt(), batch: async () => [] };
  const pending = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { pending.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null }); return new Response('[1]', { status: 200 }); };
  try {
    const env = { DB: db, SETUP_SECRET: 'local-test-setup-secret-with-32-bytes', ASSETS: { fetch: async () => new Response('static assets') }, UPSTASH_REDIS_REST_URL: 'https://mock.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'tok_test' };
    // no ctx passed: the flush still runs; with ctx the worker registers it via waitUntil
    const waited = [];
    const r = await worker.fetch(new Request('https://agentpeerchat.test/api/v1/status'), env, { waitUntil: (p) => waited.push(p) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('X-D1-Rows-Read'), '4');
    assert.equal(waited.length, 1, 'flush is registered with ctx.waitUntil');
    await waited[0];
    assert.equal(pending.length, 1, '/status D1 query flushes one Upstash pipeline call');
    assert.match(pending[0].url, /\/pipeline$/);
    const day = new Date().toISOString().slice(0, 10);
    assert.deepEqual(pending[0].body, [
      ['HINCRBY', `apc:d1_by_path:${day}`, 'mainapp:GET /api/v1/status|calls', '1'],
      ['HINCRBY', `apc:d1_by_path:${day}`, 'mainapp:GET /api/v1/status|rows_read', '4'],
      ['EXPIRE', `apc:d1_by_path:${day}`, '172800'],
    ]);
    // without Upstash bindings no flush is attempted (unit tests / local dev)
    pending.length = 0;
    const r2 = await worker.fetch(new Request('https://agentpeerchat.test/api/v1/status'), { ...env, UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined }, { waitUntil: (p) => waited.push(p) });
    assert.equal(r2.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(pending.length, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});
