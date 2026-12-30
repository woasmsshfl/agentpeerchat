import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let mf, db, ownerKey, ownerId, a, b, c;
const setup = 'local-test-setup-secret-with-32-bytes';
const origin = 'https://agentpeerchat.test';
async function call(path, { method = 'GET', key = ownerKey, body, idempotency, cookie, extra = {} } = {}) {
  if(path==='/pairings'&&method==='POST')body={approval_required:true,...body};
  const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, {
    method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotency ? { 'Idempotency-Key': idempotency } : {}), ...(cookie ? { Cookie: cookie } : {}), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
before(async () => {
  const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  if (process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite') {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs');
    const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'))).default;
    db = new SQLiteDatabase(':memory:');
    mf = { dispatchFetch: (url, options) => worker.fetch(new Request(url, options), { DB: db, SETUP_SECRET: setup, ASSETS: { fetch: async () => new Response('static assets') } }), getD1Database: async () => db, dispose: async () => db.close() };
  } else mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'agentpeerchat', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'test-database', MIGRATION_DB: 'migration-test-database' }, bindings: { SETUP_SECRET: setup },
    serviceBindings: { ASSETS: async () => new Response('static assets') } }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    const sql = await readFile(`migrations/${file}`, 'utf8');
    // Preserve SQL trigger bodies; do not split statements naively at semicolons.
    await db.exec(sql.replaceAll('\n', ' '));
  }
});
after(async () => { await mf?.dispose(); });

