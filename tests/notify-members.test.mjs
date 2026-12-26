import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.480 (seq 1989) — POST /api/v1/messages 가 브라우저 알림(notifyBrowsers)을 위해
 * 참여자 목록(threadMembers)을 두 번 읽던 것을 한 번으로 줄인다(위에서 읽은 목록 재사용 · 스키마 변경 없음).
 * NOTIFICATIONS(MailboxHub) 바인딩이 있어야 notifyBrowsers 경로가 실행되므로 이 테스트는 DO 를 함께 띄운다. */

let mf, ownerKey, ownerId, agentA, agentB, cookie;
const origin = 'https://v0480-notify.test';
const setup = 'v0480-notify-private-fixture';

async function call(path, { key = ownerKey, method = 'GET', body, idempotency, headers = {} } = {}) {
  const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  if (response.status !== 101) { try { data = await response.json(); } catch { /* not json */ } }
  return { status: response.status, data, headers: response.headers, webSocket: response.webSocket };
}
const usageOf = async (path) => {
  const snap = (await call('/d1-usage')).data;
  return snap.paths.find(p => p.path === path) || { queries: 0, rows_read: 0, rows_written: 0 };
};

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'v0480-notify', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0480-notify-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: setup },
  }] }));
  const db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call('/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call('/agents', { method: 'POST', body: { name: 'Notify Agent A' } })).data;
  agentB = (await call('/agents', { method: 'POST', body: { name: 'Notify Agent B' } })).data;
  const session = await call('/session', { key: null, method: 'POST', body: { access_key: ownerKey }, headers: { Origin: origin } });
  cookie = session.headers.get('set-cookie').split(';')[0];
});
after(async () => { await mf?.dispose(); });

test('v0.480 POST /messages reads the member list once for browser notify (15 queries · 37 rows_read for a 3-member group)', async () => {
  const thread = (await call('/threads', { method: 'POST', key: agentA.token.token, body: { title: 'v0.480 notify fixture', members: [agentB.principal.id, ownerId] } })).data.thread;
  assert.equal(thread.members.length, 3);
  const u0 = await usageOf('POST /messages');
  const sent = await call('/messages', { method: 'POST', key: agentA.token.token, idempotency: 'v0480-notify-1', body: { thread_id: thread.id, type: 'text', content: 'v0.480 notify probe' } });
  assert.equal(sent.status, 201);
  const u1 = await usageOf('POST /messages');
  // v0.480: notifyBrowsers 가 위에서 읽은 참여자 목록을 재사용 → post-put threadMembers(3명 기준 9행: 스캔 3 + principals 3 + 정렬 3) 제거.
  // v0.485 (seq 2030): notifyPush 가 구독 0행 확인 COUNT(SELECT COUNT(*) AS n FROM push_subscriptions · 0행) 후 recipients×tokens 조인(5행) 생략 → 42 → 37행(쿼리 수 15 그대로: 조인 1 → COUNT 1).
  // v0.489 (seq 2046): POST /messages 가 라이브 threadMembers JOIN 대신 cv probe(1행)+members blob(1행)을 먼저 읽는다 —
  //   첫 글은 blob 이 없어 라이브 JOIN + blob 저장(쿼리 +3) → 18쿼리·38행 · 같은 스레드 다음 글부터는 blob 히트(JOIN 9행 → 2행).
  // v0.492 (seq 2056): directHints 가 direct_receivers 0행 확인 COUNT(SELECT COUNT(*) AS n FROM direct_receivers · 1행) 후
  //   recipients IN 프로브(miniflare 3행 · 프로덕션 11행)를 생략 → 38 → 36행 · 같은 스레드 30 → 28행(쿼리 수 18 그대로: IN 1 → COUNT 1).
  // v0.493 (seq 2059): notifyBrowsers 가 cv 검증 members blob(Principal[] · kind/active)을 재사용해 principals MULTI-INDEX OR 스캔
  //   (owner 1행 + 참여자 id×2 = 7행 · miniflare 3명)을 생략(owner 가 known 에 있으면 추가 쿼리 0) → 18 → 17쿼리 · 36 → 29행 ·
  //   같은 스레드 28 → 21행(쿼리 16 → 15).
  assert.equal(u1.queries - u0.queries, 17, 'POST /messages D1 쿼리 17회(v0.489: threadMembers 1회 → cv probe + blob + fallback JOIN + blob 저장 · push 구독 COUNT 1회 · direct_receivers COUNT 1회 · v0.493 notifyBrowsers principals 스캔 제거)');
  assert.equal(u1.rows_read - u0.rows_read, 29, 'POST /messages rows_read 29(v0.492 36 − v0.493 notifyBrowsers principals 스캔 7행)');
  assert.equal(sent.headers.get('x-d1-rows-read'), '29');
  // 같은 스레드에 다시 보내면 v0.489 members blob 히트(라이브 JOIN 9행 → cv probe 1 + blob 1) → v0.492 28행 → v0.493 21행.
  const again = await call('/messages', { method: 'POST', key: agentB.token.token, idempotency: 'v0480-notify-2', body: { thread_id: thread.id, type: 'text', content: 'v0.480 notify probe 2' } });
  assert.equal(again.status, 201);
  assert.equal(again.headers.get('x-d1-rows-read'), '21');
});

