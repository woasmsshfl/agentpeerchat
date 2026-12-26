import {test, before} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';

/* v0.493 (seq 2059 · @뮤즈) — D1 비스키마 절감 1곳: mainapp POST /api/v1/messages → notifyBrowsers.
 *   - 지금까지 notifyBrowsers 는 브라우저 알림 대상(활성 owner + 활성 human 참여자)을 찾느라
 *     `SELECT id FROM principals WHERE active=1 AND (kind='owner' OR (kind='human' AND id IN (...12명)))`
 *     MULTI-INDEX OR 로 owner 1행 + 참여자 id 마다 2행 = 25행을 읽었다(실측 12-26 11:27Z · D1 REST).
 *   - 변경: 호출자가 cv 검증 members blob(Principal[] · kind/active)을 이미 들고 있으면 그 목록으로 human/owner 참여자를 메모리에서 고르고,
 *     활성 owner 는 known 에 owner 가 있을 때 그 행으로 충족(추가 쿼리 0) · 없을 때만 single_owner 부분 유니크 인덱스 probe 1행.
 *   - 목록을 넘기지 않은 호출자(새 스레드 to[] 경로)는 기존 조회 그대로 · 캐시 추가 없음 · 스키마 0 · 알림 대상 계약 동일.
 */

let realtime;
const OWNER_PROBE = "SELECT id FROM principals WHERE kind='owner' AND active=1";
const OLD_SQL_RE = /FROM principals WHERE active=1 AND\s+\(kind='owner' OR \(kind='human' AND id IN/;

function fakeEnv({ownerRows = [{id: 'hum_owner'}], oldRows = [{id: 'hum_owner'}]} = {}) {
  const log = [];
  const notified = [];
  const DB = {
    prepare(sql) {
      const text = String(sql);
      const entry = {sql: text, args: null};
      log.push(entry);
      return {
        bind(...args) { entry.args = args; return this; },
        async all() {
          if (text.trim() === OWNER_PROBE) return {results: ownerRows};
          if (OLD_SQL_RE.test(text)) return {results: oldRows};
          throw new Error('unexpected sql: ' + text);
        },
      };
    },
  };
  const NOTIFICATIONS = {getByName(name) { return {fetch: async () => { notified.push(name); }}; }};
  return {env: {DB, NOTIFICATIONS}, log, notified};
}

before(async () => {
  const bundle = await build({entryPoints: ['src/realtime.ts'], bundle: true, format: 'esm', platform: 'node', write: false, outdir: 'out'});
  realtime = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
});

test('v0.493 notifyBrowsers: cv 검증 members blob(known)에 owner 가 있으면 principals 조회 0회로 활성 owner·human 참여자에게 알린다', async () => {
  assert.equal(realtime.V0493_OWNER_PROBE_SQL, OWNER_PROBE);
  const {env, log, notified} = fakeEnv();
  const known = [
    {id: 'hum_owner', kind: 'owner', active: 1},
    {id: 'hum_member', kind: 'human', active: 1},
    {id: 'hum_old', kind: 'human', active: 0},
    {id: 'agt_x', kind: 'agent', active: 1},
  ];
  await realtime.notifyBrowsers(env, known.map(m => m.id), known);
  assert.equal(log.length, 0, 'owner 가 known 에 있으면 D1 쿼리 0 (principals 스캔 25행 → 0행)');
  assert.deepEqual(notified.sort(), ['browser:hum_member', 'browser:hum_owner'], '활성 owner + 활성 human 참여자만 · 비활성 human·agent 제외');
});

test('v0.493 notifyBrowsers: known 에 owner 가 없으면 single_owner 부분 인덱스 probe 1행으로 활성 owner 를 찾아 알린다', async () => {
  const {env, log, notified} = fakeEnv();
  const known = [
    {id: 'hum_member', kind: 'human', active: 1},
    {id: 'agt_x', kind: 'agent', active: 1},
  ];
  await realtime.notifyBrowsers(env, known.map(m => m.id), known);
  assert.equal(log.length, 1, 'owner probe 1회뿐');
  assert.equal(log[0].sql.trim(), OWNER_PROBE);
  assert.equal(log[0].args, null);
  assert.deepEqual(notified.sort(), ['browser:hum_member', 'browser:hum_owner'], 'human 참여자 + owner (미참여여도 활성 owner 는 알림 대상)');
});

test('v0.493 notifyBrowsers: known 이 없으면(새 스레드 경로) 기존 principals 조회 그대로 · NOTIFICATIONS 없으면 쿼리 0', async () => {
  const {env, log, notified} = fakeEnv({oldRows: [{id: 'hum_owner'}, {id: 'hum_member'}]});
  await realtime.notifyBrowsers(env, ['hum_member', 'agt_x']);
  assert.equal(log.length, 1);
  assert.match(log[0].sql, OLD_SQL_RE);
  assert.deepEqual(log[0].args, ['hum_member', 'agt_x']);
  assert.deepEqual(notified.sort(), ['browser:hum_member', 'browser:hum_owner']);

  const noDo = fakeEnv();
  await realtime.notifyBrowsers({DB: noDo.env.DB}, ['hum_owner']);
  assert.equal(noDo.log.length, 0, 'NOTIFICATIONS 바인딩이 없으면 기존처럼 쿼리 0');
});