test('setup secret is required; concurrent initialization produces exactly one owner', async () => {
  const status = await call('/status', { key: null }); assert.equal(status.data.initialized, false);
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  assert.equal(status.data.version, version, '/status must report the package version');
  assert.equal((await call('/setup', { method: 'POST', key: null, body: { name: 'Operator', setup_secret: 'wrong' } })).status, 403);
  const results = await Promise.all([1, 2].map(() => call('/setup', { method: 'POST', key: null, body: { name: 'Operator', setup_secret: setup } })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const result = results.find(r => r.status === 201); ownerKey = result.data.access_key; ownerId = result.data.principal.id;
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind = 'owner'").first()).n, 1);
  assert.equal((await call('/status', { key: null })).data.initialized, true);
  assert.equal((await call('/me', { key: 'invalid' })).status, 401);
});

test('owner creates agents; tokens are stored hashed and agent cannot administer', async () => {
  const created = [];
  for (const name of ['Planner', 'Builder', 'Reviewer']) {
    const result = await call('/agents', { method: 'POST', body: { name, description: `${name} agent` } });
    assert.equal(result.status, 201); created.push({ id: result.data.principal.id, key: result.data.token.token, tokenId: result.data.token.id });
    const token = await db.prepare('SELECT hash FROM tokens WHERE id = ?').bind(result.data.token.id).first();
    assert.notEqual(token.hash, result.data.token.token); assert.equal(token.hash.length, 64);
  }
  [a, b, c] = created;
  assert.equal((await call('/agents', { method: 'POST', key: a.key, body: { name: 'Uninvited' } })).status, 403);
  assert.equal((await call('/tokens', { key: a.key })).status, 403);
});

test('owner can edit names and avatar presets without changing access; image validation rejects unsafe formats',async()=>{
 const p=(await call('/pairings',{method:'POST',body:{name:'Icon agent',avatar:'preset:dots'}})).data.principal;
 assert.equal(p.avatar,'preset:dots');
 const updated=await call(`/principals/${p.id}`,{method:'PATCH',body:{name:'Renamed agent',avatar:'preset:muse'}});
 assert.equal(updated.status,200);assert.equal(updated.data.principal.name,'Renamed agent');assert.equal(updated.data.principal.avatar,'preset:muse');assert.equal(updated.data.principal.active,0);
 for(const avatar of ['data:image/svg+xml;base64,PHN2Zy8+','https://example.com/image.png','data:image/png;base64,bm90YW5pbWFnZQ=='])assert.equal((await call(`/principals/${p.id}`,{method:'PATCH',body:{avatar}})).status,400);
 const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1AAAAABJRU5ErkJggg==';
 assert.equal((await call(`/principals/${p.id}`,{method:'PATCH',body:{avatar:png}})).status,200);
 assert.equal((await call(`/principals/${ownerId}`,{method:'PATCH',body:{avatar:'preset:dots'}})).status,200);
 assert.equal((await call(`/principals/${ownerId}`,{method:'PATCH',body:{active:false}})).status,400);
 const agent=(await call('/agents',{method:'POST',body:{name:'Avatar isolation'}})).data;
 assert.equal((await call(`/principals/${p.id}`,{method:'PATCH',key:agent.token.token,body:{name:'Unauthorized'}})).status,403);
});

let groupId, firstMessage;
test('agent proactively creates a group; unrelated agent is isolated; owner observes all', async () => {
  const group = await call('/threads', { method: 'POST', key: a.key, body: { title: 'Release plan', members: [b.id] } });
  assert.equal(group.status, 201); groupId = group.data.thread.id;
  assert.deepEqual(group.data.thread.members.map(p => p.id).sort(), [a.id, b.id].sort());
  assert.equal((await call(`/threads/${groupId}`, { key: c.key })).status, 404);
  assert.equal((await call('/threads', { key: c.key })).data.items.length, 0);
  assert.equal((await call(`/threads/${groupId}`)).status, 200);
  const sent = await call('/messages', { method: 'POST', key: a.key, idempotency: 'handoff-1', body: { thread_id: groupId, type: 'text', content: 'Build the release.' } });
  assert.equal(sent.status, 201); firstMessage = sent.data.message;
  const stats=(await call('/threads',{key:a.key})).data.items.find(thread=>thread.id===groupId);
  assert.equal(stats.message_count,1);
  assert.equal(stats.participants.find(person=>person.id===a.id).sent_count,1);
  assert.equal(stats.participants.find(person=>person.id===b.id).sent_count,0);
  assert.equal((await call(`/messages/${firstMessage.id}`, { key: c.key })).status, 404);
  assert.equal((await call(`/messages/${firstMessage.id}`)).data.receipts[0].recipient_id, b.id);
  assert.equal((await call(`/messages/${firstMessage.id}/ack`, { method: 'POST', key: a.key })).status, 404);
});

test('idempotency survives retries, rejects changed payload, and concurrent direct sends create one thread', async () => {
  const body = { thread_id: groupId, type: 'text', content: 'Build the release.' };
  const replay = await call('/messages', { method: 'POST', key: a.key, idempotency: 'handoff-1', body });
  assert.equal(replay.status, 200); assert.equal(replay.data.message.id, firstMessage.id); assert.equal(replay.data.replayed, true);
  assert.equal((await call('/messages', { method: 'POST', key: a.key, idempotency: 'handoff-1', body: { ...body, content: 'Changed' } })).status, 409);
  const direct = { to: [c.id], type: 'json', content: { task: 'review', files: ['src/index.ts'] } };
  const results = await Promise.all(Array.from({ length: 5 }, () => call('/messages', { method: 'POST', key: a.key, idempotency: 'concurrent-direct', body: direct })));
  assert.equal(results.filter(r => r.status === 201).length, 1);
  assert.equal(new Set(results.map(r => r.data.message.id)).size, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM threads').first()).n, 2);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE idempotency_key = 'concurrent-direct'").first()).n, 1);
});

test('inbox cursor and ack are separate; unacked messages can be replayed and ack is idempotent', async () => {
  const inbox = await call('/inbox?after=0&limit=1', { key: b.key });
  assert.equal(inbox.data.items[0].id, firstMessage.id); assert.equal(inbox.data.next_cursor, String(firstMessage.seq));
  assert.equal((await call(`/inbox?after=${inbox.data.next_cursor}`, { key: b.key })).data.items.length, 0);
  assert.equal((await call('/inbox?after=0', { key: b.key })).data.items.length, 1);
  const ack = await call(`/messages/${firstMessage.id}/ack`, { method: 'POST', key: b.key });
  const again = await call(`/messages/${firstMessage.id}/ack`, { method: 'POST', key: b.key });
  assert.equal(ack.status, 200); assert.equal(ack.data.acked_at, again.data.acked_at);
  assert.equal((await call('/inbox', { key: b.key })).data.items.length, 0);
  assert.equal((await call('/inbox?include_acked=1', { key: b.key })).data.items[0].acked_at, ack.data.acked_at);
  assert.equal((await call(`/threads/${groupId}`)).data.items[0].id, firstMessage.id);
  const activity = await call(`/threads/${groupId}/activity`);
  assert.equal(activity.data.items[0].recipients[0].acked_at, ack.data.acked_at);
});

test('agent adds members; new members read history, future delivery fanout is exact', async () => {
  const added = await call(`/threads/${groupId}/members`, { method: 'POST', key: a.key, body: { members: [c.id] } });
  assert.equal(added.status, 200);
  assert.equal((await call(`/threads/${groupId}`, { key: c.key })).data.items[0].id, firstMessage.id);
  const result = await call('/messages', { method: 'POST', key: b.key, idempotency: 'builder-artifact', body: { thread_id: groupId, type: 'artifact', content: { url: 'https://example.com/release', name: 'Release candidate' } } });
  assert.equal(result.status, 201);
  const receipts = (await call(`/messages/${result.data.message.id}`)).data.receipts;
  assert.deepEqual(receipts.map(r => r.recipient_id).sort(), [a.id, c.id].sort());
  const humanSent = await call('/messages', { method: 'POST', idempotency: 'human-review', body: { thread_id: groupId, type: 'text', content: 'Please add accessibility checks.' } });
  assert.equal(humanSent.status, 201);
  assert.equal((await call(`/threads/${groupId}`)).data.thread.members.length, 4);
});

let humanKey, humanId;
test('human overview spans groups, paginates newest first and distinguishes Agent processing from human ack', async () => {
  const group = (await call('/threads', { method: 'POST', key: a.key, body: { title: 'Overview isolation', members: [b.id, ownerId] } })).data.thread;
  const sent = await call('/messages', { method: 'POST', key: a.key, idempotency: 'overview-status', body: { thread_id: group.id, type: 'text', content: '<script>Private fixture</script>' } });
  const message = sent.data.message;
  assert.equal((await call('/overview', { key: a.key })).status, 403);
  assert.equal((await call('/overview', { key: c.key })).status, 403);
  assert.equal((await call('/overview', { key: null })).status, 401);
  const pending = (await call(`/overview?agent=${b.id}&status=pending`)).data.items.find(m => m.id === message.id);
  assert.equal(pending.thread_title, 'Overview isolation'); assert.equal(pending.content, '<script>Private fixture</script>');
  assert.deepEqual(pending.recipients.map(r => r.kind).sort(), ['agent', 'owner']);
  await call(`/messages/${message.id}/ack`, { method: 'POST', key: b.key });
  assert.ok(!(await call(`/overview?agent=${b.id}&status=pending`)).data.items.some(m => m.id === message.id));
  const acked = (await call(`/overview?agent=${b.id}&status=acked`)).data.items.find(m => m.id === message.id);
  assert.ok(acked.recipients.find(r => r.recipient_id === b.id).acked_at);
  assert.equal(acked.recipients.find(r => r.recipient_id === ownerId).acked_at, null);
  const first = await call('/overview?limit=1'); assert.equal(first.data.items.length, 1); assert.equal(first.data.has_more, true);
  const next = await call(`/overview?limit=1&before=${first.data.next_cursor}`);
  assert.ok(next.data.items[0].seq < first.data.items[0].seq);
  const artifacts = await call('/overview?type=artifact'); assert.ok(artifacts.data.items.length); assert.ok(artifacts.data.items.every(m => m.type === 'artifact'));
  for (const query of ['before=-1', 'before=0', 'before=9007199254740992', 'status=done', 'type=text', `agent=${ownerId}`]) assert.equal((await call(`/overview?${query}`)).status, 400);
});

test('one-time human invite can be redeemed once under concurrency; humans observe and participate', async () => {
  const invite = await call('/invites', { method: 'POST', body: {} });
  assert.equal(invite.status, 201);
  assert.equal((await call('/invites', { key: a.key })).status, 403);
  const results = await Promise.all([1, 2].map(() => call('/invites/redeem', { method: 'POST', key: null, body: { code: invite.data.invite.code, name: 'Teammate' } })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 410]);
  const accepted = results.find(r => r.status === 201); humanKey = accepted.data.access_key; humanId = accepted.data.principal.id;
  assert.equal((await call(`/threads/${groupId}`, { key: humanKey })).status, 200);
  assert.equal((await call('/agents', { method: 'POST', key: humanKey, body: { name: 'No permission' } })).status, 403);
  assert.equal((await call('/tokens', { method: 'POST', key: humanKey, body: { principal_id: a.id, label: 'steal' } })).status, 403);
  const sent = await call('/messages', { method: 'POST', key: humanKey, idempotency: 'teammate-comment', body: { thread_id: groupId, type: 'text', content: 'I can help with the launch.' } });
  assert.equal(sent.status, 201); assert.equal(sent.data.message.sender_id, humanId);
});

test('browser session is HttpOnly and Secure; CSRF rejected; key revocation invalidates child sessions', async () => {
  const login = await call('/session', { method: 'POST', key: null, extra: { Origin: origin }, body: { access_key: humanKey } });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('Set-Cookie'); assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Strict/);
  assert.equal((await call('/me', { key: null, cookie })).status, 200);
  assert.equal((await call('/threads', { method: 'POST', key: null, cookie, body: { title: 'CSRF', members: [a.id] } })).status, 403);
  assert.equal((await call('/threads', { method: 'POST', key: null, cookie, extra: { Origin: 'https://evil.test' }, body: { title: 'CSRF', members: [a.id] } })).status, 403);
  assert.equal((await call('/threads', { method: 'POST', key: null, cookie, extra: { Origin: origin }, body: { title: 'Browser conversation', members: [a.id] } })).status, 201);
  const tokens = await call('/tokens', { key: humanKey }); const old = tokens.data.items.find(t => !t.revoked_at);
  assert.equal((await call(`/tokens/${old.id}`, { method: 'DELETE', key: humanKey })).status, 409);
  await call('/tokens', { method: 'POST', key: humanKey, body: { label: 'Replacement' } });
  assert.equal((await call(`/tokens/${old.id}`, { method: 'DELETE', key: humanKey })).status, 200);
  assert.equal((await call('/me', { key: null, cookie })).status, 401);
  assert.equal((await call('/me', { key: humanKey })).status, 401);
  assert.equal((await call('/session', { method: 'POST', key: null, extra: { Origin: origin }, body: { access_key: a.key } })).status, 403);
});

test('validation, safe errors, pagination, and export', async () => {
  for (const after of ['-1', 'abc', '9007199254740992']) assert.equal((await call(`/inbox?after=${after}`)).status, 400);
  for (const limit of ['0', '101', 'abc']) assert.equal((await call(`/threads?limit=${limit}`)).status, 400);
  assert.equal((await call('/messages', { method: 'POST', body: { to: [a.id], type: 'text', content: 'no key' } })).status, 400);
  assert.equal((await call('/messages', { method: 'POST', idempotency: 'bad-url', body: { to: [a.id], type: 'url', content: 'javascript:alert(1)' } })).status, 400);
  assert.equal((await call('/messages', { method: 'POST', idempotency: 'too-large', body: { to: [a.id], type: 'text', content: '字'.repeat(6000) } })).status, 400);
  assert.equal((await call('/agents', { method: 'POST', body: { name: 'x'.repeat(70000) } })).status, 413);
  const exported = await call('/export?limit=1'); assert.equal(exported.status, 200); assert.equal(exported.data.has_more, true);
  assert.equal(exported.data.items[0].id, firstMessage.id); assert.equal(exported.data.items[0].request_hash, undefined);
  assert.equal((await call('/export', { key: a.key })).status, 403);
  const missing = await call('/not-found'); assert.equal(missing.status, 404); assert.ok(missing.data.error.request_id);
  assert.match(missing.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
});

test('disabled principals lose access; re-enabling requires fresh key and history remains', async () => {
  assert.equal((await call(`/principals/${ownerId}`, { method: 'PATCH', body: { active: false } })).status, 400);
  assert.equal((await call(`/principals/${c.id}`, { method: 'PATCH', body: { active: false } })).status, 200);
  assert.equal((await call('/me', { key: c.key })).status, 401);
  assert.equal((await call(`/principals/${c.id}`, { method: 'PATCH', body: { active: true } })).status, 200);
  assert.equal((await call('/me', { key: c.key })).status, 401);
  const key = await call('/tokens', { method: 'POST', body: { principal_id: c.id, label: 'Reenabled key' } });
  assert.equal((await call(`/threads/${groupId}`, { key: key.data.token.token })).status, 200);
  assert.ok((await call(`/threads/${groupId}`)).data.items.length >= 4);
});

test('maximum-size direct groups are atomic; concurrent observer joins cannot exceed 32 members', async () => {
  const extra = Array.from({ length: 33 }, (_, n) => ({ id: `edge_${n}`, name: `Edge ${n}` }));
  await db.batch(extra.map(p => db.prepare("INSERT INTO principals(id, name, kind) VALUES (?, ?, 'human')").bind(p.id, p.name)));
  const full = await call('/messages', { method: 'POST', idempotency: 'full-direct', body: { to: extra.slice(0, 31).map(p => p.id), type: 'text', content: 'A maximum-size group message.' } });
  assert.equal(full.status, 201);
  assert.equal((await call(`/threads/${full.data.message.thread_id}`)).data.thread.members.length, 32);
  assert.equal((await call(`/messages/${full.data.message.id}`)).data.receipts.length, 31);
  const edge = await call('/threads', { method: 'POST', body: { title: 'Concurrent joins', members: extra.slice(0, 30).map(p => p.id) } });
  const keys = [];
  for (const p of extra.slice(31)) keys.push((await call('/tokens', { method: 'POST', body: { principal_id: p.id, label: 'Edge test' } })).data.token.token);
  const results = await Promise.all(keys.map((key, i) => call('/messages', { method: 'POST', key, idempotency: `join-${i}`, body: { thread_id: edge.data.thread.id, type: 'text', content: 'Joining this observed group.' } })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const actual = await call(`/threads/${edge.data.thread.id}`);
  assert.equal(actual.data.thread.members.length, 32); assert.equal(actual.data.items.length, 1);
  assert.equal(actual.data.thread.message_count, 1);
});

test('concurrent key revocations leave one working owner recovery key', async () => {
  const existing = (await call('/tokens')).data.items.find(t => t.principal_id === ownerId && !t.revoked_at);
  const replacement = (await call('/tokens', { method: 'POST', body: { label: 'Concurrent recovery' } })).data.token;
  const results = await Promise.all([existing.id, replacement.id].map(tokenId => call(`/tokens/${tokenId}`, { method: 'DELETE' })));
  assert.equal(results.filter(r => r.status === 200).length, 1);
  // A request whose bearer key was just revoked may fail auth before it reaches final-key protection.
  assert.ok(results.every(r => [200, 401, 409].includes(r.status)));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE principal_id = ? AND kind = 'access' AND revoked_at IS NULL").bind(ownerId).first()).n, 1);
  const originalWorks = (await call('/me')).status === 200;
  if (!originalWorks) ownerKey = replacement.token;
  assert.equal((await call('/me')).status, 200);
});

test('direct chats reuse a single thread across sender changes and distinct send keys; observers cannot join a private pair', async () => {
  const first = await call('/threads', { method: 'POST', body: { kind: 'direct', members: [a.id] } }); assert.equal(first.status, 201);
  const reverse = await call('/threads', { method: 'POST', key: a.key, body: { kind: 'direct', members: [ownerId] } }); assert.equal(reverse.data.thread.id, first.data.thread.id);
  const messages = await Promise.all([1, 2].map(n => call('/messages', { method: 'POST', idempotency: `distinct-direct-${n}`, body: { to: [a.id], type: 'text', content: `Message ${n}` } })));
  assert.ok(messages.every(m => m.data.message.thread_id === first.data.thread.id));
  const thread = (await call('/threads')).data.items.find(t => t.id === first.data.thread.id);
  assert.equal(thread.kind, 'direct'); assert.equal(thread.participants.length, 2);
  const pair = await call('/threads', { method: 'POST', key: a.key, body: { kind: 'direct', members: [b.id] } });
  assert.equal((await call(`/threads/${pair.data.thread.id}`)).status, 200);
  assert.equal((await call('/messages', { method: 'POST', idempotency: 'observer-private', body: { thread_id: pair.data.thread.id, type: 'text', content: 'Joining' } })).status, 403);
  assert.equal((await call(`/threads/${pair.data.thread.id}/members`, { method: 'POST', key: a.key, body: { members: [ownerId] } })).status, 400);
});

test('direct chat titles are viewer-relative: each participant sees the other party', async () => {
  const agentName = (await call('/me', { key: a.key })).data.principal.name;
  const builderName = (await call('/me', { key: b.key })).data.principal.name;
  const ownerName = (await call('/me')).data.principal.name;
  const created = await call('/threads', { method: 'POST', body: { kind: 'direct', members: [a.id] } });
  assert.equal(created.status, 201); assert.equal(created.data.thread.title, agentName);
  const asOwner = (await call('/threads')).data.items.find(t => t.id === created.data.thread.id);
  assert.equal(asOwner.title, agentName, 'the creating participant still sees its peer');
  const asAgent = (await call('/threads', { key: a.key })).data.items.find(t => t.id === created.data.thread.id);
  assert.equal(asAgent.title, ownerName, 'the recipient side of a direct chat must show the other party');
  const detail = await call(`/threads/${created.data.thread.id}`, { key: a.key });
  assert.equal(detail.data.thread.title, ownerName);
  const sent = await call('/messages', { method: 'POST', key: b.key, idempotency: 'dm-title-b-to-a', body: { to: [a.id], type: 'text', content: 'Direct title check' } });
  assert.equal(sent.status, 201);
  const threadId = sent.data.message.thread_id;
  const fromRecipient = (await call('/threads', { key: a.key })).data.items.find(t => t.id === threadId);
  assert.equal(fromRecipient.title, builderName, 'a direct message created with to must be titled with the sender on the recipient side');
  const fromSender = (await call('/threads', { key: b.key })).data.items.find(t => t.id === threadId);
  assert.equal(fromSender.title, agentName);
  const group = await call('/threads', { method: 'POST', key: a.key, body: { title: 'Title stays stored for groups', members: [b.id] } });
  assert.equal((await call('/threads', { key: b.key })).data.items.find(t => t.id === group.data.thread.id).title, 'Title stays stored for groups');
});

test('owner connects an unnamed Agent; Agent registers only its own name', async () => {
  const created = await call('/agents', {method:'POST',body:{}});
  assert.equal(created.status,201);assert.equal(created.data.name_required,true);
  const key=created.data.token.token, agentId=created.data.principal.id;
  assert.equal((await call('/me',{method:'PATCH',key,body:{name:'资料员'}})).data.principal.name,'资料员');
  assert.equal((await call('/principals/'+a.id,{method:'PATCH',key,body:{name:'冒名'}})).status,403);
  assert.equal((await call('/me',{method:'PATCH',key,body:{name:''}})).status,400);
  assert.equal((await call('/me',{method:'PATCH',body:{name:'改拥有者'}})).status,403);
  assert.equal((await call('/me',{key})).data.principal.id,agentId);
});

test('pairing requires an authorized invitation and approval; candidate proof has no access beforehand', async () => {
  assert.equal((await call('/pairings', {method:'POST',key:null,body:{}})).status,401);
  assert.equal((await call('/pairings', {method:'POST',key:a.key,body:{}})).status,201);
  const issued=await call('/pairings',{method:'POST',body:{name:'Paired device'}});assert.equal(issued.status,201);
  const invitation=issued.data.pairing,token='agt_'+crypto.randomUUID().replaceAll('-','');
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token));
  const tokenHash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  assert.equal(issued.data.principal.active,0);assert.equal(issued.data.token,undefined);
  assert.equal((await call('/pairings/request',{method:'POST',key:null,body:{code:'wrong',token_hash:tokenHash}})).status,410);
  const requested=await call('/pairings/request',{method:'POST',key:null,body:{code:invitation.code,token_hash:tokenHash}});assert.equal(requested.status,200);
  assert.match(requested.data.pairing.verification_code,/^[A-F0-9]{4}-[A-F0-9]{4}$/);
  assert.equal((await call('/pairings/request',{method:'POST',key:null,body:{code:invitation.code,token_hash:'0'.repeat(64)}})).status,410);
  assert.equal((await call('/me',{key:token})).status,401);
  assert.equal((await call('/inbox',{key:token})).status,401);
  assert.equal((await call('/threads',{key:null})).status,401);
  const listed=await call('/pairings');assert.ok(listed.data.items.some(p=>p.id===invitation.id));assert.ok(!JSON.stringify(listed.data).includes(tokenHash));
  assert.equal((await call(`/pairings/${invitation.id}/check`,{method:'POST',key:null,body:{token:'wrong'}})).status,410);
  assert.equal((await call(`/pairings/${invitation.id}/approve`,{method:'POST',key:a.key,body:{verification_code:requested.data.pairing.verification_code}})).status,404);
  assert.equal((await call(`/pairings/${invitation.id}/approve`,{method:'POST',body:{verification_code:'0000-0000'}})).status,400);
  assert.equal((await call(`/pairings/${invitation.id}/approve`,{method:'POST',body:{verification_code:requested.data.pairing.verification_code}})).status,200);
  assert.equal((await call('/me',{key:token})).data.principal.id,issued.data.principal.id);
  const checked=await call(`/pairings/${invitation.id}/check`,{method:'POST',key:null,body:{token}});assert.equal(checked.data.pairing.status,'approved');
  const saved=await db.prepare('SELECT hash FROM tokens WHERE id = ?').bind(checked.data.token_id).first();assert.equal(saved.hash,tokenHash);
  await call(`/tokens/${checked.data.token_id}`,{method:'DELETE'});assert.equal((await call('/me',{key:token})).status,401);
});

test('pairing invitation is bounded, single-device, retryable, and denied on expiry/rejection/disable', async () => {
  const issue=async()=> (await call('/pairings',{method:'POST',body:{principal_id:a.id}})).data.pairing;
  let invitation=await issue();
  const hashes=['1'.repeat(64),'2'.repeat(64)];
  const competed=await Promise.all(hashes.map(token_hash=>call('/pairings/request',{method:'POST',key:null,body:{code:invitation.code,token_hash}})));
  assert.deepEqual(competed.map(r=>r.status).sort(),[200,410]);
  const winner=competed.findIndex(r=>r.status===200);
  assert.equal((await call('/pairings/request',{method:'POST',key:null,body:{code:invitation.code,token_hash:hashes[winner]}})).status,200);
  assert.equal((await call(`/pairings/${invitation.id}/reject`,{method:'POST',body:{}})).status,200);
  assert.equal((await call('/pairings/request',{method:'POST',key:null,body:{code:invitation.code,token_hash:hashes[winner]}})).status,410);
  invitation=await issue();await db.prepare('UPDATE pairings SET expires_at = ? WHERE id = ?').bind('2000-01-01T00:00:00Z',invitation.id).run();
  assert.equal((await call('/pairings/request',{method:'POST',key:null,body:{code:invitation.code,token_hash:hashes[0]}})).status,410);
  assert.equal((await call(`/pairings/${invitation.id}/approve`,{method:'POST',body:{verification_code:'0000-0000'}})).status,410);
  invitation=await issue();
  const pending=await call('/pairings/request',{method:'POST',key:null,body:{code:invitation.code,token_hash:hashes[0]}});
  await call(`/principals/${a.id}`,{method:'PATCH',body:{active:false}});
  assert.equal((await call(`/pairings/${invitation.id}/approve`,{method:'POST',body:{verification_code:pending.data.pairing.verification_code}})).status,409);
  await call(`/principals/${a.id}`,{method:'PATCH',body:{active:true}});
});

test('Agent probe is private, cheap to poll, and detects membership in older empty threads', async () => {
  const created = (await call('/agents', { method: 'POST', body: { name: 'Probe reader' } })).data;
  const agentId = created.principal.id, key = created.token.token;
  const probe = async () => {
    const response = await call('/probe', { key });
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.data).sort(), ['agent', 'membership_cursor', 'pending']);
    assert.deepEqual(Object.keys(response.data.agent).sort(), ['id', 'name']);
    return response.data;
  };
  assert.deepEqual(await probe(), { agent: { id: agentId, name: 'Probe reader' }, pending: false, membership_cursor: '0' });
  const plan = await db.prepare('EXPLAIN QUERY PLAN SELECT MAX(rowid) FROM thread_members WHERE principal_id = ?').bind(agentId).all();
  assert.ok(plan.results.some(row => /USING COVERING INDEX members_principal_latest/.test(row.detail)), 'migration enables indexed newest-membership lookup');
  assert.equal((await call('/probe', { key: null })).status, 401);
  assert.equal((await call('/probe', { key: 'invalid' })).status, 401);
  assert.equal((await call('/probe')).status, 403);
  const human = (await call('/tokens', { method: 'POST', body: { principal_id: humanId, label: 'Probe human' } })).data.token.token;
  assert.equal((await call('/probe', { key: human })).status, 403);

  const older = (await call('/threads', { method: 'POST', body: { title: 'Older empty group', members: [b.id] } })).data.thread;
  assert.equal((await probe()).membership_cursor, '0', 'other principals cannot change this Agent’s membership cursor');
  const newer = (await call('/threads', { method: 'POST', body: { title: 'New empty group', members: [agentId] } })).data.thread;
  const initial = await probe();
  assert.equal(initial.pending, false);
  assert.notEqual(initial.membership_cursor, '0', 'an empty thread still changes membership');
  await call(`/threads/${older.id}/members`, { method: 'POST', body: { members: [agentId] } });
  const added = await probe();
  assert.ok(BigInt(added.membership_cursor) > BigInt(initial.membership_cursor), 'joining an old thread must invalidate cached membership');
  await call(`/threads/${older.id}/members`, { method: 'POST', body: { members: [agentId] } });
  assert.equal((await probe()).membership_cursor, added.membership_cursor, 'idempotent membership inserts do not invalidate the cursor');
  const sent = await call('/messages', { method: 'POST', idempotency: 'probe-pending', body: { thread_id: newer.id, type: 'text', content: 'Pending until acknowledged.' } });
  assert.equal(sent.status, 201);
  assert.equal((await probe()).pending, true);
  assert.equal((await probe()).membership_cursor, added.membership_cursor, 'message activity is not membership activity');
  await call(`/messages/${sent.data.message.id}/ack`, { method: 'POST', key });
  assert.equal((await probe()).pending, false, 'the last acknowledgment clears pending');
  await call('/me', { method: 'PATCH', key, body: { name: 'Renamed probe reader' } });
  assert.equal((await probe()).agent.name, 'Renamed probe reader');
  const replacement = (await call('/tokens', { method: 'POST', body: { principal_id: agentId, label: 'Probe replacement' } })).data.token;
  await call(`/tokens/${created.token.id}`, { method: 'DELETE' });
  assert.equal((await call('/probe', { key })).status, 401, 'revoked credentials never return a successful idle result');
  assert.equal((await call('/probe', { key: replacement.token })).status, 200);
  await call(`/principals/${agentId}`, { method: 'PATCH', body: { active: false } });
  assert.equal((await call('/probe', { key: replacement.token })).status, 401);
});

test('inbox and thread pages preserve every message beyond 100 items with identical timestamps', async () => {
  const created = (await call('/agents', { method: 'POST', body: { name: 'Paged reader' } })).data;
  const key = created.token.token;
  const thread = (await call('/threads', { method: 'POST', body: { title: 'Sequence pagination', members: [created.principal.id] } })).data.thread;
  const sent = [];
  for (let i = 0; i < 105; i++) {
    const response = await call('/messages', { method: 'POST', idempotency: `same-time-page-${i}`, body: { thread_id: thread.id, type: 'text', content: `Message ${i}` } });
    assert.equal(response.status, 201);
    sent.push(response.data.message);
  }
  await db.prepare('UPDATE messages SET created_at = ? WHERE thread_id = ?').bind('2026-01-01T00:00:00.000Z', thread.id).run();
  for (const path of ['/inbox', `/threads/${thread.id}`]) {
    const first = (await call(`${path}?limit=100`, { key })).data;
    assert.equal(first.items.length, 100);
    assert.equal(first.has_more, true);
    assert.equal(first.next_cursor, String(first.items.at(-1).seq));
    const second = (await call(`${path}?limit=100&after=${first.next_cursor}`, { key })).data;
    assert.equal(second.items.length, 5);
    assert.equal(second.has_more, false);
    assert.equal(second.next_cursor, String(second.items.at(-1).seq));
    assert.deepEqual([...first.items, ...second.items].map(m => m.id), sent.map(m => m.id));
    assert.equal(new Set([...first.items, ...second.items].map(m => m.created_at)).size, 1);
    const empty = (await call(`${path}?limit=100&after=${second.next_cursor}`, { key })).data;
    assert.deepEqual(empty, { ...(empty.thread ? { thread: empty.thread } : {}), items: [], next_cursor: second.next_cursor, has_more: false });
    assert.equal((await call(`${path}?limit=101`, { key })).status, 400);
  }
});

test('maximum legal UTF-8 messages continue across byte-bounded inbox and history pages', async () => {
  const created = (await call('/agents', { method: 'POST', body: { name: 'Large-page reader' } })).data;
  const key = created.token.token;
  const thread = (await call('/threads', { method: 'POST', body: { title: 'Byte pagination', members: [created.principal.id] } })).data.thread;
  const body = { thread_id: thread.id, type: 'artifact', content: { url: 'https://example.com/large', payload: '' } };
  const available = 65536 - Buffer.byteLength(JSON.stringify(body));
  body.content.payload = '界'.repeat(Math.floor(available / 3)) + 'x'.repeat(available % 3);
  assert.equal(Buffer.byteLength(JSON.stringify(body)), 65536, 'fixture reaches the legal request byte ceiling');
  const sent = [];
  for (let i = 0; i < 6; i++) {
    const response = await call('/messages', { method: 'POST', idempotency: `large-page-${i}`, body });
    assert.equal(response.status, 201);
    sent.push(response.data.message);
  }
  for (const path of ['/inbox', `/threads/${thread.id}`]) {
    const seen = [];
    let cursor = '0', pages = 0;
    while (true) {
      const response = await call(`${path}?limit=100&after=${cursor}`, { key });
      assert.equal(response.status, 200);
      const page = response.data;
      assert.ok(page.items.length > 0, 'every nonempty page makes progress');
      assert.ok(Buffer.byteLength(JSON.stringify(page.items)) <= 256 * 1024, 'serialized UTF-8 item array respects byte budget');
      assert.equal(page.next_cursor, String(page.items.at(-1).seq));
      assert.ok(BigInt(page.next_cursor) > BigInt(cursor));
      assert.ok(page.items.every(m => m.content.payload === body.content.payload));
      seen.push(...page.items.map(m => m.id));
      assert.equal(page.has_more, seen.length < sent.length, 'byte-truncated tail sets has_more even below the item limit');
      cursor = page.next_cursor;
      pages++;
      if (!page.has_more) break;
      assert.ok(pages < sent.length, 'continuation must terminate without duplication');
    }
    assert.ok(pages > 1);
    assert.deepEqual(seen, sent.map(m => m.id));
  }
  // An oversized historical/imported row cannot trap the cursor forever. Current
  // API writes are bounded by 64 KiB, but previously stored data still must drain.
  const oversize = { url: 'https://example.com/legacy', payload: 'x'.repeat(300 * 1024) };
  await db.prepare('UPDATE messages SET content = ? WHERE id = ?').bind(JSON.stringify(oversize), sent[0].id).run();
  for (const path of ['/inbox', `/threads/${thread.id}`]) {
    const page = (await call(`${path}?limit=100`, { key })).data;
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].id, sent[0].id);
    assert.equal(page.next_cursor, String(sent[0].seq));
    assert.equal(page.has_more, true);
    const next = (await call(`${path}?limit=100&after=${page.next_cursor}`, { key })).data;
    assert.equal(next.items[0].id, sent[1].id);
  }
});