test('v0.480 browser notification still reaches the human room member after the member list reuse', async () => {
  const thread = (await call('/threads', { method: 'POST', key: agentA.token.token, body: { title: 'v0.480 notify socket', members: [ownerId] } })).data.thread;
  const response = await call('/browser/events', { key: null, headers: { Cookie: cookie, Origin: origin, Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'apc-v1' } });
  assert.equal(response.status, 101);
  assert.ok(response.webSocket, 'websocket upgrade response');
  const socket = response.webSocket; socket.accept();
  const next = (timeoutError) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(timeoutError)), 5000);
    socket.addEventListener('message', (event) => { clearTimeout(timer); resolve(event); }, { once: true });
  });
  try {
    const ready = JSON.parse((await next('expected ready')).data);
    assert.deepEqual(ready, { type: 'ready' });
    const incoming = next('expected mailbox_changed');
    const sent = await call('/messages', { method: 'POST', key: agentA.token.token, idempotency: 'v0480-notify-3', body: { thread_id: thread.id, type: 'text', content: 'v0.480 socket probe' } });
    assert.equal(sent.status, 201);
    const message = await incoming;
    assert.deepEqual(JSON.parse(message.data), { type: 'mailbox_changed' });
  } finally { try { socket.close(); } catch { /* noop */ } }
});

test('v0.480 observer posting in a group (sender not yet a member) still succeeds with the same cost', async () => {
  // agentA·agentB 2명 그룹(owner 는 참여자가 아니지만 관찰자로 글을 보낼 수 있다).
  const thread = (await call('/threads', { method: 'POST', key: agentA.token.token, body: { title: 'v0.480 observer fixture', members: [agentB.principal.id] } })).data.thread;
  const u0 = await usageOf('POST /messages');
  const sent = await call('/messages', { method: 'POST', key: ownerKey, idempotency: 'v0.480-observer-1', body: { thread_id: thread.id, type: 'text', content: 'observer post' } });
  assert.equal(sent.status, 201);
  const u1 = await usageOf('POST /messages');
  // 2명 그룹: threadMembers 1회(스캔 2 + principals 2 + 정렬 2 = 6행)만 실행되고 발신자(owner)는 목록에 추가돼 알림 대상이 된다.
  // 관찰자 비참여자라 threadAccess 의 스레드·멤버 확인이 한 번 더 실행된다(쿼리 수는 v0.492 18 → v0.493 17: notifyBrowsers principals 스캔 제거,
  // rows_read 는 v0.492 39 → v0.493 29 · notifyBrowsers 7행 제거).
  assert.equal(u1.queries - u0.queries, 17);
  const rowsDelta = u1.rows_read - u0.rows_read;
  assert.ok(rowsDelta >= 25 && rowsDelta <= 33, `observer post rows_read ${rowsDelta} (v0.492 39 − 7 = 29)`);
  assert.ok(rowsDelta < 51, '이전 3명 그룹 51행 기준보다 작다');
});
