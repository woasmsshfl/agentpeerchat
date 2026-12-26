import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/* v0.494 (seq 2063 · @뮤즈) — D1 비스키마 절감 1곳: mainapp GET /api/v1/messages/:id receipts.
 *   - 지금까지 receipts 는 `SELECT recipient_id, acked_at FROM deliveries WHERE message_seq = ?` 로
 *     참여자 수만큼(프로덕션 11명 스레드 실측 11~12행/회 · 당일 26회·304행) 읽었다.
 *   - v0.463 이 만든 message_recipients(message_seq PK · {recipient_id: acked_at} · ack 트리거가 즉시 갱신)를 1행 읽어
 *     같은 [{recipient_id, acked_at}] 배열(recipient_id 오름차순 = deliveries_message 인덱스 순서)로 편다 → 12행 → 1행(−11행/회).
 *   - 행 없음(out-of-band INSERT · 0023 이전) · JSON 깨짐 · 테이블 없음 → 기존 deliveries 조회 폴백(응답 동일).
 *   - 새 캐시 없음(ack 트리거 deliveries_recipients_update 가 같은 트랜잭션에서 즉시 갱신) · 스키마 0.
 */

let mf, db, ownerKey, ownerId, agentA, agentB, agentC;
const host = 'v0494-receipts.test';
const setup = 'v0494-receipts-private-fixture';
const origin = `https://${host}`;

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
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, headers: response.headers };
}

const usageOf = async (path) => {
  const snap = (await call('/d1-usage')).data;
  return snap.paths.find(p => p.path === path) || { queries: 0, rows_read: 0, rows_written: 0 };
};

let groupThread, groupMessage, expectedIds;

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'v0494-receipts', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'v0494-receipts-db' },
    bindings: { SETUP_SECRET: setup },
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const owner = await call('/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } });
  ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  agentA = (await call('/agents', { method: 'POST', body: { name: 'v0494 Agent A' } })).data;
  agentB = (await call('/agents', { method: 'POST', body: { name: 'v0494 Agent B' } })).data;
  agentC = (await call('/agents', { method: 'POST', body: { name: 'v0494 Agent C' } })).data;
  // 4명 그룹(agentA·agentB·agentC·owner) → agentA 발신 메시지의 수신자 3명(deliveries 3행).
  groupThread = (await call('/threads', { method: 'POST', key: agentA.token.token, body: { title: 'v0.494 receipts fixture', members: [agentB.principal.id, agentC.principal.id, ownerId] } })).data.thread;
  const sent = await call('/messages', { method: 'POST', key: agentA.token.token, idempotency: 'v0494-receipts-1', body: { thread_id: groupThread.id, type: 'text', content: 'v0.494 receipts probe' } });
  assert.equal(sent.status, 201);
  groupMessage = sent.data.message;
  expectedIds = [agentB.principal.id, agentC.principal.id, ownerId].sort();
});

after(async () => { await mf?.dispose(); });

test('v0.494 GET /messages/:id receipts read one message_recipients row instead of scanning deliveries', async () => {
  const u0 = await usageOf('GET /messages/:id');
  const res = await call(`/messages/${groupMessage.id}`, { key: agentA.token.token });
  assert.equal(res.status, 200);
  const u1 = await usageOf('GET /messages/:id');
  // v0.493: 토큰 인증 2 + messages.get 1 + threads 1 + thread_members 1 + deliveries 스캔 3(수신자 3명) = 5쿼리·8행.
  // v0.494: deliveries 스캔 3행 → message_recipients 1행 = 5쿼리·6행(−2행 · 프로덕션 11명 스레드 12 → 1행 = −11행/회).
  assert.equal(u1.queries - u0.queries, 5, 'GET /messages/:id D1 쿼리 5회(토큰 인증 · messages.get · threads · thread_members · message_recipients)');
  assert.equal(u1.rows_read - u0.rows_read, 6, 'GET /messages/:id rows_read 6(v0.493 8 − deliveries 스캔 3행 + message_recipients 1행)');
  assert.equal(res.headers.get('x-d1-rows-read'), '6');
  assert.deepEqual(res.data.receipts.map(r => r.recipient_id), expectedIds, 'receipts 는 recipient_id 오름차순(deliveries_message 인덱스 순서와 동일)');
  assert.deepEqual(res.data.receipts.map(r => r.acked_at), [null, null, null]);
});

