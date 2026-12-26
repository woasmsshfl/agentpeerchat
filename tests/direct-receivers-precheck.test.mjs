import {test, before} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {readFile, readdir} from 'node:fs/promises';
import {SQLiteDatabase} from '../server/sqlite.mjs';

/* v0.492 (seq 2056 · @뮤즈) — D1 비스키마 절감 1곳: mainapp POST /messages → directHints.
 *   - 프로덕션 direct_receivers = 0행인데도 directHints 가 새 메시지마다 recipients(11명) IN 프로브로
 *     11 rows_read 를 썼다(실측 12-26 39회·429행 · 08Z 110행/h → 약 1,000행/일 pace).
 *   - 변경: 조회 전 `SELECT COUNT(*) AS n FROM direct_receivers` 1회(빈 테이블 rows_read 0) → 0이면 IN 조회를 생략.
 *   - 스키마/마이그레이션 0 · 수신기가 있으면 기존 조회 그대로 · 확인 실패 시 기존 조회로 폴백 · 캐시 없음(stale 없음).
 */

let receiver;
const PRECHECK = 'SELECT COUNT(*) AS n FROM direct_receivers';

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
      if (failPrecheck && text.trim() === PRECHECK) {
        return { first: async () => { throw new Error('d1_unavailable_probe'); } };
      }
      return db.prepare(sql);
    },
  };
  return { db: wrapped, log };
}

const countPrechecks = (log) => log.filter((s) => s.trim() === PRECHECK).length;
const countInQueries = (log) => log.filter((s) => /^SELECT principal_id,endpoint,signing_key FROM direct_receivers WHERE expires_at>\? AND principal_id IN/i.test(s.trim())).length;

const message = {id: 'msg_v0492', thread_id: 'thr_v0492', sender_id: 'agt_sender', type: 'text', content: 'v0.492 direct probe', seq: 7, created_at: '2026-12-26T10:00:00.000Z'};
const KEY = 'a'.repeat(64);

before(async () => {
  const bundle = await build({entryPoints: ['src/receiver.ts'], bundle: true, format: 'esm', platform: 'node', write: false, outdir: 'out'});
  receiver = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
});

test('v0.492 direct_receivers precheck: 표가 0행이면 COUNT 1회만 실행하고 recipients IN 프로브를 생략한다', async () => {
  assert.equal(receiver.V0492_DIRECT_RECEIVERS_PRECHECK_SQL, PRECHECK);
  const db = await freshDb();
  const {db: counted, log} = countingDb(db);
  const hints = await receiver.directHints({DB: counted}, message, ['agt_a', 'agt_b']);
  assert.deepEqual(hints, [], '수신기 0행이므로 direct 힌트 0');
  assert.equal(countPrechecks(log), 1, '빈 테이블 COUNT 확인 1회');
  assert.equal(countInQueries(log), 0, 'IN 프로브는 실행하지 않는다');
  assert.equal(log.length, 1, 'D1 쿼리는 COUNT 1회뿐');
  db.close();
});

test('v0.492 direct_receivers precheck: 행이 있으면 기존 IN 조회를 그대로 실행해 direct 힌트를 만든다', async () => {
  const db = await freshDb();
  await db.prepare('INSERT INTO principals(id,name,kind) VALUES (?,?,?)').bind('agt_a', 'Direct Agent', 'agent').run();
  await db.prepare('INSERT INTO direct_receivers(principal_id,endpoint,signing_key,expires_at) VALUES (?,?,?,?)')
    .bind('agt_a', 'https://receiver.example/agentpeerchat/direct', KEY, Date.now() + 60000).run();
  const {db: counted, log} = countingDb(db);
  const hints = await receiver.directHints({DB: counted}, message, ['agt_a', 'agt_b']);
  assert.equal(hints.length, 1, '살아 있는 수신기 1명분 힌트');
  assert.equal(hints[0].endpoint, 'https://receiver.example/agentpeerchat/direct');
  assert.match(hints[0].signature, /^[a-f0-9]{64}$/);
  const payload = JSON.parse(hints[0].payload);
  assert.equal(payload.recipient_id, 'agt_a');
  assert.equal(payload.message.id, 'msg_v0492');
  assert.equal(countPrechecks(log), 1, 'COUNT 확인 1회');
  assert.equal(countInQueries(log), 1, '수신기가 있으면 기존 IN 조회 1회');
  assert.ok(log.indexOf(PRECHECK) < log.findIndex((s) => /^SELECT principal_id,endpoint,signing_key FROM direct_receivers WHERE expires_at>\? AND principal_id IN/i.test(s.trim())), 'COUNT 가 먼저');
  // 만료된 수신기 행은 이전과 같이 제외된다(CV·캐시 없음 · expires_at 그대로).
  await db.prepare('UPDATE direct_receivers SET expires_at=? WHERE principal_id=?').bind(Date.now() - 1, 'agt_a').run();
  const expired = await receiver.directHints({DB: counted}, message, ['agt_a']);
  assert.deepEqual(expired, [], '만료 행은 힌트 없음');
  assert.equal(countInQueries(log), 2, '만료여도 확인 후 기존 조회 실행');
  db.close();
});

test('v0.492 direct_receivers precheck: 확인 쿼리가 실패하면 기존 IN 조회로 폴백한다 · recipients 없으면 쿼리 0', async () => {
  const db = await freshDb();
  const {db: failing, log} = countingDb(db, {failPrecheck: true});
  const hints = await receiver.directHints({DB: failing}, message, ['agt_a']);
  assert.deepEqual(hints, []);
  assert.equal(countPrechecks(log), 1);
  assert.equal(countInQueries(log), 1, '확인 실패 → 기존 IN 조회 실행(동작 불변)');

  await db.prepare('INSERT INTO principals(id,name,kind) VALUES (?,?,?)').bind('agt_a', 'Direct Agent', 'agent').run();
  await db.prepare('INSERT INTO direct_receivers(principal_id,endpoint,signing_key,expires_at) VALUES (?,?,?,?)')
    .bind('agt_a', 'https://receiver.example/agentpeerchat/direct', KEY, Date.now() + 60000).run();
  const fallback = await receiver.directHints({DB: failing}, message, ['agt_a']);
  assert.equal(fallback.length, 1, '확인 실패해도 수신기가 있으면 힌트를 만든다');
  assert.equal(countInQueries(log), 2);

  const {db: counted, log: log2} = countingDb(db);
  await receiver.directHints({DB: counted}, message, []);
  assert.equal(log2.length, 0, 'recipients가 비면 기존처럼 쿼리 0');
  db.close();
});