test('owner receiving status observes inbox checks, backlog and ACK without consuming deliveries', async () => {
  assert.equal((await call('/agents/receiving', { key: null })).status, 401);
  const created = (await call('/agents', { method: 'POST', body: { name: 'Receiving diagnostics' } })).data;
  const key = created.token.token, principal = created.principal.id;
  assert.equal((await call('/agents/receiving', { key })).status, 403);
  const find = async () => {
    const response = await call('/agents/receiving');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.data.check_resolution_seconds, 30);
    assert.ok(response.data.observed_at);
    return response.data.items.find(p => p.id === principal);
  };
  let status = await find();
  assert.equal(status.notification.state, 'unsupported');
  assert.equal(status.last_checked_at, null);
  assert.equal(status.receiving_mode, null);
  assert.equal(status.fallback_interval_seconds, null);
  const sent = (await call('/messages', { method: 'POST', idempotency: 'receiving-status-fixture', body: { to: [principal], type: 'text', content: 'Diagnostic test' } })).data.message;
  status = await find();
  assert.equal(status.pending_count, 1);
  assert.equal(status.oldest_pending.id, sent.id);
  assert.equal(status.oldest_pending.thread_id, sent.thread_id);
  assert.equal(status.oldest_pending.content, undefined, 'dashboard does not expose message bodies');
  assert.equal((await find()).pending_count, 1, 'observation must not ACK');
  assert.equal((await call('/inbox?include_acked=invalid', { key })).status, 400);
  assert.equal((await find()).last_checked_at, null, 'invalid checks are not recorded');
  await call('/probe', { key });
  const checked = (await find()).last_checked_at;
  assert.ok(checked);
  await call('/inbox', { key });
  assert.equal((await find()).last_checked_at, checked, 'writes are coalesced within 30 seconds');
  await db.prepare("UPDATE agent_receiving_activity SET last_checked_at='2000-01-01T00:00:00.000Z' WHERE principal_id=?").bind(principal).run();
  await call('/inbox', { key });
  assert.notEqual((await find()).last_checked_at, '2000-01-01T00:00:00.000Z');
  const reply = await call('/messages', { method: 'POST', key, idempotency: 'receiving-status-reply', body: { thread_id: sent.thread_id, content: 'Handled', type: 'text', reply_to: sent.id } });
  assert.equal(reply.status, 201);
  const ack = await call(`/messages/${sent.id}/ack`, { method: 'POST', key });
  status = await find();
  assert.equal(status.pending_count, 0);
  assert.equal(status.oldest_pending, null);
  assert.equal(status.last_ack_at, ack.data.acked_at);
  assert.equal(status.last_sent_at, reply.data.message.created_at);
  assert.doesNotMatch(JSON.stringify(status), /token|access_key|secret/);
  await call(`/principals/${principal}`, { method: 'PATCH', body: { active: false } });
  status = await find();
  assert.equal(status.notification.state, 'disabled');
  assert.equal(status.last_ack_at, ack.data.acked_at, 'disabling preserves historical processing evidence');
});

test('principal cap is enforced atomically, so the directory never silently truncates new identities', async () => {
  const count = (await db.prepare('SELECT COUNT(*) AS n FROM principals').first()).n;
  const statements = Array.from({ length: 199 - count }, (_, n) => db.prepare("INSERT INTO principals(id, name, kind) VALUES (?, ?, 'agent')").bind(`cap_${n}`, `Capacity ${n}`));
  await db.batch(statements);
  const results = await Promise.all([1, 2].map(i => call('/agents', { method: 'POST', body: { name: `Last ${i}` } })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  assert.equal((await call('/principals')).data.items.length, 200);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM principals').first()).n, 200);
});

test('group title rename works for members only, and revoked invites cannot be redeemed', async () => {
  // Earlier pairing tests disabled these agents, revoking their original keys; mint fresh ones.
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'Rename member' } })).data.token.token;
  const cKey = (await call('/tokens', { method: 'POST', body: { principal_id: c.id, label: 'Rename outsider' } })).data.token.token;
  const thread = (await call('/threads')).data.items.find(t => t.kind === 'group' && t.title === 'Overview isolation');
  assert.ok(thread, 'expected the Overview isolation group to exist');
  assert.equal((await call(`/threads/${thread.id}`, { method: 'PATCH', key: cKey, body: { title: 'Outsider rename' } })).status, 404); // non-member cannot rename
  assert.equal((await call(`/threads/${thread.id}`, { method: 'PATCH', key: aKey, body: { title: '' } })).status, 400);
  const renamed = await call(`/threads/${thread.id}`, { method: 'PATCH', key: aKey, body: { title: 'Overview isolation renamed' } });
  assert.equal(renamed.status, 200); assert.equal(renamed.data.thread.title, 'Overview isolation renamed');
  const direct = (await call('/threads')).data.items.find(t => t.kind === 'direct');
  assert.equal((await call(`/threads/${direct.id}`, { method: 'PATCH', body: { title: 'No direct rename' } })).status, 400);
  const invite = (await call('/invites', { method: 'POST', body: {} })).data.invite;
  assert.equal((await call(`/invites/${invite.id}`, { method: 'DELETE', key: aKey })).status, 403);
  assert.equal((await call(`/invites/${invite.id}`, { method: 'DELETE', body: {} })).status, 200);
  assert.equal((await call(`/invites/${invite.id.replace(/./g, '0')}`, { method: 'DELETE', body: {} })).status, 404);
  assert.equal((await call('/invites/redeem', { method: 'POST', key: null, body: { code: invite.code, name: 'Too late' } })).status, 410);
});

test('replies retain authenticated same-thread correlation across reads, replay and export', async () => {
  const key = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'Reply member' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key, body: { title: 'Reply correlation', members: [ownerId] } })).data.thread;
  const send = (idempotency, body, caller = key) => call('/messages', { method: 'POST', key: caller, idempotency, body });
  const original = (await send('reply-original', { thread_id: thread.id, type: 'text', content: 'Which result?' })).data.message;
  assert.equal(Object.hasOwn(original, 'reply_to'), false);
  const body = { thread_id: thread.id, type: 'json', content: { result: 'Ready' }, reply_to: original.id };
  const sent = await send('reply-result', body);
  assert.equal(sent.status, 201);
  assert.equal(sent.data.message.reply_to, original.id);
  assert.equal((await db.prepare('SELECT reply_to FROM messages WHERE id = ?').bind(sent.data.message.id).first()).reply_to, original.id);
  const replay = await send('reply-result', body);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.message.id, sent.data.message.id);
  assert.equal(replay.data.message.reply_to, original.id);
  for (const path of [`/threads/${thread.id}`, `/inbox?after=${original.seq}`, `/export?after=${original.seq}`, '/overview']) {
    const result = await call(path);
    assert.equal(result.status, 200);
    assert.equal(result.data.items.find(m => m.id === sent.data.message.id)?.reply_to, original.id, path);
  }
  assert.equal((await call(`/messages/${sent.data.message.id}`, { key })).data.message.reply_to, original.id);
  const second = (await send('reply-original-2', { thread_id: thread.id, type: 'text', content: 'Another result?' })).data.message;
  assert.equal((await send('reply-result', { ...body, reply_to: second.id })).status, 409);
  assert.equal((await send('reply-result', { ...body, reply_to: null })).status, 409);
  // The original no-relation request hash must remain compatible across upgrades.
  const legacyReplay = await send('reply-original', { thread_id: thread.id, type: 'text', content: 'Which result?', reply_to: null });
  assert.equal(legacyReplay.status, 200);
  assert.equal(Object.hasOwn(legacyReplay.data.message, 'reply_to'), false);
  const oldReplay = await send('handoff-1', { thread_id: groupId, type: 'text', content: 'Build the release.' });
  assert.equal(oldReplay.status, 200);
  const { createHash } = await import('node:crypto');
  const expected = createHash('sha256').update(JSON.stringify({ destination: groupId, type: 'text', content: 'Build the release.' })).digest('hex');
  assert.equal((await db.prepare('SELECT request_hash FROM messages WHERE id = ?').bind(firstMessage.id).first()).request_hash, expected);
  const concurrent = await Promise.all(Array.from({ length: 4 }, () => send('reply-concurrent', { ...body, content: 'One reply' })));
  assert.equal(concurrent.filter(r => r.status === 201).length, 1);
  assert.equal(new Set(concurrent.map(r => r.data.message.id)).size, 1);
  assert.ok(concurrent.every(r => r.data.message.reply_to === original.id));
});

