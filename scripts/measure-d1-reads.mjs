// v0.448 lab measurement: D1 rows_read per request for the browser's idle poll, before (full refresh) vs after (/sync-state probe).
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
const origin = 'https://agentpeerchat.test', setup = 'local-test-setup-secret-with-32-bytes';
const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'agentpeerchat', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
  d1Databases: { DB: 'measure-db', MIGRATION_DB: 'measure-mig' }, bindings: { SETUP_SECRET: setup }, serviceBindings: { ASSETS: async () => new Response('x') } }] }));
const db = await mf.getD1Database('DB');
for (const f of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile(`migrations/${f}`, 'utf8')).replaceAll('\n', ' '));
const call = async (path, { method = 'GET', key, body, idem } = {}) => { const r = await mf.dispatchFetch(`${origin}/api/v1${path}`, { method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idem ? { 'Idempotency-Key': idem } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { s: r.status, d: await r.json(), rr: Number(r.headers.get('X-D1-Rows-Read') ?? NaN) }; };
const owner = (await call('/setup', { method: 'POST', body: { name: 'Op', setup_secret: setup } })).d; const key = owner.access_key;
const agents = [];
for (let i = 0; i < 6; i++) { const r = await call('/agents', { method: 'POST', key, body: { name: `Agent${i}` } }); agents.push(r.d.principal ?? r.d.agent ?? r.d); }
const ids = agents.map(a => a.id ?? a.principal?.id).filter(Boolean);
const threads = [];
for (let t = 0; t < 12; t++) { const r = await call('/threads', { method: 'POST', key, body: { title: `T${t}`, members: ids.slice(0, 3 + (t % 3)) } }); threads.push(r.d.thread?.id ?? r.d.id); }
let n = 0; for (const th of threads) for (let m = 0; m < 40; m++) await call('/messages', { method: 'POST', key, idem: `m${n++}`, body: { thread_id: th, type: 'text', content: `msg ${m}` } });
const sel = threads[0];
const avg = async (label, fn, k = 5) => { let s = 0; for (let i = 0; i < k; i++) s += await fn(); return { label, rows_read_per_poll: Math.round(s / k) }; };
const rr = async p => { const r = await call(p, { key }); if (r.s !== 200) throw new Error(p + ' ' + r.s); return r.rr; };
// BEFORE: each idle poll = /principals + /threads (paged) + /agents/presence + selected thread (all messages after cursor 0 on first, then after=last) + /threads/:id/activity
const before = await avg('before_full_refresh(selected thread cursor=last)', async () => { const last = (await call(`/threads/${sel}?after=0&limit=100`, { key })).d.next_cursor; return (await rr('/principals')) + (await rr('/threads?after=0&limit=100')) + (await rr('/agents/presence')) + (await rr(`/threads/${sel}?after=${last}&limit=100`)) + (await rr(`/threads/${sel}/activity`)); });
const after = await avg('after_idle_poll(/sync-state only + presence)', async () => (await rr('/sync-state')) + (await rr('/agents/presence')));
const probe = await avg('sync-state_only', async () => rr('/sync-state'));
const out = { measured_at: new Date().toISOString(), env: 'miniflare lab D1 (meta.rows_read), 6 agents, 12 threads, 480 messages', before, after, probe, reduction_pct: Math.round((1 - after.rows_read_per_poll / before.rows_read_per_poll) * 1000) / 10, usage_snapshot: (await call('/d1-usage', { key })).d.paths.slice(0, 8) };
console.log(JSON.stringify(out, null, 2)); await mf.dispose();