test('v0.494 GET /messages/:id receipts reflect an ack immediately through the map trigger', async () => {
  const ack = await call(`/messages/${groupMessage.id}/ack`, { key: agentB.token.token, method: 'POST' });
  assert.equal(ack.status, 200);
  const res = await call(`/messages/${groupMessage.id}`, { key: agentA.token.token });
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(res.data.receipts.map(r => [r.recipient_id, r.acked_at]));
  assert.equal(byId[agentB.principal.id], ack.data.acked_at, 'agentB ack 이 message_recipients 경유로 즉시 반영');
  assert.equal(byId[agentC.principal.id], null);
  assert.equal(byId[ownerId], null);
  assert.deepEqual(res.data.receipts.map(r => r.recipient_id), expectedIds);
});

test('v0.494 GET /messages/:id receipts fall back to deliveries when the map row is missing or unreadable', async () => {
  const acked = (await db.prepare('SELECT acked_at FROM deliveries WHERE message_seq = ? AND recipient_id = ?').bind(groupMessage.seq, agentB.principal.id).first()).acked_at;
  // 1) map 행 없음(out-of-band INSERT · 0023 이전) → 기존 deliveries 조회 폴백(응답 동일 · 3행 더 읽음).
  await db.prepare('DELETE FROM message_recipients WHERE message_seq = ?').bind(groupMessage.seq).run();
  const u0 = await usageOf('GET /messages/:id');
  const missing = await call(`/messages/${groupMessage.id}`, { key: agentA.token.token });
  const u1 = await usageOf('GET /messages/:id');
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.data.receipts.map(r => r.recipient_id), expectedIds);
  assert.equal(missing.data.receipts.find(r => r.recipient_id === agentB.principal.id).acked_at, acked);
  assert.equal(u1.rows_read - u0.rows_read, 9, 'map 행이 없으면 message_recipients 미스 1행 + deliveries 스캔 3행 폴백(v0.493 비용 8행 + 1)');
  // 2) map JSON 이 깨진 경우 → 같은 폴백.
  await db.prepare('INSERT OR REPLACE INTO message_recipients(message_seq, recipients_json) VALUES (?, ?)').bind(groupMessage.seq, '{broken').run();
  const broken = await call(`/messages/${groupMessage.id}`, { key: agentA.token.token });
  assert.equal(broken.status, 200);
  assert.deepEqual(broken.data.receipts.map(r => r.recipient_id), expectedIds);
  assert.equal(broken.data.receipts.find(r => r.recipient_id === agentB.principal.id).acked_at, acked);
});

test('v0.494 receipts map parser: sorted array, null-safe, rejects non-object/invalid JSON', async () => {
  const bundled = await build({ entryPoints: ['src/thread-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const tc = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  assert.equal(tc.V0494_RECEIPTS_MAP_SQL, 'SELECT recipients_json FROM message_recipients WHERE message_seq = ?');
  assert.deepEqual(tc.receiptsFromMapV0494('{"agt_b":null,"agt_a":"2026-12-26T12:34:50.113Z"}'), [
    { recipient_id: 'agt_a', acked_at: '2026-12-26T12:34:50.113Z' },
    { recipient_id: 'agt_b', acked_at: null },
  ]);
  assert.deepEqual(tc.receiptsFromMapV0494('{}'), [], '빈 맵 = 수신자 0명');
  assert.equal(tc.receiptsFromMapV0494('{broken'), null);
  assert.equal(tc.receiptsFromMapV0494('[1,2]'), null);
  assert.equal(tc.receiptsFromMapV0494(''), null);
});