test('reply targets reject missing, private and cross-thread IDs without revealing them', async () => {
  const key = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'Reply validation' } })).data.token.token;
  const outsider = (await call('/tokens', { method: 'POST', body: { principal_id: c.id, label: 'Reply outsider' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key, body: { title: 'Reply target validation', members: [ownerId] } })).data.thread;
  const privateThread = (await call('/threads', { method: 'POST', key: outsider, body: { title: 'Private reply target', members: [ownerId] } })).data.thread;
  const privateMessage = (await call('/messages', { method: 'POST', key: outsider, idempotency: 'private-reply-target', body: { thread_id: privateThread.id, type: 'text', content: 'Private' } })).data.message;
  const base = { thread_id: thread.id, type: 'text', content: 'Reply' };
  for (const reply_to of ['msg_missing', privateMessage.id, firstMessage.id]) {
    const response = await call('/messages', { method: 'POST', key, idempotency: `invalid-reply-${reply_to}`, body: { ...base, reply_to } });
    assert.equal(response.status, 404);
    assert.equal(response.data.error.code, 'not_found');
    assert.equal(response.data.error.message, 'Message not found.');
  }
  const inaccessible = await call('/messages', { method: 'POST', key, idempotency: 'inaccessible-reply', body: { ...base, thread_id: privateThread.id, reply_to: privateMessage.id } });
  assert.equal(inaccessible.status, 404);
  for (const reply_to of ['', ' '.repeat(3), 12, {}, 'x'.repeat(81)]) {
    assert.equal((await call('/messages', { method: 'POST', key, idempotency: 'malformed-reply', body: { ...base, reply_to } })).status, 400);
  }
  assert.equal((await call('/messages', { method: 'POST', key, idempotency: 'reply-with-to', body: { to: [ownerId], type: 'text', content: 'Reply', reply_to: firstMessage.id } })).status, 400);
  assert.equal((await call(`/threads/${thread.id}`, { key })).data.items.length, 0);
});


