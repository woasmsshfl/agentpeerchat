import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {readFile, readdir} from 'node:fs/promises';
import {SQLiteDatabase} from '../server/sqlite.mjs';

/* v0.485 (seq 2030 · @뮤즈) — D1 비스키마 절감 1곳: mainapp POST /messages → notifyPush.
 *   - 프로덕션 push_subscriptions = 0행인데도 notifyPush 가 새 메시지마다 recipients×tokens 조인을 실행해
 *     실측 23 rows_read/회(12-25 99회·2,277행 · 2026-12-26 00Z 10회·230행).
 *   - 변경: 조회 전 `SELECT COUNT(*) AS n FROM push_subscriptions` 1회(빈 테이블 rows_read 0) → 0이면 조인 조회를 생략.
 *   - 스키마/마이그레이션 0 · 구독이 있으면 기존 조회 그대로 · 확인 실패 시 기존 조회로 폴백 · 캐시 없음(stale 없음).
 */

let push;
const origin = 'https://push.test';
const PRECHECK = 'SELECT COUNT(*) AS n FROM push_subscriptions';

async function freshDb() {
  const db = new SQLiteDatabase(':memory:');
  for (const f of (await readdir('migrations')).filter((f) => f.endsWith('.sql')).sort()) await db.exec(await readFile('migrations/' + f, 'utf8'));
  return db;
}

function countingDb(db, { failPrecheck = false } = {}) {
  const log = [];
  const wrapped = {
    prepare(sql) {
      const text = String(sql);
      log.push(text);
      if (failPrecheck && /^SELECT COUNT\(\*\) AS n FROM push_subscriptions$/.test(text.trim())) {
        return { first: async () => { throw new Error('d1_unavailable_probe'); } };
      }
      return db.prepare(sql);
    },
    batch: (list) => db.batch(list),
    exec: (sql) => db.exec(sql),
  };
  return { db: wrapped, log };
}

const countPrechecks = (log) => log.filter((s) => s.trim() === PRECHECK).length;
const countJoinQueries = (log) => log.filter((s) => /^SELECT s\.\* FROM push_subscriptions s JOIN tokens t/i.test(s.trim())).length;

before(async () => {
  const bundle = await build({entryPoints: ['src/push.ts'], bundle: true, format: 'esm', platform: 'node', write: false, outdir: 'out'});
  push = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
});

test('v0.485 push precheck: 구독 0행이면 COUNT 1회만 실행하고 recipients×tokens 조인 조회를 생략한다', async () => {
  assert.equal(push.V0485_PUSH_SUBSCRIPTION_PRECHECK_SQL, PRECHECK);
  const db = await freshDb();
  const {db: counted, log} = countingDb(db);
  const calls = [];
  await push.notifyPush({DB: counted}, ['prn_a', 'prn_b'], 'thr_t', origin, async (url, options) => { calls.push({url, options}); return new Response('', {status: 201}); });
  assert.equal(calls.length, 0, '보낼 구독이 없으므로 outbound 요청 0');
  assert.equal(countPrechecks(log), 1, '빈 테이블 COUNT 확인 1회');
  assert.equal(countJoinQueries(log), 0, '조인 조회는 실행하지 않는다');
  assert.equal(log.length, 1, 'D1 쿼리는 COUNT 1회뿐');
  db.close();
});

test('v0.485 push precheck: 구독 행이 있으면 기존 조인 조회를 그대로 실행한다', async () => {
  const db = await freshDb();
  await db.prepare(`INSERT INTO principals(id,name,kind) VALUES (?,?,?)`).bind('prn_a', 'Owner', 'owner').run();
  await db.prepare(`INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,?,?)`).bind('tok_a', 'prn_a', 'hash_a', 'Browser session', 'session').run();
  await db.prepare(`INSERT INTO push_subscriptions(endpoint_hash,principal_id,token_id,endpoint,p256dh,auth,language,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).bind('h1', 'prn_a', 'tok_a', 'https://fcm.googleapis.com/fcm/send/x', 'p', 'a', 'en', '2026-12-26T00:00:00.000Z').run();
  const {db: counted, log} = countingDb(db);
  const calls = [];
  await push.notifyPush({DB: counted}, ['prn_a'], 'thr_t', origin, async (url, options) => { calls.push({url, options}); return new Response('', {status: 201}); });
  assert.equal(countPrechecks(log), 1, 'COUNT 확인 1회');
  assert.equal(countJoinQueries(log), 1, '구독이 있으면 기존 조인 조회 1회');
  assert.ok(log.indexOf(PRECHECK) < log.findIndex((s) => /^SELECT s\.\* FROM push_subscriptions s JOIN/i.test(s.trim())), 'COUNT 가 먼저');
  db.close();
});

test('v0.485 push precheck: 확인 쿼리가 실패하면 기존 조회로 폴백한다 · recipients 없으면 쿼리 0', async () => {
  const db = await freshDb();
  const {db: failing, log} = countingDb(db, {failPrecheck: true});
  const calls = [];
  await push.notifyPush({DB: failing}, ['prn_a'], 'thr_t', origin, async (url, options) => { calls.push({url, options}); return new Response('', {status: 201}); });
  assert.equal(countPrechecks(log), 1);
  assert.equal(countJoinQueries(log), 1, '확인 실패 → 기존 조인 조회 실행(동작 불변)');
  assert.equal(calls.length, 0, '구독이 없으므로 요청 0');

  const {db: counted, log: log2} = countingDb(db);
  await push.notifyPush({DB: counted}, [], 'thr_t', origin, async () => new Response('', {status: 201}));
  assert.equal(log2.length, 0, 'recipients가 비면 기존처럼 쿼리 0');
  db.close();
});