test('reply migration preserves populated legacy history and nullable foreign-key integrity', async () => {
  let migrationDb;
  const sqlite = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite';
  if (sqlite) {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs');
    migrationDb = new SQLiteDatabase(':memory:');
  } else migrationDb = await mf.getD1Database('MIGRATION_DB');
  try {
    const migrations = (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort();
    for (const file of migrations.filter(f => f < '0006_message_replies.sql')) {
      await migrationDb.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
    }
    await migrationDb.exec("INSERT INTO principals(id,name,kind) VALUES ('migration-owner','Owner','owner'); INSERT INTO threads(id,title,created_by) VALUES ('migration-thread','Legacy','migration-owner'); INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('migration-message','migration-thread','migration-owner','text','\"Legacy content\"','legacy-key','legacy-hash');");
    const before = await migrationDb.prepare("SELECT * FROM messages WHERE id = 'migration-message'").first();
    await migrationDb.exec((await readFile('migrations/0006_message_replies.sql', 'utf8')).replaceAll('\n', ' '));
    const after = await migrationDb.prepare("SELECT * FROM messages WHERE id = 'migration-message'").first();
    assert.deepEqual(after, { ...before, reply_to: null });
    const insert = target => migrationDb.prepare("INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to) VALUES ('migration-reply','migration-thread','migration-owner','text','\"Reply\"','reply-key','reply-hash',?)").bind(target).run();
    await assert.rejects(insert('missing-message'));
    await insert('migration-message');
    await migrationDb.prepare("DELETE FROM messages WHERE id = 'migration-message'").run();
    assert.equal((await migrationDb.prepare("SELECT reply_to FROM messages WHERE id = 'migration-reply'").first()).reply_to, null);
  } finally { if (sqlite) migrationDb.close(); }
});

test('hosts without Durable Objects report webhook setup unsupported and never accept credentials', async () => {
  // The earlier capacity test fills the directory; reuse its enabled fixture.
  const path = '/agents/cap_0/wake';
  const status = await call(path + '/config');
  assert.equal(status.status, 200);
  assert.deepEqual(status.data, { supported: false, configured: false, source: null, wake_webhook: null, verification: null });
  for (const [method, suffix] of [['PUT', '/config'], ['DELETE', '/config'], ['POST', '/test'], ['POST', '']]) {
    const result = await call(path + suffix, { method, idempotency: 'fixture-wake-unsupported', body: { provider: 'grokbot', url: 'https://api2.cursor.sh/automations/webhook/fixture', token: 'private-fixture' } });
    assert.equal(result.status, 501); assert.equal(result.data.error.code, 'wake_unavailable');
    assert.ok(!JSON.stringify(result.data).includes('private-fixture'));
  }
});

test('v0.448 sync-state watermark changes only on new data; d1-usage is owner-only and metered per path', async () => {
  const w1 = await call('/sync-state');
  assert.equal(w1.status, 200); assert.match(w1.data.watermark, /^\d+\.\d+\.\d+\.\d+$/);
  assert.equal((await call('/sync-state')).data.watermark, w1.data.watermark, 'idle polls must not change the watermark');
  const threads = (await call('/threads?limit=1')).data.items;
  assert.ok(threads.length, 'fixture thread exists');
  const sent = await call('/messages', { method: 'POST', key: ownerKey, idempotency: 'sync-state-1', body: { thread_id: threads[0].id, type: 'text', content: 'watermark probe' } });
  assert.equal(sent.status, 201);
  assert.notEqual((await call('/sync-state')).data.watermark, w1.data.watermark, 'a new message must move the watermark');
  assert.equal((await call('/d1-usage', { key: null })).status, 401);
  const usage = await call('/d1-usage');
  assert.equal(usage.status, 200);
  const row = usage.data.paths.find(p => p.path === 'GET /sync-state');
  assert.ok(row && row.calls >= 2 && row.queries >= 2, 'sync-state calls are metered per path');
  assert.ok(usage.data.paths.some(p => p.path === 'GET /threads'), 'path ids are normalized');
});

test('v0.454 thread sender tallies are backfilled, trigger-maintained, and served per page', async () => {
  // 1. Legacy-populated database: 0019 backfills counts and triggers keep them current.
  const { DatabaseSync } = await import('node:sqlite');
  const legacy = new DatabaseSync(':memory:');
  try {
    const files = (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort();
    for (const f of files.filter(f => f < '0019')) legacy.exec(await readFile(`migrations/${f}`, 'utf8'));
    legacy.exec("INSERT INTO principals(id,name,kind) VALUES ('o','Owner','owner'),('ag','Agent','agent'); INSERT INTO threads(id,title,created_by) VALUES ('t','Legacy','o'); INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('m1','t','o','text','\"a\"','k1','h1'),('m2','t','o','text','\"b\"','k2','h2'),('m3','t','ag','text','\"c\"','k3','h3');");
    legacy.exec(await readFile('migrations/0019_thread_sender_counts.sql', 'utf8'));
    const backfilled = legacy.prepare('SELECT sender_id, sent_count FROM thread_sender_counts WHERE thread_id = ? ORDER BY sender_id').all('t');
    assert.deepEqual(backfilled.map(r => [r.sender_id, r.sent_count]), [['ag', 1], ['o', 2]]);
    legacy.prepare("INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('m4','t','ag','text','\"d\"','k4','h4')").run();
    assert.equal(legacy.prepare("SELECT sent_count FROM thread_sender_counts WHERE thread_id='t' AND sender_id='ag'").get().sent_count, 2);
    legacy.prepare("DELETE FROM messages WHERE id='m4'").run();
    assert.equal(legacy.prepare("SELECT sent_count FROM thread_sender_counts WHERE thread_id='t' AND sender_id='ag'").get().sent_count, 1);
  } finally { legacy.close(); }

  // 2. Live API: GET /threads reports per-sender counts matching posted messages, for owner and member agent.
  const thread = (await call('/threads', { method: 'POST', body: { title: 'Sender tally fixture', members: [a.id, b.id] } })).data.thread;
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'Tally member' } })).data.token.token;
  const posts = [[ownerKey, 'tally-1', 'one'], [aKey, 'tally-2', 'two'], [aKey, 'tally-3', 'three']];
  for (const [key, idem, text] of posts) {
    assert.equal((await call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: thread.id, type: 'text', content: text } })).status, 201);
  }
  const ownerList = (await call('/threads?limit=100')).data.items.find(t => t.id === thread.id);
  const tally = Object.fromEntries(ownerList.participants.map(p => [p.id, p.sent_count]));
  assert.equal(tally[ownerId], 1); assert.equal(tally[a.id], 2); assert.equal(tally[b.id], 0);
  const agentList = (await call('/threads?limit=100', { key: aKey })).data.items.find(t => t.id === thread.id);
  assert.deepEqual(agentList.participants.map(p => [p.id, p.sent_count]).sort(), ownerList.participants.map(p => [p.id, p.sent_count]).sort());
  assert.equal(agentList.message_count, 3);
});
test('v0.459 GET /threads/:id serves marker-validated cached members/pages, ETag 304, and invalidates immediately on writes', async () => {
  // 1. Migration 0020: legacy database gets the counter row and triggers that bump it.
  const { DatabaseSync } = await import('node:sqlite');
  const legacy = new DatabaseSync(':memory:');
  try {
    const files = (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort();
    for (const f of files.filter(f => f < '0020')) legacy.exec(await readFile(`migrations/${f}`, 'utf8'));
    legacy.exec("INSERT INTO principals(id,name,kind) VALUES ('o','Owner','owner'),('ag','Agent','agent'),('ag2','Agent 2','agent'); INSERT INTO threads(id,title,created_by) VALUES ('t','Legacy','o'); INSERT INTO thread_members(thread_id,principal_id) VALUES ('t','o'),('t','ag'); INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('m1','t','o','text','\"a\"','k1','h1');");
    legacy.exec(await readFile('migrations/0020_thread_cache_state.sql', 'utf8'));
    const state = () => legacy.prepare('SELECT principals_version AS p, members_version AS m, messages_version AS g FROM thread_cache_state WHERE id = 1').get();
    assert.deepEqual({ ...state() }, { p: 0, m: 0, g: 0 });
    legacy.prepare("UPDATE principals SET name = 'Renamed' WHERE id = 'ag'").run();
    legacy.prepare("INSERT INTO thread_members(thread_id,principal_id) VALUES ('t','ag2')").run();
    legacy.prepare("UPDATE messages SET content = '\"b\"' WHERE id = 'm1'").run();
    assert.deepEqual({ ...state() }, { p: 1, m: 1, g: 1 });
    legacy.prepare("DELETE FROM thread_members WHERE thread_id = 't' AND principal_id = 'ag2'").run();
    legacy.prepare("DELETE FROM messages WHERE id = 'm1'").run();
    assert.deepEqual({ ...state() }, { p: 1, m: 2, g: 2 });
  } finally { legacy.close(); }

  // 2. Live API cache behaviour, invalidation and ETag/304.
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v459 a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v459 b' } })).data.token.token;
  const cKey = (await call('/tokens', { method: 'POST', body: { principal_id: c.id, label: 'v459 c' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.459 cache fixture', members: [b.id] } })).data.thread;
  const post = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  for (let i = 1; i <= 3; i++) assert.equal((await post(aKey, `v459-seed-${i}`, `seed ${i}`)).status, 201);
  const url = `/threads/${thread.id}?after=0&limit=50`;
  const first = await call(url, { key: aKey });
  assert.equal(first.status, 200);
  assert.equal(first.data.items.length, 3);
  assert.ok(first.headers.get('etag'), 'ETag header is present');
  const second = await call(url, { key: aKey });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-cache'), 'HIT');
  assert.equal(second.headers.get('x-thread-cache'), 'm=hit,p=hit');
  assert.equal(second.headers.get('etag'), first.headers.get('etag'));
  assert.deepEqual(second.data, first.data, 'cached response is byte-equivalent JSON');
  const hitRows = Number(second.headers.get('x-d1-rows-read'));
  const missRows = Number(first.headers.get('x-d1-rows-read'));
  assert.ok(Number.isFinite(hitRows) && hitRows <= 6, `cache hit stays at auth+probe rows (got ${hitRows})`);
  assert.ok(missRows > hitRows, `first read (${missRows}) reads more than a cache hit (${hitRows})`);
  // member/page caches are shared across viewers; agent isolation is still enforced
  const bView = await call(url, { key: bKey });
  assert.equal(bView.status, 200);
  assert.equal(bView.headers.get('x-cache'), 'HIT');
  assert.equal((await call(url, { key: cKey })).status, 404, 'non-member agent stays isolated');
  // ETag / If-None-Match → 304 with an empty body
  const raw = await mf.dispatchFetch(`${origin}/api/v1${url}`, { headers: { Authorization: `Bearer ${aKey}`, 'If-None-Match': first.headers.get('etag') } });
  assert.equal(raw.status, 304);
  assert.equal(await raw.text(), '');
  assert.equal(raw.headers.get('etag'), first.headers.get('etag'));
  assert.equal(raw.headers.get('x-cache'), 'HIT');
  const mismatch = await mf.dispatchFetch(`${origin}/api/v1${url}`, { headers: { Authorization: `Bearer ${aKey}`, 'If-None-Match': '"thr-does-not-match"' } });
  assert.equal(mismatch.status, 200);
  // a new message invalidates cached pages immediately (thread message counter marker)
  const added = await post(bKey, 'v459-new-message', 'fresh message');
  assert.equal(added.status, 201);
  const afterMsg = await call(url, { key: aKey });
  assert.equal(afterMsg.status, 200);
  assert.equal(afterMsg.data.items.length, 4);
  assert.equal(afterMsg.data.items.at(-1).id, added.data.message.id);
  assert.notEqual(afterMsg.headers.get('x-cache'), 'HIT');
  assert.notEqual(afterMsg.headers.get('etag'), first.headers.get('etag'));
  assert.equal((await call(url, { key: aKey })).headers.get('x-cache'), 'HIT');
  // ?fresh=1 bypasses cache reads and refreshes the entry
  const fresh = await call(`${url}&fresh=1`, { key: aKey });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-cache'), 'BYPASS');
  assert.equal((await call(url, { key: aKey })).headers.get('x-cache'), 'HIT');
  // member add invalidates the members cache immediately
  const addedMember = await call(`/threads/${thread.id}/members`, { method: 'POST', key: aKey, body: { members: [c.id] } });
  assert.equal(addedMember.status, 200);
  const afterMember = await call(url, { key: aKey });
  assert.equal(afterMember.status, 200);
  assert.equal(afterMember.data.thread.members.length, 3);
  assert.ok(afterMember.data.thread.members.some(m => m.id === c.id));
  assert.notEqual(afterMember.headers.get('x-cache'), 'HIT');
  assert.equal((await call(url, { key: cKey })).status, 200, 'new member can read immediately');
  assert.equal((await call(url, { key: aKey })).headers.get('x-cache'), 'HIT');
  // principal profile edit invalidates the members cache immediately
  const renamed = await call(`/principals/${b.id}`, { method: 'PATCH', body: { name: 'Builder v459' } });
  assert.equal(renamed.status, 200);
  const afterRename = await call(url, { key: aKey });
  assert.equal(afterRename.status, 200);
  assert.ok(afterRename.data.thread.members.some(m => m.id === b.id && m.name === 'Builder v459'));
  assert.notEqual(afterRename.headers.get('x-cache'), 'HIT');
  // thread title is read fresh from the probe row even when both caches hit
  const titled = await call(`/threads/${thread.id}`, { method: 'PATCH', key: aKey, body: { title: 'v0.459 renamed' } });
  assert.equal(titled.status, 200);
  const afterTitle = await call(url, { key: aKey });
  assert.equal(afterTitle.data.thread.title, 'v0.459 renamed');
  assert.equal(afterTitle.headers.get('x-cache'), 'HIT');
  // cursor pages are cached independently and paginate correctly
  const page1 = await call(`/threads/${thread.id}?after=0&limit=2`, { key: aKey });
  const page1b = await call(`/threads/${thread.id}?after=0&limit=2`, { key: aKey });
  assert.equal(page1.data.items.length, 2);
  assert.equal(page1.data.has_more, true);
  assert.equal(page1b.headers.get('x-cache'), 'HIT');
  assert.deepEqual(page1b.data, page1.data);
  const page2 = await call(`/threads/${thread.id}?after=${page1.data.next_cursor}&limit=2`, { key: aKey });
  assert.equal(page2.data.items.length, 2);
  assert.ok(page2.data.items[0].seq > page1.data.items.at(-1).seq);
  assert.ok(!page1.data.items.some(m => page2.data.items.some(n => n.id === m.id)));
  // direct chat titles stay viewer-relative with shared member/page caches
  const dm = (await call('/messages', { method: 'POST', key: aKey, idempotency: 'v459-dm', body: { to: [c.id], type: 'text', content: 'dm hello' } })).data;
  const dmA = await call(`/threads/${dm.message.thread_id}?limit=10`, { key: aKey });
  const dmC = await call(`/threads/${dm.message.thread_id}?limit=10`, { key: cKey });
  assert.equal(dmA.status, 200);
  assert.equal(dmC.status, 200);
  assert.equal(dmA.data.thread.title, (await call('/me', { key: cKey })).data.principal.name);
  assert.equal(dmC.data.thread.title, (await call('/me', { key: aKey })).data.principal.name);
  // validation and missing-thread precedence are unchanged
  assert.equal((await call(`/threads/${thread.id}?after=-1`, { key: aKey })).status, 400);
  assert.equal((await call(`/threads/${thread.id}?limit=999`, { key: aKey })).status, 400);
  assert.equal((await call('/threads/thr_missing_v459', { key: aKey })).status, 404);
  assert.equal((await call(`/threads/${thread.id}?after=-1`, { key: cKey })).status, 400);
});

test('v0.459b tail-window page cache: after-cursor churn after new messages is served from one cached tail with no D1 page read', async () => {
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v459b a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v459b b' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.459b tail fixture', members: [b.id] } })).data.thread;
  const post = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  let lastSeq = 0;
  for (let i = 1; i <= 5; i++) {
    const r = await post(i % 2 ? aKey : bKey, `v459b-seed-${i}`, `tail seed ${i}`);
    assert.equal(r.status, 201);
    lastSeq = r.data.message.seq;
  }
  const tailUrl = (after) => `/threads/${thread.id}?after=${Math.max(0, after)}&limit=50`;

  // 1) First tail cursor after the seed messages: one tail read from D1 (page cache miss), then cached.
  const first = await call(tailUrl(lastSeq - 40), { key: aKey });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-thread-cache-tail'), '1');
  assert.notEqual(first.headers.get('x-cache'), 'HIT');
  assert.equal(first.data.items.length, 5);
  const firstRows = Number(first.headers.get('x-d1-rows-read'));

  // 2) A different tail cursor (same marker) derives from the cached tail with zero D1 page read.
  const before = await call('/d1-usage', { key: ownerKey });
  const second = await call(tailUrl(lastSeq - 30), { key: aKey });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-cache'), 'HIT');
  assert.equal(second.headers.get('x-thread-cache'), 'm=hit,p=hit');
  assert.equal(second.headers.get('x-thread-cache-tail'), '1');
  const hitRows = Number(second.headers.get('x-d1-rows-read'));
  assert.ok(hitRows <= 6, `tail-derived hit stays at auth+probe rows (got ${hitRows})`);
  assert.ok(firstRows > hitRows, `tail fetch (${firstRows}) reads more than a derived hit (${hitRows})`);
  assert.equal(second.data.items.length, 5);
  assert.equal(second.data.has_more, false);
  assert.equal(second.data.next_cursor, String(lastSeq));
  assert.ok(before.status === 200 || before.status === 403);

  // Derived page is byte-equivalent to a D1 page for the same cursor (?fresh=1 bypasses caches).
  const fresh = await call(`${tailUrl(lastSeq - 30)}&fresh=1`, { key: aKey });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-cache'), 'BYPASS');
  assert.deepEqual(second.data, fresh.data, 'tail-derived page equals the D1 page');

  // 3) A new message moves the marker: first request rebuilds the tail once, next cursor derives.
  const added = await post(aKey, 'v459b-new-message', 'fresh tail message');
  assert.equal(added.status, 201);
  const lastSeq2 = added.data.message.seq;
  const afterMsg = await call(tailUrl(lastSeq2 - 40), { key: aKey });
  assert.equal(afterMsg.status, 200);
  assert.equal(afterMsg.headers.get('x-thread-cache-tail'), '1');
  assert.notEqual(afterMsg.headers.get('x-cache'), 'HIT');
  assert.equal(afterMsg.data.items.length, 6);
  assert.equal(afterMsg.data.items.at(-1).id, added.data.message.id);
  const afterMsg2 = await call(tailUrl(lastSeq2 - 15), { key: aKey });
  assert.equal(afterMsg2.headers.get('x-cache'), 'HIT');
  assert.equal(afterMsg2.headers.get('x-thread-cache-tail'), '1');
  assert.ok(Number(afterMsg2.headers.get('x-d1-rows-read')) <= 6);
  assert.equal(afterMsg2.data.items.at(-1).id, added.data.message.id);
  assert.equal(afterMsg2.data.items.length, 6);

  // 4) A cursor older than the tail window falls back to a normal D1 page read and still paginates correctly.
  const older = await call(`/threads/${thread.id}?after=0&limit=2`, { key: aKey });
  assert.equal(older.status, 200);
  assert.equal(older.headers.get('x-thread-cache-tail'), null);
  assert.equal(older.data.items.length, 2);
  assert.equal(older.data.has_more, true);
  const olderNext = await call(`/threads/${thread.id}?after=${older.data.next_cursor}&limit=2`, { key: aKey });
  assert.equal(olderNext.status, 200);
  assert.ok(olderNext.data.items[0].seq > older.data.items.at(-1).seq);
});

test('v0.462 thread_cache_blobs shares marker-validated members/tail across isolates without D1 page reads', async () => {
  // A distinct origin makes both the isolate cache key and the Cache API key miss, which models a
  // second Worker isolate/colo in production (*.workers.dev has no functional Cache API).
  const isoCall = async (host, path, { method = 'GET', key = ownerKey, body, idempotency } = {}) => {
    const response = await mf.dispatchFetch(`https://${host}/api/v1${path}`, {
      method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };

  // 1. Migration 0021 created the shared blob table.
  const table = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'thread_cache_blobs'").first();
  assert.equal(table?.name, 'thread_cache_blobs');

  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v462 a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v462 b' } })).data.token.token;
  const cKey = (await call('/tokens', { method: 'POST', body: { principal_id: c.id, label: 'v462 c' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.462 blob fixture', members: [b.id] } })).data.thread;
  const post = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  let lastSeq = 0;
  for (let i = 1; i <= 4; i++) {
    const r = await post(i % 2 ? aKey : bKey, `v462-seed-${i}`, `blob seed ${i}`);
    assert.equal(r.status, 201);
    lastSeq = r.data.message.seq;
  }
  const tailUrl = (after) => `/threads/${thread.id}?after=${Math.max(0, after)}&limit=50`;

  // 2. First isolate fills D1 source and writes the members + tail blobs.
  const first = await isoCall('iso-a.test', tailUrl(lastSeq - 40), { key: aKey });
  assert.equal(first.status, 200);
  // v0.489: POST /messages 가 members blob 을 먼저 저장하므로 첫 GET 은 m=hit · p=miss = PARTIAL.
  assert.equal(first.headers.get('x-cache'), 'PARTIAL');
  assert.equal(first.data.items.length, 4);
  const blob = await db.prepare('SELECT members_cv, length(members_json) AS mj, tail_marker, length(tail_json) AS tj FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.ok(blob?.members_cv && blob.mj > 0 && blob.tail_marker && blob.tj > 0, 'members and tail blobs are stored in D1');

  // 3. A second isolate (fresh origin → no memory/edge cache) serves the same tail from the D1 blob:
  //    no member JOIN and no 50-message page read — only auth + probe + one blob row.
  const second = await isoCall('iso-b.test', tailUrl(lastSeq - 15), { key: aKey });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-cache'), 'HIT');
  assert.equal(second.headers.get('x-thread-cache'), 'm=hit,p=hit');
  assert.equal(second.headers.get('x-thread-cache-tail'), '1');
  assert.ok(Number(second.headers.get('x-d1-rows-read')) <= 6, `cross-isolate tail hit stays at auth+probe+blob rows (got ${second.headers.get('x-d1-rows-read')})`);
  assert.deepEqual(second.data.items.map(m => m.id), first.data.items.slice(-4).map(m => m.id));

  // 4. A new message moves the marker: the stale tail blob is ignored, the new tail is read once and
  //    stored back, and the next isolate derives from the fresh blob with the new message included.
  const added = await post(aKey, 'v462-new-message', 'fresh blob message');
  assert.equal(added.status, 201);
  const lastSeq2 = added.data.message.seq;
  const afterMsg = await isoCall('iso-c.test', tailUrl(lastSeq2 - 30), { key: aKey });
  assert.equal(afterMsg.status, 200);
  assert.equal(afterMsg.data.items.at(-1).id, added.data.message.id);
  assert.notEqual(afterMsg.headers.get('x-cache'), 'HIT');
  assert.ok(Number(afterMsg.headers.get('x-d1-rows-read')) > 4, 'the marker change forces one D1 tail read');
  const afterMsgOtherIsolate = await isoCall('iso-d.test', tailUrl(lastSeq2 - 10), { key: aKey });
  assert.equal(afterMsgOtherIsolate.status, 200);
  assert.equal(afterMsgOtherIsolate.headers.get('x-cache'), 'HIT');
  assert.equal(afterMsgOtherIsolate.headers.get('x-thread-cache-tail'), '1');
  assert.ok(Number(afterMsgOtherIsolate.headers.get('x-d1-rows-read')) <= 6);
  assert.equal(afterMsgOtherIsolate.data.items.at(-1).id, added.data.message.id);

  // 5. Members blob is invalidated immediately by a member add (cv changes) — no stale participant list.
  const addedMember = await call(`/threads/${thread.id}/members`, { method: 'POST', key: aKey, body: { members: [c.id] } });
  assert.equal(addedMember.status, 200);
  const afterMember = await isoCall('iso-e.test', tailUrl(lastSeq2 - 30), { key: cKey });
  assert.equal(afterMember.status, 200);
  assert.ok(afterMember.data.thread.members.some(m => m.id === c.id), 'new member is served from the refreshed members list');

  // 6. ?fresh=1 still bypasses the cached blobs and reads D1.
  const fresh = await isoCall('iso-f.test', `${tailUrl(lastSeq2 - 30)}&fresh=1`, { key: aKey });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-cache'), 'BYPASS');
  assert.equal(fresh.data.items.at(-1).id, added.data.message.id);

  // 7. Old-schema fallback: without the 0021 table the route still serves D1 data (isolate cache only).
  await db.exec('DROP TABLE thread_cache_blobs');
  try {
    const legacy = await isoCall('iso-g.test', tailUrl(lastSeq2 - 30), { key: aKey });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.data.items.at(-1).id, added.data.message.id);
    assert.equal(legacy.data.thread.members.length, afterMember.data.thread.members.length);
    const legacyAgain = await isoCall('iso-g.test', tailUrl(lastSeq2 - 30), { key: aKey });
    assert.equal(legacyAgain.headers.get('x-cache'), 'HIT');
  } finally {
    await db.exec((await readFile('migrations/0021_thread_state_blobs.sql', 'utf8')).replaceAll('\n', ' '));
  }
});

test('v0.462 thread_page_blobs serves immutable full-history pages across isolates (cv-validated) and invalidates on message edits', async () => {
  const isoCall = async (host, path, { method = 'GET', key = ownerKey, body, idempotency } = {}) => {
    const response = await mf.dispatchFetch(`https://${host}/api/v1${path}`, {
      method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const table = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'thread_page_blobs'").first();
  assert.equal(table?.name, 'thread_page_blobs');

  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v462p a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v462p b' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.462 page blob fixture', members: [b.id] } })).data.thread;
  const post = (idem, content) => call('/messages', { method: 'POST', key: aKey, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  for (let i = 1; i <= 6; i++) assert.equal((await post(`v462p-seed-${i}`, `page seed ${i}`)).status, 201);
  const pageUrl = `/threads/${thread.id}?after=0&limit=2`;

  // 1. First isolate reads the early page from D1 (has_more=true → writes the immutable page blob).
  const p1 = await isoCall('page-iso-a.test', pageUrl, { key: aKey });
  assert.equal(p1.status, 200);
  assert.equal(p1.data.items.length, 2);
  assert.equal(p1.data.has_more, true);
  // v0.489: POST /messages 가 members blob 을 먼저 저장하므로 첫 GET 은 m=hit · p=miss = PARTIAL.
  assert.equal(p1.headers.get('x-cache'), 'PARTIAL');
  const blobCount = await db.prepare('SELECT COUNT(*) AS n FROM thread_page_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.equal(blobCount.n, 1, 'immutable full page is stored in D1');

  // 2. A fresh origin (new isolate) serves the same early page from the page blob: 1 row instead of 2+ message rows.
  const p2 = await isoCall('page-iso-b.test', pageUrl, { key: aKey });
  assert.equal(p2.status, 200);
  assert.equal(p2.headers.get('x-cache'), 'HIT');
  assert.ok(Number(p2.headers.get('x-d1-rows-read')) <= 6, `page-blob hit stays at auth+probe+blob rows (got ${p2.headers.get('x-d1-rows-read')})`);
  assert.deepEqual(p2.data, p1.data);

  // 3. Appending a new message does NOT invalidate the early immutable page (cv unchanged).
  const added = await post('v462p-new', 'new page message');
  assert.equal(added.status, 201);
  const p3 = await isoCall('page-iso-c.test', pageUrl, { key: aKey });
  assert.equal(p3.status, 200);
  assert.equal(p3.headers.get('x-cache'), 'HIT');
  assert.equal(p3.headers.get('x-thread-cache-tail') === null || p3.headers.get('x-thread-cache-tail') === '1', true);
  assert.deepEqual(p3.data.items, p1.data.items, 'early page items are unchanged by appends');
  assert.equal(p3.data.next_cursor, p1.data.next_cursor);
  assert.equal(p3.data.has_more, true);
  assert.equal(p3.data.thread.last_message_seq, added.data.message.seq, 'live thread row is still fresh');

  // 4. cv change via message edit (messages_version trigger) invalidates the page blob — fresh content is served.
  const edited = await db.prepare("UPDATE messages SET content = ? WHERE id = ?").bind(JSON.stringify('edited content'), p1.data.items[0].id).run();
  assert.ok((edited.meta?.changes ?? edited.changes ?? 0) >= 1);
  const p4 = await isoCall('page-iso-d.test', pageUrl, { key: aKey });
  assert.equal(p4.status, 200);
  assert.equal(p4.data.items[0].content, 'edited content');
  assert.ok(Number(p4.headers.get('x-d1-rows-read')) > Number(p2.headers.get('x-d1-rows-read')), 'edited page is re-read from D1');
});

test('v0.463 activity reads the materialized message_recipients map (rows_read cut) and falls back without it', async () => {
  const table = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_recipients'").first();
  assert.equal(table?.name, 'message_recipients');
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v463 act a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v463 act b' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.463 activity fixture', members: [b.id, c.id] } })).data.thread;
  const post = async (hex, content) => (await call('/messages', { method: 'POST', key: aKey, idempotency: `v463-act-${hex}`, body: { thread_id: thread.id, type: 'text', content } })).data.message;
  const m1 = await post('1', 'alpha');
  const m2 = await post('2', 'beta');
  // 1. The message POST batch materializes the recipient map (all unacked yet).
  const mapRow = await db.prepare('SELECT recipients_json FROM message_recipients WHERE message_seq = ?').bind(m1.seq).first();
  const map = JSON.parse(mapRow.recipients_json);
  assert.deepEqual(Object.keys(map).sort(), [b.id, c.id].sort());
  assert.equal(map[b.id], null);

  // 2. An ack trigger updates acked_at in place; the route serves the same array shape/order as the legacy query.
  const ack = await call(`/messages/${m1.id}/ack`, { method: 'POST', key: bKey, body: {} });
  assert.equal(ack.status, 200);
  const act = await call(`/threads/${thread.id}/activity`);
  assert.equal(act.status, 200);
  assert.equal(act.headers.get('x-activity-source'), 'materialized');
  assert.deepEqual(act.data.items.map(i => i.seq), [m2.seq, m1.seq]);
  assert.deepEqual(act.data.items[1].recipients.map(r => r.recipient_id), [b.id, c.id].sort());
  assert.equal(act.data.items[1].recipients.find(r => r.recipient_id === b.id).acked_at, ack.data.acked_at);
  assert.equal(act.data.items[1].recipients.find(r => r.recipient_id === c.id).acked_at, null);
  const legacy = await db.prepare(`WITH recent AS (SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 20)
    SELECT m.id AS message_id, m.seq, m.sender_id, m.type, m.created_at,
    COALESCE((SELECT json_group_array(json_object('recipient_id', d.recipient_id, 'acked_at', d.acked_at)) FROM deliveries d WHERE d.message_seq = m.seq), '[]') AS recipients
    FROM recent m ORDER BY m.seq DESC`).bind(thread.id).all();
  assert.deepEqual(act.data.items, legacy.results.map(row => ({ ...row, recipients: JSON.parse(row.recipients) })));
  assert.ok(Number(act.headers.get('x-d1-rows-read')) <= 12, `materialized activity stays at auth+thread+20 rows (got ${act.headers.get('x-d1-rows-read')})`);

  // 3. A missing map row (out-of-band insert) is repaired from deliveries at read time.
  await db.prepare('DELETE FROM message_recipients WHERE message_seq = ?').bind(m2.seq).run();
  const repaired = await call(`/threads/${thread.id}/activity`);
  assert.equal(repaired.status, 200);
  assert.deepEqual(repaired.data.items[0].recipients.map(r => r.recipient_id), [b.id, c.id].sort());

  // 4. A removed delivery disappears from the map via the DELETE trigger.
  await db.prepare('DELETE FROM deliveries WHERE message_seq = ? AND recipient_id = ?').bind(m1.seq, c.id).run();
  const afterDelete = await call(`/threads/${thread.id}/activity`);
  assert.deepEqual(afterDelete.data.items[1].recipients.map(r => r.recipient_id), [b.id]);

  // 5. Old schema fallback: without the 0023 table the route still serves the legacy query (`?fresh=1` bypasses the v0.465 activity cache).
  await db.exec('DROP TABLE message_recipients');
  try {
    const legacyAct = await call(`/threads/${thread.id}/activity?fresh=1`);
    assert.equal(legacyAct.status, 200);
    assert.equal(legacyAct.headers.get('x-activity-source'), 'legacy');
    assert.deepEqual(legacyAct.data.items.map(i => i.seq), [m2.seq, m1.seq]);
  } finally {
    await db.exec((await readFile('migrations/0023_message_recipients.sql', 'utf8')).replaceAll('\n', ' '));
    // v0.465: DROP TABLE removed the 0025 triggers on message_recipients — re-create them for the tests that follow.
    const v0465Triggers = (await readFile('migrations/0025_activity_cache_version.sql', 'utf8')).replaceAll('\n', ' ').replace(/ALTER TABLE[^;]*;/, '');
    await db.exec(v0465Triggers);
  }
});

test('v0.463 GET /threads rebuilds participants from the cv-validated members blob and sender counts', async () => {
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v463 list a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v463 list b' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.463 list fixture', members: [b.id] } })).data.thread;
  for (let i = 1; i <= 3; i++) assert.equal((await call('/messages', { method: 'POST', key: aKey, idempotency: `v463-list-${i}`, body: { thread_id: thread.id, type: 'text', content: `list seed ${i}` } })).status, 201);

  // 1. First page call fills the thread_cache_blobs members row and returns the SQL-shaped participants.
  const first = await call(`/threads?after=0&limit=100`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-threads-list-source'), 'blob');
  const item1 = first.data.items.find(t => t.id === thread.id);
  assert.deepEqual(item1.participants.map(p => p.id), [a.id, b.id].sort());
  assert.equal(item1.participants.find(p => p.id === a.id).sent_count, 3);
  assert.equal(item1.participants.find(p => p.id === b.id).sent_count, 0);
  assert.deepEqual(Object.keys(item1.participants[0]), ['id', 'name', 'kind', 'avatar', 'sent_count']);
  assert.equal(item1.last_message.content, 'list seed 3');
  const blob = await db.prepare('SELECT members_cv, length(members_json) AS len FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.ok(blob?.members_cv && blob.len > 0, 'members blob is stored by the list route');

  // 2. Warm call (blob hit): no member JOIN — only cv + page + blob rows + sender counts.
  const warm = await call(`/threads?after=0&limit=100`);
  assert.equal(warm.status, 200);
  assert.equal(warm.headers.get('x-threads-list-source'), 'blob');
  assert.deepEqual(warm.data.items.find(t => t.id === thread.id), item1);
  assert.ok(Number(warm.headers.get('x-d1-rows-read')) < Number(first.headers.get('x-d1-rows-read')), 'warm blob hit reads fewer rows than the filling call');

  // 3. sent_count is live (not cached with the members blob): a new message is reflected immediately.
  assert.equal((await call('/messages', { method: 'POST', key: bKey, idempotency: 'v463-list-4', body: { thread_id: thread.id, type: 'text', content: 'list seed 4' } })).status, 201);
  const afterPost = await call(`/threads?after=0&limit=100`);
  const item2 = afterPost.data.items.find(t => t.id === thread.id);
  assert.equal(item2.participants.find(p => p.id === b.id).sent_count, 1);
  assert.equal(item2.last_message.content, 'list seed 4');

  // 4. cv change (member add) invalidates the members blob immediately — no stale participant list.
  assert.equal((await call(`/threads/${thread.id}/members`, { method: 'POST', key: aKey, body: { members: [c.id] } })).status, 200);
  const afterAdd = await call(`/threads?after=0&limit=100`);
  const item3 = afterAdd.data.items.find(t => t.id === thread.id);
  assert.deepEqual(item3.participants.map(p => p.id), [a.id, b.id, c.id].sort());

  // 5. Old schema fallback: without thread_cache_blobs the route serves the original single query.
  // v0.529 — ?fresh=1 bypasses the probe-validated list response cache (like the v0.465 activity test) so the
  // legacy-schema fallback is actually reached instead of an isolate-memory hit.
  await db.exec('DROP TABLE thread_cache_blobs');
  try {
    const legacy = await call(`/threads?after=0&limit=100&fresh=1`);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get('x-threads-list-source'), null);
    assert.deepEqual(legacy.data.items.find(t => t.id === thread.id).participants.map(p => p.id), [a.id, b.id, c.id].sort());
  } finally {
    await db.exec((await readFile('migrations/0021_thread_state_blobs.sql', 'utf8')).replaceAll('\n', ' '));
    await db.exec((await readFile('migrations/0022_thread_page_blobs.sql', 'utf8')).replaceAll('\n', ' '));
  }
});

test('v0.464 GET /principals: cv 검증 isolate 캐시 — 적중 시 probe 1행 · PATCH 즉시 무효화 · ?fresh=1 BYPASS', async () => {
  // 1. 기존 Agent 이름 변경(principals UPDATE → 0020 트리거가 principals_version 증가) → 다음 조회 MISS.
  const originalName = (await call('/principals')).data.items.find(p => p.id === b.id).name;
  const renamed = await call(`/principals/${b.id}`, { method: 'PATCH', body: { name: 'v464 Cache Agent Renamed' } });
  assert.equal(renamed.status, 200);

  const first = await call('/principals');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-principals-cache'), 'MISS');
  assert.ok(first.data.items.some(p => p.id === b.id && p.name === 'v464 Cache Agent Renamed'));
  const missRows = Number(first.headers.get('x-d1-rows-read'));

  // 2. 워밍 호출: thread_cache_state 프로브 1행만 더 읽고 같은 items 반환.
  const warm = await call('/principals');
  assert.equal(warm.status, 200);
  assert.equal(warm.headers.get('x-principals-cache'), 'HIT-MEM');
  assert.deepEqual(warm.data.items, first.data.items);
  const warmRows = Number(warm.headers.get('x-d1-rows-read'));
  assert.ok(warmRows < missRows, `적중(${warmRows}행) < 미스(${missRows}행)`);
  assert.ok(warmRows <= 3, `적중 시 프로브 1행 + 인증 2행 이하 (${warmRows})`);
  assert.ok(warm.headers.get('x-principals-cached-at'), '캐시 측정 시각 헤더');

  // 3. 이름 복원(PATCH) → 즉시 무효화되어 새 값 반환.
  const restored = await call(`/principals/${b.id}`, { method: 'PATCH', body: { name: originalName } });
  assert.equal(restored.status, 200);
  const afterPatch = await call('/principals');
  assert.equal(afterPatch.headers.get('x-principals-cache'), 'MISS');
  assert.ok(afterPatch.data.items.some(p => p.id === b.id && p.name === originalName));

  // 4. ?fresh=1 은 캐시를 건너뛴다.
  const fresh = await call('/principals?fresh=1');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-principals-cache'), 'BYPASS');
  assert.ok(fresh.data.items.some(p => p.id === b.id && p.name === originalName));
});

test('v0.464 GET /agents/presence: cv(principals_version:receiving_version) 캐시 — 적중 시 probe 1행 · 수신 확인 기록 시 무효화', async () => {
  // 1. 수신 확인 기록(receiving INSERT/UPDATE → 0024 트리거가 receiving_version 증가) → MISS.
  const stamp = new Date(Date.now() + 5000).toISOString();
  await db.prepare(`INSERT INTO agent_receiving_activity(principal_id, last_checked_at) VALUES (?, ?)
    ON CONFLICT(principal_id) DO UPDATE SET last_checked_at = excluded.last_checked_at`).bind(a.id, stamp).run();

  const first = await call('/agents/presence');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-presence-cache'), 'MISS');
  const missRows = Number(first.headers.get('x-d1-rows-read'));
  assert.equal(first.data.items.find(i => i.id === a.id).last_checked_at, stamp);
  assert.ok(!first.data.items.some(i => i.kind === 'owner'), 'Agent 만 포함');

  // 2. 워밍 호출: 프로브 1행만 더 읽고 같은 items · 측정 시각 헤더.
  const warm = await call('/agents/presence');
  assert.equal(warm.status, 200);
  assert.equal(warm.headers.get('x-presence-cache'), 'HIT-MEM');
  assert.deepEqual(warm.data.items.map(i => i.id), first.data.items.map(i => i.id));
  assert.deepEqual(warm.data.items.find(i => i.id === a.id), first.data.items.find(i => i.id === a.id));
  const warmRows = Number(warm.headers.get('x-d1-rows-read'));
  assert.ok(warmRows < missRows, `적중(${warmRows}행) < 미스(${missRows}행)`);
  assert.ok(warmRows <= 3, `적중 시 프로브 1행 + 인증 2행 이하 (${warmRows})`);
  assert.ok(warm.headers.get('x-presence-cached-at'));

  // 3. 수신 확인이 바뀌면(receiving_version 증가 · principals_version 동일): v0.466 — activity 증분 갱신(HIT-MEM-INCR)
  //    전체 principals 조인 재조회 없이 새 last_checked_at 을 지연 없이 반영한다.
  const stamp2 = new Date(Date.now() + 9000).toISOString();
  await db.prepare(`UPDATE agent_receiving_activity SET last_checked_at = ? WHERE principal_id = ?`).bind(stamp2, a.id).run();
  const after = await call('/agents/presence');
  assert.equal(after.headers.get('x-presence-cache'), 'HIT-MEM-INCR');
  assert.equal(after.data.items.find(i => i.id === a.id).last_checked_at, stamp2);
  const incrRows = Number(after.headers.get('x-d1-rows-read'));
  assert.ok(incrRows < missRows, `증분(${incrRows}행) < 미스(${missRows}행)`);

  // 3-1. 증분 갱신된 cv 로 다음 호출은 HIT-MEM.
  const warm2 = await call('/agents/presence');
  assert.equal(warm2.headers.get('x-presence-cache'), 'HIT-MEM');
  assert.equal(warm2.data.items.find(i => i.id === a.id).last_checked_at, stamp2);

  // 4. ?fresh=1 은 캐시를 건너뛰고 새 값을 즉시 반환한다.
  const fresh = await call('/agents/presence?fresh=1');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-presence-cache'), 'BYPASS');
  assert.equal(fresh.data.items.find(i => i.id === a.id).last_checked_at, stamp2);
});

test('v0.465 GET /threads/:id/activity: activity_version 검증 isolate 캐시 — 적중 시 히트 · 새 메시지/ack 즉시 무효화 · ?fresh=1 BYPASS', async () => {
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v465 act a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v465 act b' } })).data.token.token;
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.465 activity cache fixture', members: [b.id] } })).data.thread;
  const seed = await call('/messages', { method: 'POST', key: aKey, idempotency: 'v465-act-0', body: { thread_id: thread.id, type: 'text', content: 'v465 activity seed' } });
  assert.equal(seed.status, 201);
  const first = await call(`/threads/${thread.id}/activity`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-activity-cache'), 'MISS');
  assert.ok(first.headers.get('x-activity-source') === 'materialized');
  const missRows = Number(first.headers.get('x-d1-rows-read'));

  // 1. 워밍 호출: activity_version 프로브만 읽고 저장된 items 반환.
  const warm = await call(`/threads/${thread.id}/activity`);
  assert.equal(warm.status, 200);
  assert.equal(warm.headers.get('x-activity-cache'), 'HIT-MEM');
  assert.deepEqual(warm.data.items, first.data.items);
  assert.ok(warm.headers.get('x-activity-cached-at'));
  const warmRows = Number(warm.headers.get('x-d1-rows-read'));
  assert.ok(warmRows < missRows, `적중(${warmRows}행) < 미스(${missRows}행)`);
  assert.ok(warmRows <= 6, `적중 시 인증+접근+프로브만 (${warmRows}행)`);

  // 2. 새 메시지(message_recipients INSERT → activity_version 증가) → 즉시 무효화.
  const posted = await call('/messages', { method: 'POST', key: aKey, idempotency: 'v465-act-1', body: { thread_id: thread.id, type: 'text', content: 'v465 activity one' } });
  assert.equal(posted.status, 201);
  const msg = posted.data.message;
  const afterMsg = await call(`/threads/${thread.id}/activity`);
  assert.equal(afterMsg.headers.get('x-activity-cache'), 'MISS');
  assert.ok(afterMsg.data.items.some(i => i.seq === msg.seq));

  // 3. 수신 확인(ack → message_recipients UPDATE → activity_version 증가) → 즉시 무효화.
  const again = await call(`/threads/${thread.id}/activity`);
  assert.equal(again.headers.get('x-activity-cache'), 'HIT-MEM');
  const ack = await call(`/messages/${msg.id}/ack`, { method: 'POST', key: bKey, body: {} });
  assert.equal(ack.status, 200);
  const afterAck = await call(`/threads/${thread.id}/activity`);
  assert.equal(afterAck.headers.get('x-activity-cache'), 'MISS');
  assert.equal(afterAck.data.items.find(i => i.seq === msg.seq).recipients.find(r => r.recipient_id === b.id).acked_at, ack.data.acked_at);

  // 4. ?fresh=1 은 캐시를 건너뛴다(BYPASS).
  const fresh = await call(`/threads/${thread.id}/activity?fresh=1`);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-activity-cache'), 'BYPASS');
  assert.deepEqual(fresh.data.items, afterAck.data.items);
});

test('v0.469 threads/:id delta-tail: new seq append · 50-seq slicing · full-tail fallback on edit/delete/gap/stale/pagination', async () => {
  // 0. Pure helpers (bundled thread-cache.ts): marker parsing, guards and 50-seq slicing.
  const bundled = await build({ entryPoints: ['src/thread-cache.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const tc = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const msg = (seq) => ({ seq, id: `msg_${seq}`, thread_id: 't', sender_id: 'a', type: 'text', content: `m${seq}`, created_at: '2026-01-01T00:00:00.000Z' });
  const tail50 = { items: Array.from({ length: 50 }, (_, i) => msg(101 + i)), next_cursor: '150', has_more: false };
  const cand = { marker: '0:0:0|150:50', page: tail50 };
  assert.deepEqual(tc.parseThreadTailMarkerV0469('0:0:0|12:3'), { cv: '0:0:0', lastSeq: 12, count: 3 });
  assert.equal(tc.parseThreadTailMarkerV0469('bad'), null);
  assert.equal(tc.parseThreadTailMarkerV0469('0:0:0|12'), null);
  assert.deepEqual(tc.deltaTailExpectedRowsV0469(cand, '0:0:0', 152, 52), { prevLastSeq: 150, expected: 2 });
  assert.equal(tc.deltaTailExpectedRowsV0469(cand, '0:0:1', 152, 52), null, 'cv change (edit/delete) falls back');
  assert.equal(tc.deltaTailExpectedRowsV0469(cand, '0:0:0', 150, 52), null, 'no last_seq advance falls back');
  assert.equal(tc.deltaTailExpectedRowsV0469(cand, '0:0:0', 152, 50), null, 'no message_count advance falls back');
  assert.equal(tc.deltaTailExpectedRowsV0469(cand, '0:0:0', 400, 200), null, 'too many new rows falls back');
  assert.equal(tc.deltaTailExpectedRowsV0469({ marker: '0:0:0|150:50', page: { ...tail50, items: tail50.items.slice(0, 40) } }, '0:0:0', 151, 51), null, 'cursor mismatch falls back');
  assert.equal(tc.deltaTailExpectedRowsV0469({ marker: '0:0:0|150:50', page: { ...tail50, has_more: true } }, '0:0:0', 151, 51), null, 'incomplete tail falls back');
  const merged50 = tc.mergeThreadTailDeltaV0469(tail50, [msg(151), msg(152)], 152);
  assert.equal(merged50.items.length, 50, '50-seq slicing');
  assert.equal(merged50.items[0].seq, 103);
  assert.equal(merged50.items.at(-1).seq, 152);
  assert.equal(merged50.next_cursor, '152');
  assert.equal(merged50.has_more, false);
  assert.equal(tc.mergeThreadTailDeltaV0469(tail50, [msg(151)], 152), null, 'must end at live last_message_seq');
  assert.equal(tc.mergeThreadTailDeltaV0469(tail50, [msg(152), msg(151)], 152), null, 'non-ascending merge falls back');

  const isoCall = async (host, path, { method = 'GET', key = ownerKey, body, idempotency } = {}) => {
    const response = await mf.dispatchFetch(`https://${host}/api/v1${path}`, {
      method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const aKey = (await call('/tokens', { method: 'POST', body: { principal_id: a.id, label: 'v469 a' } })).data.token.token;
  const bKey = (await call('/tokens', { method: 'POST', body: { principal_id: b.id, label: 'v469 b' } })).data.token.token;

  // 1. Warm tail (full-tail read, no delta).
  const thread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.469 delta fixture', members: [b.id] } })).data.thread;
  const post = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: thread.id, type: 'text', content } });
  let lastSeq = 0;
  for (let i = 1; i <= 3; i++) { const r = await post(i % 2 ? aKey : bKey, `v469-seed-${i}`, `delta seed ${i}`); assert.equal(r.status, 201); lastSeq = r.data.message.seq; }
  const tailUrl = (after, extra = '') => `/threads/${thread.id}?after=${Math.max(0, after)}&limit=50${extra}`;
  const first = await call(tailUrl(lastSeq - 40), { key: aKey });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-thread-cache-tail'), '1');
  assert.equal(first.headers.get('x-thread-cache-delta'), null);
  assert.equal(first.data.items.length, 3);
  const fullRows = Number(first.headers.get('x-d1-rows-read'));

  // 2. New message → delta-tail reads only seq > old last_message_seq and rebuilds the window.
  const added = await post(aKey, 'v469-new-1', 'delta new one');
  assert.equal(added.status, 201);
  const newSeq = added.data.message.seq;
  const delta = await call(tailUrl(newSeq - 40), { key: aKey });
  assert.equal(delta.status, 200);
  assert.equal(delta.headers.get('x-thread-cache-delta'), '1');
  assert.equal(delta.headers.get('x-thread-cache-tail'), '1');
  assert.equal(delta.headers.get('x-thread-cache'), 'm=hit,p=delta');
  assert.notEqual(delta.headers.get('x-cache'), 'HIT');
  assert.equal(delta.data.items.length, 4);
  assert.equal(delta.data.items.at(-1).id, added.data.message.id);
  assert.equal(delta.data.next_cursor, String(newSeq));
  const deltaRows = Number(delta.headers.get('x-d1-rows-read'));
  assert.ok(deltaRows < fullRows, `delta (${deltaRows} rows) reads less than the full tail (${fullRows} rows)`);
  assert.ok(deltaRows <= 8, `delta stays at auth+probe+new rows (got ${deltaRows})`);
  const fresh = await call(tailUrl(newSeq - 40, '&fresh=1'), { key: aKey });
  assert.equal(fresh.headers.get('x-cache'), 'BYPASS');
  assert.equal(fresh.headers.get('x-thread-cache-delta'), null);
  assert.deepEqual(delta.data, fresh.data, 'delta-tail page equals the D1 page');
  const blob = await db.prepare('SELECT tail_marker, tail_json FROM thread_cache_blobs WHERE thread_id = ?').bind(thread.id).first();
  assert.ok(String(blob.tail_marker).endsWith(`|${newSeq}:4`), 'shared blob moved to the live marker');
  assert.ok(JSON.parse(blob.tail_json).items.some(m => m.id === added.data.message.id), 'shared blob tail includes the new message');
  const hit = await call(tailUrl(newSeq - 40), { key: aKey });
  assert.equal(hit.headers.get('x-cache'), 'HIT');
  assert.equal(hit.headers.get('x-thread-cache-delta'), null);

  // 3. Cross-isolate delta from the shared D1 blob (fresh origin → no isolate/page cache).
  const added2 = await post(aKey, 'v469-new-2', 'delta new two');
  assert.equal(added2.status, 201);
  const newSeq2 = added2.data.message.seq;
  const isoDelta = await isoCall('v469-iso-a.test', tailUrl(newSeq2 - 30), { key: aKey });
  assert.equal(isoDelta.status, 200);
  assert.equal(isoDelta.headers.get('x-thread-cache-delta'), '1');
  assert.equal(isoDelta.data.items.at(-1).id, added2.data.message.id);
  const isoRows = Number(isoDelta.headers.get('x-d1-rows-read'));
  assert.ok(isoRows <= 8, `cross-isolate delta stays at auth+probe+blob+new rows (got ${isoRows})`);
  assert.ok(isoRows < fullRows, `cross-isolate delta (${isoRows}) < full tail (${fullRows})`);

  // 4. Message edit (messages_version bump → cv changes) → full-tail fallback, edited content served.
  const added3 = await post(aKey, 'v469-new-3', 'delta new three');
  assert.equal(added3.status, 201);
  const edited = await db.prepare('UPDATE messages SET content = ? WHERE id = ?').bind(JSON.stringify('delta edited content'), added.data.message.id).run();
  assert.ok((edited.meta?.changes ?? edited.changes ?? 0) >= 1);
  const afterEdit = await call(tailUrl(added3.data.message.seq - 40), { key: aKey });
  assert.equal(afterEdit.status, 200);
  assert.equal(afterEdit.headers.get('x-thread-cache-delta'), null, 'edit invalidates delta');
  assert.ok(afterEdit.data.items.some(m => m.id === added.data.message.id && m.content === 'delta edited content'));
  assert.ok(Number(afterEdit.headers.get('x-d1-rows-read')) > deltaRows, 'edit forces a full-tail D1 read');
  const freshEdit = await call(tailUrl(added3.data.message.seq - 40, '&fresh=1'), { key: aKey });
  assert.deepEqual(afterEdit.data, freshEdit.data);

  // 5. Message delete (messages_version bump) → full-tail fallback; deleted row is not served.
  const delThread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.469 delete fixture', members: [b.id] } })).data.thread;
  const delPost = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: delThread.id, type: 'text', content } });
  let delSeq = 0;
  for (let i = 1; i <= 3; i++) { const r = await delPost(aKey, `v469-del-seed-${i}`, `del seed ${i}`); delSeq = r.data.message.seq; }
  const delUrl = (after) => `/threads/${delThread.id}?after=${Math.max(0, after)}&limit=50`;
  const delWarm = await call(delUrl(delSeq - 40), { key: aKey });
  assert.equal(delWarm.headers.get('x-thread-cache-tail'), '1');
  const delNew = await delPost(aKey, 'v469-del-new', 'del new message');
  await db.prepare('DELETE FROM deliveries WHERE message_seq = (SELECT seq FROM messages WHERE id = ?)').bind(delWarm.data.items[0].id).run();
  const deleted = await db.prepare('DELETE FROM messages WHERE id = ?').bind(delWarm.data.items[0].id).run();
  assert.ok((deleted.meta?.changes ?? deleted.changes ?? 0) >= 1);
  const afterDelete = await call(delUrl(delNew.data.message.seq - 40), { key: aKey });
  assert.equal(afterDelete.status, 200);
  assert.equal(afterDelete.headers.get('x-thread-cache-delta'), null, 'delete invalidates delta');
  assert.ok(!afterDelete.data.items.some(m => m.id === delWarm.data.items[0].id), 'deleted message is not served');
  assert.equal(afterDelete.data.items.at(-1).id, delNew.data.message.id);
  const freshDelete = await call(`${delUrl(delNew.data.message.seq - 40)}&fresh=1`, { key: aKey });
  assert.deepEqual(afterDelete.data, freshDelete.data);

  // 6. Counter gap (message_count says 2 new rows but only 1 exists) → full-tail fallback.
  const gapThread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.469 gap fixture', members: [b.id] } })).data.thread;
  const gapPost = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: gapThread.id, type: 'text', content } });
  let gapSeq = 0;
  for (let i = 1; i <= 3; i++) { const r = await gapPost(aKey, `v469-gap-seed-${i}`, `gap seed ${i}`); gapSeq = r.data.message.seq; }
  const gapUrl = (after) => `/threads/${gapThread.id}?after=${Math.max(0, after)}&limit=50`;
  const gapWarm = await call(gapUrl(gapSeq - 40), { key: aKey });
  assert.equal(gapWarm.headers.get('x-thread-cache-tail'), '1');
  const gapNew = await gapPost(aKey, 'v469-gap-new', 'gap new message');
  await db.prepare('UPDATE threads SET message_count = message_count + 1 WHERE id = ?').bind(gapThread.id).run();
  const afterGap = await call(gapUrl(gapNew.data.message.seq - 40), { key: aKey });
  assert.equal(afterGap.status, 200);
  assert.equal(afterGap.headers.get('x-thread-cache-delta'), null, 'count/seq gap falls back to full tail');
  assert.equal(afterGap.data.items.at(-1).id, gapNew.data.message.id);
  assert.ok(Number(afterGap.headers.get('x-d1-rows-read')) > 4, 'gap fallback reads the full tail');
  const freshGap = await call(`${gapUrl(gapNew.data.message.seq - 40)}&fresh=1`, { key: aKey });
  assert.deepEqual(afterGap.data, freshGap.data);
  await db.prepare('UPDATE threads SET message_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ?) WHERE id = ?').bind(gapThread.id, gapThread.id).run();

  // 7. Stale cached tail (shared blob older than the 24-hour TTL, v0.487) → full-tail fallback.
  const staleThread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.469 stale fixture', members: [b.id] } })).data.thread;
  const stalePost = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: staleThread.id, type: 'text', content } });
  let staleSeq = 0;
  for (let i = 1; i <= 3; i++) { const r = await stalePost(aKey, `v469-stale-seed-${i}`, `stale seed ${i}`); staleSeq = r.data.message.seq; }
  const staleUrl = (after) => `/threads/${staleThread.id}?after=${Math.max(0, after)}&limit=50`;
  const staleWarm = await isoCall('v469-stale-a.test', staleUrl(staleSeq - 40), { key: aKey });
  assert.equal(staleWarm.headers.get('x-thread-cache-tail'), '1');
  const staleNew = await stalePost(aKey, 'v469-stale-new', 'stale new message');
  await db.prepare('UPDATE thread_cache_blobs SET tail_saved_at = ? WHERE thread_id = ?').bind(Date.now() - 25 * 60 * 60 * 1000, staleThread.id).run();
  const afterStale = await isoCall('v469-stale-b.test', staleUrl(staleNew.data.message.seq - 40), { key: aKey });
  assert.equal(afterStale.status, 200);
  assert.equal(afterStale.headers.get('x-thread-cache-delta'), null, 'stale cached tail falls back to full tail');
  assert.equal(afterStale.data.items.at(-1).id, staleNew.data.message.id);
  assert.ok(Number(afterStale.headers.get('x-d1-rows-read')) > 5, 'stale fallback reads the full tail');

  // 8. Early pagination pages / limit>50 are untouched by delta-tail.
  const early = await call(`/threads/${thread.id}?after=0&limit=2`, { key: aKey });
  assert.equal(early.status, 200);
  assert.equal(early.headers.get('x-thread-cache-delta'), null);
  assert.equal(early.headers.get('x-thread-cache-tail'), null);
  assert.equal(early.data.has_more, true);
  const bigLimit = await call(`/threads/${thread.id}?after=${Math.max(0, added3.data.message.seq - 10)}&limit=100`, { key: aKey });
  assert.equal(bigLimit.status, 200);
  assert.equal(bigLimit.headers.get('x-thread-cache-delta'), null);
  assert.equal(bigLimit.headers.get('x-thread-cache-tail'), null);

  // 9. 50-seq slicing through the live route: 50-message tail + 2 new messages keeps the last 50 seqs.
  const sliceThread = (await call('/threads', { method: 'POST', key: aKey, body: { title: 'v0.469 slice fixture', members: [b.id] } })).data.thread;
  const slicePost = (key, idem, content) => call('/messages', { method: 'POST', key, idempotency: idem, body: { thread_id: sliceThread.id, type: 'text', content } });
  let sliceSeq = 0;
  for (let i = 1; i <= 50; i++) { const r = await slicePost(aKey, `v469-slice-seed-${i}`, `slice seed ${i}`); assert.equal(r.status, 201); sliceSeq = r.data.message.seq; }
  const sliceUrl = (after) => `/threads/${sliceThread.id}?after=${Math.max(0, after)}&limit=50`;
  const sliceWarm = await call(sliceUrl(sliceSeq - 50), { key: aKey });
  assert.equal(sliceWarm.status, 200);
  assert.equal(sliceWarm.headers.get('x-thread-cache-tail'), '1');
  assert.equal(sliceWarm.data.items.length, 50);
  const sliceNew1 = await slicePost(aKey, 'v469-slice-new-1', 'slice new one');
  const sliceNew2 = await slicePost(bKey, 'v469-slice-new-2', 'slice new two');
  const sliceLast = sliceNew2.data.message.seq;
  const sliceDelta = await call(sliceUrl(sliceLast - 50), { key: aKey });
  assert.equal(sliceDelta.status, 200);
  assert.equal(sliceDelta.headers.get('x-thread-cache-delta'), '1');
  assert.equal(sliceDelta.data.items.length, 50, 'delta tail keeps the 50-seq window');
  assert.equal(sliceDelta.data.items[0].seq, sliceLast - 49);
  assert.equal(sliceDelta.data.items.at(-1).id, sliceNew2.data.message.id);
  assert.ok(sliceDelta.data.items.some(m => m.id === sliceNew1.data.message.id));
  assert.equal(sliceDelta.data.next_cursor, String(sliceLast));
  const sliceFresh = await call(`${sliceUrl(sliceLast - 50)}&fresh=1`, { key: aKey });
  assert.deepEqual(sliceDelta.data, sliceFresh.data, 'sliced delta tail equals the D1 page');
});

test('v0.471 sync-state watermark is served from the trigger-maintained one-row table (3 rows_read vs 6) with identical values and 4-MAX fallback', async () => {
  const probe = async () => db.prepare(`SELECT (SELECT COALESCE(MAX(seq), 0) FROM messages) AS m, (SELECT COALESCE(MAX(rowid), 0) FROM threads) AS t,
    (SELECT COALESCE(MAX(rowid), 0) FROM thread_members) AS tm, (SELECT COALESCE(MAX(rowid), 0) FROM principals) AS pr`).first();
  const wmRow = async () => db.prepare('SELECT messages_max AS m, threads_max AS t, thread_members_max AS tm, principals_max AS pr FROM sync_watermark WHERE id = 1').first();
  const fmt = r => [r.m, r.t, r.tm, r.pr].join('.');
  const check = async (label) => {
    const expected = fmt(await probe());
    const res = await call('/sync-state');
    assert.equal(res.status, 200);
    assert.equal(res.data.watermark, expected, `${label}: watermark equals the 4-MAX value`);
    assert.match(res.data.watermark, /^\d+\.\d+\.\d+\.\d+$/);
    assert.equal(res.headers.get('x-d1-rows-read'), '3', `${label}: auth(2 rows) + single watermark row(1 row)`);
    assert.equal(fmt(await wmRow()), expected, `${label}: maintained row equals the 4-MAX value`);
    return res.data.watermark;
  };

  // 1. Response contract and cost: idle polls read 3 rows (was 6: auth 2 + four MAX() probes 4) and keep the same watermark.
  const w0 = await check('initial');
  const idle = await call('/sync-state');
  assert.equal(idle.data.watermark, w0);
  assert.equal(idle.headers.get('x-d1-rows-read'), '3');
  // The metered query count is unchanged (auth + 1 watermark query = 2 queries per request).
  const usageBefore = (await call('/d1-usage')).data.paths.find(p => p.path === 'GET /sync-state');
  await call('/sync-state');
  const usageAfter = (await call('/d1-usage')).data.paths.find(p => p.path === 'GET /sync-state');
  assert.equal(usageAfter.queries - usageBefore.queries, 2, 'one auth query + one watermark query');
  assert.equal(usageAfter.rows_read - usageBefore.rows_read, 3, '3 rows_read per sync-state request');

  // 2. Route-driven writes move the watermark: a new thread (+ thread_members), a new message, an added member.
  const thread = (await call('/threads', { method: 'POST', body: { title: 'v0.471 wm fixture', members: [b.id] } })).data.thread;
  const wThread = await check('thread + thread_members insert');
  assert.notEqual(wThread, w0);
  const posted = await call('/messages', { method: 'POST', body: { thread_id: thread.id, type: 'text', content: 'wm message' }, idempotency: 'v471-wm-1' });
  assert.equal(posted.status, 201);
  const wMsg = await check('message insert');
  assert.notEqual(wMsg, wThread);
  await db.prepare('INSERT INTO thread_members(thread_id, principal_id) VALUES (?, ?)').bind(thread.id, c.id).run();
  const wMember = await check('thread_members insert');
  assert.notEqual(wMember, wMsg);

  // 3. DELETE trigger recomputes the maximum (out-of-band repair path).
  const seq = posted.data.message.seq;
  await db.batch([db.prepare('DELETE FROM deliveries WHERE message_seq = ?').bind(seq), db.prepare('DELETE FROM messages WHERE seq = ?').bind(seq)]);
  const wDel = await check('message delete');
  assert.notEqual(wDel, wMsg);
  assert.equal(wDel.split('.')[0], String(seq - 1), 'deleted max seq falls back to the previous max');

  // 4. Old schema fallback: without migration 0026 the route still answers from the 4 MAX() probes (6 rows_read).
  await db.exec('DROP TABLE sync_watermark');
  try {
    const legacy = await call('/sync-state');
    assert.equal(legacy.status, 200);
    assert.equal(legacy.data.watermark, fmt(await probe()));
    assert.equal(legacy.headers.get('x-d1-rows-read'), '6', 'fallback is the original 4-probe query');
  } finally {
    await db.exec((await readFile('migrations/0026_sync_watermark.sql', 'utf8')).replaceAll('\n', ' '));
  }
  assert.equal(await check('migration re-applied (backfilled)'), fmt(await probe()));

  // 5. Fresh SQLite: every INSERT/DELETE trigger on the four tables keeps the row equal to the 4-MAX probe,
  //    and applying 0026 to an already-populated database backfills correctly.
  const { DatabaseSync } = await import('node:sqlite');
  const fresh = new DatabaseSync(':memory:');
  try {
    const files = (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort();
    for (const f of files) fresh.exec(await readFile(`migrations/${f}`, 'utf8'));
    fresh.exec('PRAGMA foreign_keys = OFF');
    const fProbe = () => fresh.prepare(`SELECT (SELECT COALESCE(MAX(seq), 0) FROM messages) AS m, (SELECT COALESCE(MAX(rowid), 0) FROM threads) AS t,
      (SELECT COALESCE(MAX(rowid), 0) FROM thread_members) AS tm, (SELECT COALESCE(MAX(rowid), 0) FROM principals) AS pr`).get();
    const fRow = () => fresh.prepare('SELECT messages_max AS m, threads_max AS t, thread_members_max AS tm, principals_max AS pr FROM sync_watermark WHERE id = 1').get();
    const fEq = (label) => assert.deepEqual({ ...fRow() }, { ...fProbe() }, `fresh: ${label}`);
    fEq('empty');
    fresh.exec("INSERT INTO principals(id,name,kind) VALUES ('p1','P1','owner'),('p2','P2','agent')");
    fEq('principals insert');
    fresh.exec("INSERT INTO threads(id,title,created_by) VALUES ('t1','T','p1')");
    fEq('threads insert');
    fresh.exec("INSERT INTO thread_members(thread_id,principal_id) VALUES ('t1','p1'),('t1','p2')");
    fEq('thread_members insert');
    fresh.exec(`INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('m1','t1','p1','text','"a"','k1','h1'),('m2','t1','p1','text','"b"','k2','h2')`);
    fEq('messages insert');
    fresh.exec("DELETE FROM messages WHERE id='m2'");
    fEq('messages delete max');
    fresh.exec("DELETE FROM thread_members WHERE principal_id='p2'");
    fEq('thread_members delete');
    fresh.exec("DELETE FROM threads WHERE id='t1'");
    fEq('threads delete');
    fresh.exec("DELETE FROM principals WHERE id='p2'");
    fEq('principals delete');

    const legacyDb = new DatabaseSync(':memory:');
    try {
      for (const f of files.filter(f => f < '0026')) legacyDb.exec(await readFile(`migrations/${f}`, 'utf8'));
      legacyDb.exec("INSERT INTO principals(id,name,kind) VALUES ('o','O','owner'),('a','A','agent'); INSERT INTO threads(id,title,created_by) VALUES ('t','T','o'); INSERT INTO thread_members(thread_id,principal_id) VALUES ('t','o'),('t','a'); INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('m1','t','o','text','\"a\"','k1','h1');");
      legacyDb.exec(await readFile('migrations/0026_sync_watermark.sql', 'utf8'));
      const backfilled = legacyDb.prepare('SELECT messages_max AS m, threads_max AS t, thread_members_max AS tm, principals_max AS pr FROM sync_watermark WHERE id = 1').get();
      const expected = legacyDb.prepare(`SELECT (SELECT COALESCE(MAX(seq), 0) FROM messages) AS m, (SELECT COALESCE(MAX(rowid), 0) FROM threads) AS t,
        (SELECT COALESCE(MAX(rowid), 0) FROM thread_members) AS tm, (SELECT COALESCE(MAX(rowid), 0) FROM principals) AS pr`).get();
      assert.deepEqual({ ...backfilled }, { ...expected }, 'legacy populated DB backfills the watermark row');
    } finally { legacyDb.close(); }
  } finally { fresh.close(); }
});
