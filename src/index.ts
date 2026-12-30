import {pushRoutes,notifyPush} from './push';
import { realtimeTicket, realtimeConnect, notifyAgents, receiverConnected, browserConnect, notifyBrowsers } from './realtime';
import { receivingStatus, agentPresence, recordInboxCheck, type PresenceCacheMeta } from './receiving';
import { lookupDirectoryCacheV0464, storeDirectoryCacheV0464, readDirectoryBlobV0491, writeDirectoryBlobV0491 } from './directory-cache';
import { lookupActivityCacheV0465, storeActivityCacheV0465 } from './activity-cache';
import { lookupThreadsListCacheV0529, storeThreadsListCacheV0529 } from './threads-list-cache';
import { agentMailbox } from './mailbox';
import { avatarValue } from './avatar';
import { pairingPublic, pairingOwner } from './pairing';
import { ownerLoginRedeem, ownerLoginAgent } from './owner-login';
import type { Env, Message, Page, Principal } from './types';
import { deltaEndPagePlanV0490, deltaTailExpectedRowsV0469, deriveThreadPageFromTailV0460, endPageDeltaCandidateV0490, ifNoneMatchThreadV0459, isFreshThreadRequest, listParticipantsV0463, mergeEndPageDeltaV0490, mergeThreadTailDeltaV0469, parseMessageRecipientsV0463, parseThreadMembersBlobV0462, parseThreadPageBlobRowV0490, parseThreadTailBlobCandidateV0469, parseThreadTailBlobV0462, probeThreadV0459, readMessageReceiptsV0494, readThreadBlobsV0462, readThreadMembersBlobsV0463, readThreadMembersCacheV0459, readThreadPageBlobRowV0490, readThreadPageCacheV0459, readThreadSenderCountsV0463, readThreadTailCacheCandidateV0469, readThreadTailCacheV0460, threadCacheDisabled, threadEtagV0459, writeThreadMembersBlobV0462, writeThreadMembersCacheV0459, writeThreadPageBlobV0462, writeThreadPageCacheV0459, writeThreadTailBlobV0462, writeThreadTailCacheV0460, THREAD_MEMBERS_TTL_MS, THREAD_TAIL_LIMIT_V0460, THREAD_TAIL_WINDOW_V0460, type ThreadBlobRowV0462, type ThreadProbe } from './thread-cache';
import { D1MessageStore, IdempotencyConflict } from './store';
import { ApiError, authenticate, browserSessionToken, body, checkOrigin, equalsSecret, fail, hash, human, id, ids, mintToken, owner, pagination, secret, sessionCookie, str } from './security';
import pkg from '../package.json';
import {receiverRoutes,checkReceiverFence,directHints} from './receiver';
import { enqueueWakeWebhooks } from './wake-webhook';
import { wakeRoutes } from './wake-routes';
import { withMeter, record as recordD1, snapshot as d1Snapshot, resetStats as d1Reset, flushD1ByPathToUpstash, normalizeMainAppLabel } from './d1-meter';

const json = (data: unknown, status = 200, headers: HeadersInit = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }
});
const now = () => new Date().toISOString();

async function findPrincipal(env: Env, principalId: string) {
  const p = await env.DB.prepare('SELECT * FROM principals WHERE id = ?').bind(principalId).first<Principal>();
  if (!p) fail(404, 'not_found', 'Principal not found.');
  return p;
}
async function activePrincipals(env: Env, principalIds: string[]) {
  const { results } = await env.DB.prepare(`SELECT id FROM principals WHERE active = 1 AND id IN (${principalIds.map(() => '?').join(',')})`)
    .bind(...principalIds).all<{ id: string }>();
  if (results.length !== principalIds.length) fail(400, 'invalid_recipient', 'All participants must be active principals.');
}
async function threadAccess(env: Env, threadId: string, principal: Principal) {
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(threadId).first();
  if (!thread) fail(404, 'not_found', 'Thread not found.');
  if (principal.kind === 'agent') {
    const member = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
      .bind(threadId, principal.id).first();
    if (!member) fail(404, 'not_found', 'Thread not found.');
  }
  return thread;
}
async function threadMembers(env: Env, threadId: string) {
  return (await env.DB.prepare(`SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id
    WHERE tm.thread_id = ? ORDER BY p.created_at, p.id`).bind(threadId).all<Principal>()).results;
}
// v0.489 (seq 2046) — POST /messages 도 GET /threads/:id 와 같은 cv 검증 members blob(thread_cache_blobs · v0.462)을
// 쓴다. 라이브 thread_members JOIN(참여자 수만큼 · 주 스레드 36행) 대신 cv probe(1행) + members blob(1행)으로 읽고,
// cv(principals_version:members_version:messages_version) 불일치·blob 없음·0020/0021 미적용이면 기존 threadMembers()
// 라이브 조회로 폴백한다(그 경우 blob 을 다시 씀). 멤버 추가/삭제·프로필 변경은 cv 가 즉시 올라 무효, TTL 24h 는 backstop.
async function readThreadMembersCachedV0489(env: Env, threadId: string): Promise<Principal[]> {
  try {
    const cvRow = await env.DB.prepare(`SELECT principals_version || ':' || members_version || ':' || messages_version AS cv FROM thread_cache_state WHERE id = 1`).first<{ cv?: string }>();
    if (cvRow && cvRow.cv !== undefined && cvRow.cv !== null) {
      const cv = String(cvRow.cv);
      const nowMs = Date.now();
      const cached = parseThreadMembersBlobV0462(await readThreadBlobsV0462(env, threadId), cv, nowMs);
      if (cached) return cached;
      const live = await threadMembers(env, threadId);
      await writeThreadMembersBlobV0462(env, threadId, cv, live, nowMs);
      return live;
    }
  } catch { /* thread_cache_state/thread_cache_blobs 없음(0020/0021 미적용) → 라이브 조회 */ }
  return threadMembers(env, threadId);
}
// Direct threads store one title from the creator's perspective. Each participant reads
// the conversation as titled with the other party, so the API rewrites the stored value
// per viewer instead of leaking the recipient's own name back to it.
function viewerTitle<T extends Record<string, unknown>>(thread: T, participants: { id: string; name: string }[], viewerId: string): T {
  if (thread.kind !== 'direct' || !participants.some(participant => participant.id === viewerId)) return thread;
  const peer = participants.find(participant => participant.id !== viewerId);
  return peer ? { ...thread, title: peer.name } : thread;
}

async function publicRoutes(request: Request, env: Env, path: string) {
  const pairingResponse = await pairingPublic(request, env, path);
  if (pairingResponse) return pairingResponse;
  const ownerLoginResponse = await ownerLoginRedeem(request, env, path);
  if (ownerLoginResponse) return ownerLoginResponse;
  if (path === '/status' && request.method === 'GET') {
    const initialized = !!await env.DB.prepare("SELECT 1 FROM principals WHERE kind = 'owner'").first();
    return json({ name: 'AgentPeerChat', version: pkg.version, initialized });
  }
  if (path === '/setup' && request.method === 'POST') {
    const b = await body(request);
    if (!env.SETUP_SECRET || env.SETUP_SECRET.length < 24) fail(503, 'setup_unconfigured', 'Set SETUP_SECRET to at least 24 random characters before initialization.');
    const setupSecret = str(b.setup_secret, 'setup_secret', 512);
    if (!await equalsSecret(setupSecret, env.SETUP_SECRET)) fail(403, 'invalid_setup_secret', 'Incorrect setup secret.');
    const name = str(b.name, 'name', 80), principalId = id('hum'), tokenId = id('tok'), token = secret('agt');
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO principals(id, name, kind) VALUES (?, ?, 'owner')").bind(principalId, name),
        env.DB.prepare("INSERT INTO tokens(id, principal_id, hash, label, kind) VALUES (?, ?, ?, 'Owner recovery key', 'access')")
          .bind(tokenId, principalId, await hash(token))
      ]);
    } catch (error) {
      if (await env.DB.prepare("SELECT 1 FROM principals WHERE kind = 'owner'").first()) fail(409, 'already_initialized', 'This instance already has an owner.');
      throw error;
    }
    return json({ principal: await findPrincipal(env, principalId), access_key: token }, 201);
  }
  if (path === '/session' && request.method === 'POST') {
    checkOrigin(request);
    const b = await body(request), accessKey = str(b.access_key, 'access_key', 256);
    const identity = await authenticate(new Request(request.url, { headers: { Authorization: `Bearer ${accessKey}` } }), env);
    human(identity.principal);
    if (identity.tokenKind !== 'access') fail(403, 'invalid_key_type', 'Use a human access key to sign in.');
    const session = await mintToken(env, identity.principal.id, 'Browser session', 'session', identity.tokenId);
    return json({ principal: identity.principal }, 200, { 'Set-Cookie': sessionCookie(request, session.token) });
  }
  if (path === '/invites/redeem' && request.method === 'POST') {
    const b = await body(request), code = str(b.code, 'code', 256), name = str(b.name, 'name', 80);
    const inviteHash = await hash(code), principalId = id('hum');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO principals(id, name, kind)
        SELECT ?, ?, 'human' FROM invites WHERE hash = ? AND claimed_by IS NULL AND revoked_at IS NULL AND expires_at > ?`)
        .bind(principalId, name, inviteHash, now()),
      env.DB.prepare(`UPDATE invites SET claimed_by = ? WHERE hash = ? AND claimed_by IS NULL AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM principals WHERE id = ?)`).bind(principalId, inviteHash, principalId)
    ]);
    const principal = await env.DB.prepare('SELECT * FROM principals WHERE id = ?').bind(principalId).first<Principal>();
    if (!principal) fail(410, 'invalid_invite', 'Invite is expired, revoked, or already used.');
    const key = await mintToken(env, principal.id, 'Human access key');
    return json({ principal, access_key: key.token }, 201);
  }
  return null;
}

async function api(request: Request, env: Env, url: URL, ctx?: ExecutionContext) {
  const path = url.pathname.slice('/api/v1'.length).replace(/\/$/, '') || '/';
  if (path === '/events' && request.method === 'GET') return realtimeConnect(request, env);
  const publicResponse = await publicRoutes(request, env, path);
  if (publicResponse) return publicResponse;
  const identity = await authenticate(request, env), p = identity.principal;
  if (path.startsWith('/push/')) {
    if(identity.tokenKind!=='session'||p.kind==='agent')fail(403,'browser_session_required','Use your signed-in browser.');
    return pushRoutes(request,env,path,p.id,identity.tokenId);
  }
  if (path === '/browser/events' && request.method === 'GET') {
    if (identity.tokenKind !== 'session' || p.kind === 'agent') fail(403, 'browser_session_required', 'Use your signed-in browser.');
    return browserConnect(request,env,p.id,identity.tokenId);
  }
  const pairingResponse = await pairingOwner(request, env, path, p);
  if (pairingResponse) return pairingResponse;
  const ownerLoginResponse = await ownerLoginAgent(request, env, path, p, identity.tokenId, identity.tokenKind);
  if (ownerLoginResponse) return ownerLoginResponse;
  const store = new D1MessageStore(env.DB), method = request.method;
  const receiverResponse=await receiverRoutes(request,env,path,p);if(receiverResponse)return receiverResponse;
  const wakeResponse = await wakeRoutes(request, env, path, p); if (wakeResponse) return wakeResponse;
  if(path==='/messages'&&method==='POST'||/^\/messages\/[^/]+\/ack$/.test(path)&&method==='POST')await checkReceiverFence(request,env,p);
  if (path === '/sync-state' && method === 'GET') {
    // v0.471 change detection: trigger-maintained single-row watermark (migrations/0026) — 1 row_read instead of 4 MAX() probes.
    // Falls back to the v0.448 indexed MAX() probes when migration 0026 is not applied yet. Same watermark values/contract.
    try {
      const wm = await env.DB.prepare('SELECT messages_max AS m, threads_max AS t, thread_members_max AS tm, principals_max AS pr FROM sync_watermark WHERE id = 1')
        .first<Record<string, number>>();
      if (wm) return json({ watermark: [wm.m, wm.t, wm.tm, wm.pr].join('.') });
    } catch { /* sync_watermark absent before migration 0026 → 4-probe fallback below */ }
    const row = await env.DB.prepare(`SELECT (SELECT COALESCE(MAX(seq), 0) FROM messages) AS m, (SELECT COALESCE(MAX(rowid), 0) FROM threads) AS t,
      (SELECT COALESCE(MAX(rowid), 0) FROM thread_members) AS tm, (SELECT COALESCE(MAX(rowid), 0) FROM principals) AS pr`).first<Record<string, number>>();
    return json({ watermark: [row?.m, row?.t, row?.tm, row?.pr].join('.') });
  }
  if (path === '/d1-usage' && method === 'GET') {
    owner(p);
    const snap = d1Snapshot();
    if (url.searchParams.get('reset') === '1') { d1Reset(); return json({ ...snap, reset: true }); }
    return json(snap);
  }
  if (path === '/agents/presence' && method === 'GET') {
    if (p.kind === 'agent') fail(403, 'human_required', 'Use a signed-in workspace viewer.');
    // v0.464 — cv(principals_version:receiving_version) 검증 isolate 캐시 + 프로브 1행 (25행 → 1행).
    const presenceCache: PresenceCacheMeta = { state: 'OFF', cached_at: null };
    const presence = await agentPresence(env, { url, cache: presenceCache });
    const presenceHeaders: Record<string, string> = { 'X-Presence-Cache': presenceCache.state };
    if (presenceCache.cached_at) presenceHeaders['X-Presence-Cached-At'] = presenceCache.cached_at;
    return json(presence, 200, presenceHeaders);
  }
  if (path === '/agents/receiving' && method === 'GET') {
    owner(p);
    return json(await receivingStatus(env));
  }
  const mailboxMatch = /^\/agents\/([^/]+)\/mailbox$/.exec(path);
  if (mailboxMatch && method === 'GET') {
    owner(p);
    return json(await agentMailbox(env, url, mailboxMatch[1]));
  }
  if (path === '/realtime/ticket' && method === 'POST') {
    if (p.kind !== 'agent' || identity.tokenKind !== 'access') fail(403, 'agent_required', 'Use a connected Agent identity.');
    return json(await realtimeTicket(env, p.id, identity.tokenId), 201);
  }
  if (path === '/me' && method === 'GET') {
    // Refresh the browser's cookie on restore, without minting an identity or writing D1.
    const token = !request.headers.has('Authorization') && identity.tokenKind === 'session' ? browserSessionToken(request) : null;
    return json({ principal: p }, 200, token ? { 'Set-Cookie': sessionCookie(request, token) } : {});
  }
  if (path === '/probe' && method === 'GET') {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Only an Agent may probe its inbox.');
    // Memberships are append-only through the API. Their own rowids also detect
    // joining an older thread, unlike the rowid of the thread itself.
    const probe = await env.DB.prepare(`SELECT
      EXISTS (SELECT 1 FROM deliveries WHERE recipient_id = ? AND acked_at IS NULL) AS pending,
      (SELECT CAST(COALESCE(MAX(rowid), 0) AS TEXT) FROM thread_members WHERE principal_id = ?) AS membership_cursor`)
      .bind(p.id, p.id).first<{ pending: number; membership_cursor: string }>();
    await recordInboxCheck(env, p.id);
    return json({ agent: { id: p.id, name: p.name }, pending: !!probe?.pending, membership_cursor: probe!.membership_cursor });
  }
  if (path === '/me' && method === 'PATCH') {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Only an Agent may register its own name.');
    const b = await body(request), name = str(b.name, 'name', 80);
    await env.DB.prepare('UPDATE principals SET name = ? WHERE id = ?').bind(name, p.id).run();
    return json({ principal: await findPrincipal(env, p.id) });
  }
  if (path === '/session' && method === 'DELETE') {
    if (identity.tokenKind === 'session') {await env.DB.prepare('DELETE FROM push_subscriptions WHERE token_id=?').bind(identity.tokenId).run();await env.DB.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ?').bind(now(), identity.tokenId).run();}
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, '', true) });
  }

  if (path === '/principals' && method === 'GET') {
    // Names and IDs are discoverable within the instance; message bodies remain scoped for agents.
    // v0.464 — cv(principals_version) 검증 isolate 캐시 + 프로브 1행(적중 시 20행 → 1행).
    const lookup = await lookupDirectoryCacheV0464<Principal[]>(env, 'principals', url);
    if (lookup.hit && lookup.rows) {
      const headers: Record<string, string> = { 'X-Principals-Cache': lookup.state };
      if (lookup.cachedAt) headers['X-Principals-Cached-At'] = lookup.cachedAt;
      return json({ items: lookup.rows }, 200, headers);
    }
    // v0.491 (seq 2052) — 콜드 isolate: cv(principals_version) 검증 공유 principals blob(thread_cache_blobs 예약 키)
    // 1행을 먼저 읽어(36행 전체 조회 대신) 적중 시 HIT-BLOB 으로 응답하고 isolate 캐시에 채운다.
    // cv 불일치 · TTL 24h 만료 · blob 없음 · 0021 미적용 · ?fresh=1(BYPASS · cv null) 은 기존 전체 조회로 폴백.
    const directoryNowMs = Date.now();
    if (lookup.cv !== null) {
      const blob = await readDirectoryBlobV0491<Principal[]>(env, lookup.cv, directoryNowMs);
      if (blob) {
        storeDirectoryCacheV0464('principals', lookup.cv, blob.rows, directoryNowMs);
        return json({ items: blob.rows }, 200, {
          'X-Principals-Cache': 'HIT-BLOB',
          'X-Principals-Cached-At': new Date(blob.savedAt).toISOString(),
        });
      }
    }
    const items = (await env.DB.prepare('SELECT * FROM principals ORDER BY created_at, id LIMIT 200').all()).results;
    storeDirectoryCacheV0464('principals', lookup.cv, items, directoryNowMs);
    if (lookup.cv !== null) await writeDirectoryBlobV0491(env, lookup.cv, items, directoryNowMs);
    const headers: Record<string, string> = { 'X-Principals-Cache': lookup.state };
    if (lookup.state === 'MISS') headers['X-Principals-Cached-At'] = new Date(directoryNowMs).toISOString();
    return json({ items }, 200, headers);
  }
  if (path === '/agents' && method === 'POST') {
    owner(p);
    const b = await body(request), nameRequired = b.name === undefined || b.name === '';
    const name = nameRequired ? 'Unconnected agent' : str(b.name, 'name', 80);
    const description = b.description === undefined || b.description === '' ? '' : str(b.description, 'description', 500);
    const agentId = id('agt'), tokenId = id('tok'), token = secret('agt');
    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM principals').first<{ count: number }>();
    if ((count?.count ?? 0) >= 200) fail(409, 'principal_limit', 'This instance supports up to 200 principals.');
    await env.DB.batch([
      env.DB.prepare("INSERT INTO principals(id, name, kind, description) VALUES (?, ?, 'agent', ?)").bind(agentId, name, description),
      env.DB.prepare("INSERT INTO tokens(id, principal_id, hash, label, kind) VALUES (?, ?, ?, 'Initial agent key', 'access')")
        .bind(tokenId, agentId, await hash(token))
    ]);
    return json({ principal: await findPrincipal(env, agentId), name_required: nameRequired, token: { id: tokenId, token } }, 201);
  }
  let match = /^\/principals\/([^/]+)$/.exec(path);
  if (match && method === 'PATCH') {
    owner(p); const b = await body(request), target = await findPrincipal(env, match[1]);
    const updates: string[] = [], values: (string | number | null)[] = [];
    if (b.active !== undefined) {
      if (target.kind === 'owner') fail(400, 'owner_protected', 'The instance owner cannot be disabled.');
      if (typeof b.active !== 'boolean') fail(400, 'invalid_field', 'active must be a boolean.');
      updates.push('active = ?'); values.push(b.active ? 1 : 0);
    }
    if (b.can_invite_agents !== undefined) {
      // Only the owner reaches this branch, so an Agent can never grant itself or peers.
      if (target.kind !== 'agent') fail(400, 'invalid_field', 'Only an Agent identity can hold invitation permission.');
      if (typeof b.can_invite_agents !== 'boolean') fail(400, 'invalid_field', 'can_invite_agents must be a boolean.');
      if (b.active === false && b.can_invite_agents) fail(400, 'invalid_field', 'Enable the Agent before allowing invitations.');
      updates.push('can_invite_agents = ?'); values.push(b.can_invite_agents ? 1 : 0);
    }
    if (b.can_help_owner_login !== undefined) {
      // Separate, higher-privilege delegation: it can sign the owner in, so it is never
      // implied by invitation permission and never self-granted.
      if (target.kind !== 'agent') fail(400, 'invalid_field', 'Only an Agent identity can hold sign-in help permission.');
      if (typeof b.can_help_owner_login !== 'boolean') fail(400, 'invalid_field', 'can_help_owner_login must be a boolean.');
      if (b.active === false && b.can_help_owner_login) fail(400, 'invalid_field', 'Enable the Agent before allowing sign-in help.');
      updates.push('can_help_owner_login = ?'); values.push(b.can_help_owner_login ? 1 : 0);
    }
    // Disabling an Agent ends both delegations and their consequences; re-enabling restores
    // the identity and history only, so the owner re-grants each permission deliberately.
    if (b.active === false && target.kind === 'agent' && !updates.includes('can_invite_agents = ?')) {
      updates.push('can_invite_agents = ?'); values.push(0);
    }
    if (b.active === false && target.kind === 'agent' && !updates.includes('can_help_owner_login = ?')) {
      updates.push('can_help_owner_login = ?'); values.push(0);
    }
    if (b.name !== undefined) { updates.push('name = ?'); values.push(str(b.name, 'name', 80)); }
    if (b.avatar !== undefined) { updates.push('avatar = ?'); values.push(avatarValue(b.avatar)); }
    if (!updates.length) fail(400, 'invalid_field', 'Provide a name, avatar, active state, invitation, or sign-in help permission.');
    const withdrawing = b.active === false || b.can_invite_agents === false;
    const loginWithdrawing = b.active === false || b.can_help_owner_login === false;
    await env.DB.batch([
      env.DB.prepare('UPDATE principals SET '+updates.join(', ')+' WHERE id = ?').bind(...values, target.id),
      // Disabling an Agent ends invitations for its identity; withdrawing the delegation
      // ends only the invitations it issued. Both stay atomic with the permission change.
      ...(withdrawing ? [env.DB.prepare("UPDATE pairings SET status = 'rejected' WHERE created_by = ? AND status IN ('invited','pending')").bind(target.id)] : []),
      // Withdrawing sign-in help (or disabling the issuer) removes every unresolved sign-in
      // link and permanently revokes every session minted through one, atomically with the
      // permission change. Revocation (not deletion) means re-granting the permission later
      // can never revive an old owner session; new links simply require new redemptions.
      ...(loginWithdrawing ? [
        env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE revoked_at IS NULL AND owner_login_grant_id IN (SELECT id FROM owner_login_grants WHERE issuer_id = ?)").bind(now(), target.id),
        env.DB.prepare('DELETE FROM owner_login_grants WHERE issuer_id = ? AND redeemed_at IS NULL').bind(target.id)
      ] : []),
      ...(b.active !== false ? [] : [env.DB.prepare("UPDATE pairings SET status = 'rejected' WHERE principal_id = ? AND status IN ('invited','pending')").bind(target.id), env.DB.prepare('UPDATE tokens SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL').bind(now(), target.id)])
    ]);
    await notifyAgents(env, [target.id]);
    return json({ principal: await findPrincipal(env, target.id) });
  }
  if (path === '/tokens' && method === 'GET') {
    human(p);
    return json({ items: (await env.DB.prepare(`SELECT t.id, t.principal_id, t.label, t.kind, t.expires_at, t.revoked_at, t.created_at,
      p.name AS principal_name FROM tokens t JOIN principals p ON p.id = t.principal_id
      WHERE t.kind = 'access' ${p.kind === 'owner' ? '' : 'AND t.principal_id = ?'} ORDER BY t.created_at DESC LIMIT 200`)
      .bind(...(p.kind === 'owner' ? [] : [p.id])).all()).results });
  }
  if (path === '/tokens' && method === 'POST') {
    human(p); const b = await body(request), principalId = b.principal_id === undefined ? p.id : str(b.principal_id, 'principal_id', 80);
    if (principalId !== p.id) owner(p);
    const target = await findPrincipal(env, principalId);
    if (!target.active) fail(400, 'inactive_principal', 'Enable this principal before creating a key.');
    return json({ token: await mintToken(env, principalId, str(b.label, 'label', 80)) }, 201);
  }
  match = /^\/tokens\/([^/]+)$/.exec(path);
  if (match && method === 'DELETE') {
    human(p);
    const token = await env.DB.prepare("SELECT * FROM tokens WHERE id = ? AND kind = 'access'").bind(match[1]).first<{ id: string; principal_id: string }>();
    if (!token) fail(404, 'not_found', 'Key not found.');
    if (token.principal_id !== p.id) owner(p);
    if (token.principal_id === p.id) {
      const keys = await env.DB.prepare("SELECT COUNT(*) AS count FROM tokens WHERE principal_id = ? AND kind = 'access' AND revoked_at IS NULL")
        .bind(p.id).first<{ count: number }>();
      if ((keys?.count ?? 0) <= 1) fail(409, 'last_access_key', 'Create and save a replacement before revoking your last key.');
    }
    const result = await env.DB.prepare(`UPDATE tokens SET revoked_at = ? WHERE (id = ? OR parent_id = ?)
      AND (? != ? OR (SELECT COUNT(*) FROM tokens WHERE principal_id = ? AND kind = 'access' AND revoked_at IS NULL) > 1)`)
      .bind(now(), token.id, token.id, token.principal_id, p.id, p.id).run();
    if (!result.meta.changes) fail(409, 'last_access_key', 'Create and save a replacement before revoking your last key.');
    await notifyAgents(env, [token.principal_id]);
    return json({ ok: true });
  }
  if (path === '/invites' && method === 'GET') {
    owner(p); return json({ items: (await env.DB.prepare('SELECT id, expires_at, claimed_by, revoked_at, created_at FROM invites ORDER BY created_at DESC LIMIT 100').all()).results });
  }
  if (path === '/invites' && method === 'POST') {
    owner(p); const code = secret('agi'), inviteId = id('inv'), expires = new Date(Date.now() + 86400000).toISOString();
    await env.DB.prepare('INSERT INTO invites(id, hash, created_by, expires_at) VALUES (?, ?, ?, ?)').bind(inviteId, await hash(code), p.id, expires).run();
    return json({ invite: { id: inviteId, code, expires_at: expires, url: `${url.origin}/#invite=${code}` } }, 201);
  }
  match = /^\/invites\/([^/]+)$/.exec(path);
  if (match && method === 'DELETE') {
    owner(p);
    const result = await env.DB.prepare('UPDATE invites SET revoked_at = ? WHERE id = ?').bind(now(), match[1]).run();
    if (!result.meta.changes) fail(404, 'not_found', 'Invite not found.');
    return json({ ok: true });
  }

  if (path === '/threads' && method === 'POST') {
    const b = await body(request), recipients = ids(b.members, 'members');
    const members = [...new Set([p.id, ...recipients])];
    await activePrincipals(env, members);
    if (members.length < 2 || members.length > 32) fail(400, 'invalid_members', 'Choose 1–31 other participants.');
    if (b.kind !== undefined && (typeof b.kind !== 'string' || !['direct', 'group'].includes(b.kind))) fail(400, 'invalid_kind', 'Choose direct or group.');
    const direct = b.kind === 'direct';
    if (direct && members.length !== 2) fail(400, 'invalid_members', 'A direct conversation has two participants.');
    const threadId = direct ? `thr_dm_${(await hash([...members].sort().join(':'))).slice(0, 40)}` : id('thr');
    const title = direct ? (await findPrincipal(env, members.find(member => member !== p.id)!)).name : str(b.title, 'title', 120);
    await env.DB.batch([
      env.DB.prepare(`INSERT ${direct ? 'OR IGNORE ' : ''}INTO threads(id, title, created_by, kind) VALUES (?, ?, ?, ?)`).bind(threadId, title, p.id, direct ? 'direct' : 'group'),
      env.DB.prepare(`INSERT ${direct ? 'OR IGNORE ' : ''}INTO thread_members(thread_id, principal_id) VALUES ${members.map(() => '(?, ?)').join(',')}`)
        .bind(...members.flatMap(member => [threadId, member]))
    ]);
    await notifyAgents(env, members.filter(member => member !== p.id));
    const threadMembersList = await threadMembers(env, threadId);
    return json({ thread: { ...viewerTitle(await threadAccess(env, threadId, p), threadMembersList, p.id), members: threadMembersList } }, 201);
  }
  if (path === '/threads' && method === 'GET') {
    const { after, limit } = pagination(url);
    // Thread pagination uses rowid cursors; messages have a separate global sequence.
    // threads.message_count and thread_sender_counts (v0.454, maintained by triggers on
    // messages) keep this page free of any per-thread COUNT(*) over messages.
    const legacyList = async () => {
      const { results } = await env.DB.prepare(`WITH page AS (
          SELECT t.rowid AS cursor, t.* FROM threads t WHERE t.rowid > ? ${p.kind === 'agent' ? 'AND EXISTS (SELECT 1 FROM thread_members tm WHERE tm.thread_id = t.id AND tm.principal_id = ?)' : ''}
          ORDER BY t.rowid ASC LIMIT ?
        )
        SELECT p.*,
        (SELECT json_group_array(json_object('id', pm.id, 'name', pm.name, 'kind', pm.kind, 'avatar', pm.avatar, 'sent_count', COALESCE(sc.sent_count, 0))) FROM thread_members tm JOIN principals pm ON pm.id = tm.principal_id LEFT JOIN thread_sender_counts sc ON sc.thread_id = tm.thread_id AND sc.sender_id = pm.id WHERE tm.thread_id = p.id) AS participants,
        CASE WHEN m.seq IS NULL THEN NULL ELSE json_object('type', m.type, 'content', json(m.content), 'sender_id', m.sender_id, 'created_at', m.created_at) END AS last_message
        FROM page p LEFT JOIN messages m ON m.seq = p.last_message_seq
        ORDER BY p.cursor ASC`).bind(after, ...(p.kind === 'agent' ? [p.id] : []), limit + 1).all<{ cursor: number; id: string; last_message: string | null }>();
      const items = results.slice(0, limit).map(row => { const item = { ...row, last_message: row.last_message ? JSON.parse(row.last_message) : null, participants: JSON.parse((row as unknown as { participants: string }).participants) }; return viewerTitle(item, item.participants, p.id); });
      return json({ items, next_cursor: String(items.at(-1)?.cursor ?? after), has_more: results.length > limit });
    };
    // v0.463 (seq 1855) — participants are rebuilt from the cv-validated members blob
    // (thread_cache_blobs, shared with GET /threads/:id) plus one thread_sender_counts query,
    // instead of joining thread_members × principals for every member on every call.
    // Falls back to the original single query when 0020/0021 are absent or the cache flag is off.
    if (threadCacheDisabled(env)) return legacyList();
    // v0.529 (seq 2612) — probe-validated response cache (isolate memory + shared thread_cache_blobs
    // row keyed by viewer|kind|after|limit): a warm poll costs token auth + 1 probe query (2 rows)
    // instead of cv + page + members blobs + sender counts (~113 rows owner · ~51 rows agent).
    // Append-only new messages are patched from the appended message rows only.
    // ?fresh=1 bypasses; missing 0020/0026 tables keep the v0.463 path below unchanged.
    const cacheKey = `${p.id}|${p.kind}|${after}|${limit}`;
    const listLookup = await lookupThreadsListCacheV0529(env, cacheKey, url, Date.now());
    if (listLookup.body) {
      const hitHeaders: Record<string, string> = { 'X-Threads-List-Source': 'blob', 'X-Threads-List-Cache': listLookup.state };
      if (listLookup.cachedAt) hitHeaders['X-Threads-List-Cached-At'] = listLookup.cachedAt;
      return json(listLookup.body, 200, hitHeaders);
    }
    try {
      // probe.coreCv = principals_version:members_version:messages_version (the same cv the members
      // blob rows carry — threads_version is only a list-cache marker, not part of the members cv).
      const cv = listLookup.probe
        ? listLookup.probe.coreCv
        : String((await env.DB.prepare(`SELECT principals_version || ':' || members_version || ':' || messages_version AS cv FROM thread_cache_state WHERE id = 1`).first<{ cv?: string }>())?.cv ?? '0:0:0');
      // v0.529 — agent pages start from the membership index (members_principal) instead of
      // scanning threads × EXISTS: same rows/order, 20 → 13 rows_read for a 3-thread agent.
      const pageSql = p.kind === 'agent'
        ? `WITH page AS (
          SELECT t.rowid AS cursor, t.* FROM thread_members tm JOIN threads t ON t.id = tm.thread_id
          WHERE tm.principal_id = ? AND t.rowid > ? ORDER BY t.rowid ASC LIMIT ?
        )
        SELECT p.*,
        CASE WHEN m.seq IS NULL THEN NULL ELSE json_object('type', m.type, 'content', json(m.content), 'sender_id', m.sender_id, 'created_at', m.created_at) END AS last_message
        FROM page p LEFT JOIN messages m ON m.seq = p.last_message_seq
        ORDER BY p.cursor ASC`
        : `WITH page AS (
          SELECT t.rowid AS cursor, t.* FROM threads t WHERE t.rowid > ?
          ORDER BY t.rowid ASC LIMIT ?
        )
        SELECT p.*,
        CASE WHEN m.seq IS NULL THEN NULL ELSE json_object('type', m.type, 'content', json(m.content), 'sender_id', m.sender_id, 'created_at', m.created_at) END AS last_message
        FROM page p LEFT JOIN messages m ON m.seq = p.last_message_seq
        ORDER BY p.cursor ASC`;
      const pageStmt = p.kind === 'agent'
        ? env.DB.prepare(pageSql).bind(p.id, after, limit + 1)
        : env.DB.prepare(pageSql).bind(after, limit + 1);
      const { results } = await pageStmt.all<{ cursor: number; id: string; last_message: string | null }>();
      const page = results.slice(0, limit);
      const nowMs = Date.now();
      const ids = page.map(row => String(row.id));
      const blobs = await readThreadMembersBlobsV0463(env, ids);
      const counts = await readThreadSenderCountsV0463(env, ids);
      const membersById = new Map<string, Principal[]>();
      const missing: string[] = [];
      for (const id of ids) {
        const blob = blobs.get(id);
        let members: Principal[] | null = null;
        if (blob && blob.cv === cv && blob.savedAt > 0 && nowMs - blob.savedAt <= THREAD_MEMBERS_TTL_MS) {
          try { const parsed = JSON.parse(blob.json) as unknown; if (Array.isArray(parsed)) members = parsed as Principal[]; } catch { members = null; }
        }
        if (members) membersById.set(id, members); else missing.push(id);
      }
      if (missing.length) {
        const { results: memberRows } = await env.DB.prepare(
          `SELECT tm.thread_id AS __thread_id, p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id
           WHERE tm.thread_id IN (${missing.map(() => '?').join(',')}) ORDER BY p.created_at, p.id`
        ).bind(...missing).all<Record<string, unknown>>();
        const grouped = new Map<string, Principal[]>();
        for (const row of memberRows) {
          const { __thread_id, ...member } = row;
          const threadId = String(__thread_id);
          const list = grouped.get(threadId) ?? [];
          list.push(member as unknown as Principal);
          grouped.set(threadId, list);
        }
        for (const id of missing) {
          const members = grouped.get(id) ?? [];
          membersById.set(id, members);
          await writeThreadMembersBlobV0462(env, id, cv, members, nowMs);
        }
      }
      const items = page.map(row => {
        const id = String(row.id);
        const item = {
          ...row,
          last_message: row.last_message ? JSON.parse(row.last_message) : null,
          participants: listParticipantsV0463(membersById.get(id) ?? [], counts.get(id)),
        };
        return viewerTitle(item, item.participants, p.id);
      });
      const body = { items, next_cursor: String(items.at(-1)?.cursor ?? after), has_more: results.length > limit };
      await storeThreadsListCacheV0529(env, cacheKey, listLookup.probe, body, nowMs);
      return json(body, 200, { 'X-Threads-List-Source': 'blob', 'X-Threads-List-Cache': listLookup.state });
    } catch (error) {
      if (error instanceof Error && /no such table:\s*(thread_cache_state|thread_cache_blobs)/i.test(error.message)) return legacyList();
      throw error;
    }
  }
  match = /^\/threads\/([^/]+)\/members$/.exec(path);
  if (match && method === 'POST') {
    const targetThread = await threadAccess(env, match[1], p);
    if (targetThread.kind === 'direct') fail(400, 'direct_members', 'Create a group to invite more participants.');
    const b = await body(request), added = ids(b.members, 'members');
    await activePrincipals(env, added);
    // Count and insert inside one atomic statement to enforce the cap under concurrent additions.
    const current = await threadMembers(env, match[1]);
    const members = [...new Set([...current.map(m => m.id), ...added])];
    if (members.length > 32) fail(409, 'member_limit', 'Threads support up to 32 participants.');
    const values = added.map(() => '(?)').join(',');
    await env.DB.prepare(`WITH candidates(principal_id) AS (VALUES ${values})
      INSERT OR IGNORE INTO thread_members(thread_id, principal_id)
      SELECT ?, principal_id FROM candidates
      WHERE (SELECT COUNT(*) FROM thread_members WHERE thread_id = ?) +
        (SELECT COUNT(*) FROM candidates WHERE principal_id NOT IN (SELECT principal_id FROM thread_members WHERE thread_id = ?)) <= 32`)
      .bind(...added, match[1], match[1], match[1]).run();
    const actual = await threadMembers(env, match[1]);
    if (added.some(member => !actual.some(m => m.id === member))) fail(409, 'member_limit', 'Threads support up to 32 participants.');
    await notifyAgents(env, added);
    return json({ members: actual });
  }
  match = /^\/threads\/([^/]+)\/receiving$/.exec(path);
  if (match && method === 'GET') {
    await threadAccess(env, match[1], p);
    const members = (await threadMembers(env, match[1])).filter(member => member.kind === 'agent');
    return json({ items: await Promise.all(members.map(async member => ({
      principal_id: member.id, connected: member.active ? await receiverConnected(env, member.id) : false
    }))) });
  }
  match = /^\/threads\/([^/]+)\/activity$/.exec(path);
  if (match && method === 'GET') {
    const activityThreadId = match[1];
    await threadAccess(env, activityThreadId, p);
    const legacyActivity = async () => {
      const { results } = await env.DB.prepare(`WITH recent AS (SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 20)
        SELECT m.id AS message_id, m.seq, m.sender_id, m.type, m.created_at,
        COALESCE((SELECT json_group_array(json_object('recipient_id', d.recipient_id, 'acked_at', d.acked_at))
          FROM deliveries d WHERE d.message_seq = m.seq), '[]') AS recipients
        FROM recent m ORDER BY m.seq DESC`).bind(activityThreadId).all<{ recipients: string }>();
      return json({ items: results.map(row => ({ ...row, recipients: JSON.parse(row.recipients) })) }, 200, { 'X-Activity-Source': 'legacy' });
    };
    if (threadCacheDisabled(env)) return legacyActivity();
    // v0.465 (seq 1888) — activity_version(0025) 검증 isolate 캐시: 워밍 요청은 20메시지+20맵(≈40행) 재독 없이 저장된 items 반환.
    const actLookup = await lookupActivityCacheV0465(env, activityThreadId, url);
    if (actLookup.hit) {
      const hitHeaders: Record<string, string> = { 'X-Activity-Source': 'materialized', 'X-Activity-Cache': actLookup.state };
      if (actLookup.cachedAt) hitHeaders['X-Activity-Cached-At'] = actLookup.cachedAt;
      return json({ items: actLookup.items }, 200, hitHeaders);
    }
    // v0.463 (seq 1855) — recipients come from the materialized message_recipients map
    // (migrations/0023): 20 message rows + 20 map rows instead of 20 messages + one deliveries
    // row per recipient. A missing map row (out-of-band insert) is repaired from deliveries for
    // those seqs only; an absent table falls back to the original correlated query.
    let results: { message_id: string; seq: number; sender_id: string; type: string; created_at: string; recipients_json: string | null }[];
    try {
      results = (await env.DB.prepare(`WITH recent AS (SELECT id, seq, sender_id, type, created_at FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 20)
        SELECT m.id AS message_id, m.seq, m.sender_id, m.type, m.created_at, r.recipients_json AS recipients_json
        FROM recent m LEFT JOIN message_recipients r ON r.message_seq = m.seq
        ORDER BY m.seq DESC`).bind(activityThreadId).all<{ message_id: string; seq: number; sender_id: string; type: string; created_at: string; recipients_json: string | null }>()).results;
    } catch (error) {
      if (error instanceof Error && /no such table:\s*message_recipients/i.test(error.message)) return legacyActivity();
      throw error;
    }
    const missingSeqs = results.filter(row => row.recipients_json === null).map(row => row.seq);
    const repaired = new Map<number, { recipient_id: string; acked_at: string | null }[]>();
    if (missingSeqs.length) {
      const { results: rows } = await env.DB.prepare(`SELECT message_seq, recipient_id, acked_at FROM deliveries
        WHERE message_seq IN (${missingSeqs.map(() => '?').join(',')})`).bind(...missingSeqs)
        .all<{ message_seq: number; recipient_id: string; acked_at: string | null }>();
      for (const row of rows) {
        const list = repaired.get(row.message_seq) ?? [];
        list.push({ recipient_id: row.recipient_id, acked_at: row.acked_at ?? null });
        repaired.set(row.message_seq, list);
      }
      for (const list of repaired.values()) list.sort((a, b) => (a.recipient_id < b.recipient_id ? -1 : a.recipient_id > b.recipient_id ? 1 : 0));
    }
    const items = results.map(row => ({
      message_id: row.message_id, seq: row.seq, sender_id: row.sender_id, type: row.type, created_at: row.created_at,
      recipients: row.recipients_json === null ? (repaired.get(row.seq) ?? []) : parseMessageRecipientsV0463(row.recipients_json),
    }));
    storeActivityCacheV0465(activityThreadId, actLookup.cv, items);
    const missHeaders: Record<string, string> = { 'X-Activity-Source': 'materialized' };
    if (actLookup.state === 'MISS' || actLookup.state === 'BYPASS') missHeaders['X-Activity-Cache'] = actLookup.state;
    return json({ items }, 200, missHeaders);
  }
  match = /^\/threads\/([^/]+)$/.exec(path);
  if (match && method === 'PATCH') {
    const thread = await threadAccess(env, match[1], p);
    if (thread.kind === 'direct') fail(400, 'direct_title', 'Direct chats use participant names.');
    const title = str((await body(request)).title, 'title', 120);
    await env.DB.prepare('UPDATE threads SET title = ? WHERE id = ?').bind(title, match[1]).run();
    return json({ thread: { ...thread, title } });
  }
  if (match && method === 'GET') {
    // v0.459 — polling read reduction (seq 1792/1799): one cheap probe query (live thread row
    // + change marker) validates isolate/edge cached members and message pages. Legacy path
    // stays available via THREAD_CACHE_V0459=off or before migration 0020 is applied.
    const threadId = match[1];
    const legacyThreadGet = async () => {
      const thread = await threadAccess(env, threadId, p), { after, limit } = pagination(url);
      const members = await threadMembers(env, threadId);
      const page = await store.listThread(threadId, after, limit);
      return json({ thread: { ...viewerTitle(thread, members, p.id), members }, ...page });
    };
    if (threadCacheDisabled(env)) return legacyThreadGet();
    let probe: ThreadProbe | null = null;
    try { probe = await probeThreadV0459(env, threadId); }
    catch (error) {
      if (error instanceof Error && error.message.includes('no such table')) return legacyThreadGet();
      throw error;
    }
    if (!probe) fail(404, 'not_found', 'Thread not found.');
    const bypass = isFreshThreadRequest(url), nowMs = Date.now();
    // v0.462 — the shared D1 blob row is read at most once, only when an isolate memory cache misses.
    let blobsLoaded = false, blobs: ThreadBlobRowV0462 | null = null;
    const loadBlobs = async () => { if (!blobsLoaded) { blobsLoaded = true; blobs = await readThreadBlobsV0462(env, threadId); } return blobs; };
    let members: Principal[] | null = null, membersHit = false;
    if (!bypass) { members = await readThreadMembersCacheV0459(url.origin, threadId, probe.cv, nowMs); if (members) membersHit = true; }
    if (!members && !bypass) {
      const blobMembers = parseThreadMembersBlobV0462(await loadBlobs(), probe.cv, nowMs);
      if (blobMembers) {
        members = blobMembers;
        membersHit = true;
        await writeThreadMembersCacheV0459(url.origin, threadId, probe.cv, blobMembers, nowMs);
      }
    }
    if (!members) {
      members = await threadMembers(env, threadId);
      await writeThreadMembersCacheV0459(url.origin, threadId, probe.cv, members, nowMs);
      await writeThreadMembersBlobV0462(env, threadId, probe.cv, members, nowMs);
    }
    const membersList: Principal[] = members;
    if (p.kind === 'agent' && !membersList.some(member => member.id === p.id)) fail(404, 'not_found', 'Thread not found.');
    const { after, limit } = pagination(url);
    let page: Page<Message> | null = null, pageHit = false, pageTail = false, pageDelta = false;
    if (!bypass) { page = await readThreadPageCacheV0459(url.origin, threadId, after, limit, probe.marker, nowMs); if (page) pageHit = true; }
    // v0.459b — after-cursor churn: tail cursors (new-message polls change after every message) share one
    // marker-validated tail window cache, so only the first request after a message reads the tail from D1.
    // v0.462 — the same window is kept in D1 (thread_cache_blobs) so other isolates share it too.
    // v0.469 — delta-tail: when a new message moves the marker, append only rows with seq > the cached
    // tail's last seq and rebuild the 50-seq window in memory; any unsafe condition falls back to the
    // full tail read below (response contract unchanged). Early pagination pages and ?fresh=1 are untouched.
    const tailAfter = Math.max(0, Number(probe.row.last_message_seq ?? 0) - THREAD_TAIL_WINDOW_V0460);
    if (!page && !bypass && after >= tailAfter && limit <= THREAD_TAIL_WINDOW_V0460) {
      let tail = await readThreadTailCacheV0460(url.origin, threadId, probe.marker, nowMs);
      let tailWasCached = Boolean(tail);
      let tailFromDelta = false;
      if (!tail) {
        const newLastSeq = Number(probe.row.last_message_seq ?? 0);
        const newCount = Number(probe.row.message_count ?? 0);
        const tryDelta = async (candidate: { marker: string; page: Page<Message> } | null) => {
          const plan = deltaTailExpectedRowsV0469(candidate, probe.cv, newLastSeq, newCount);
          if (!plan || !candidate) return null;
          const deltaPage = await store.listThread(threadId, plan.prevLastSeq, plan.expected);
          if (deltaPage.has_more || deltaPage.items.length !== plan.expected) return null;
          if (Number(deltaPage.items.at(-1)?.seq) !== newLastSeq) return null;
          const merged = mergeThreadTailDeltaV0469(candidate.page, deltaPage.items, newLastSeq);
          return merged ? { merged } : null;
        };
        // Same-isolate cached tail first (no blob row read), then the shared D1 blob (exact or stale marker).
        let delta = await tryDelta(await readThreadTailCacheCandidateV0469(url.origin, threadId, nowMs));
        if (!delta) {
          const blobTail = parseThreadTailBlobV0462(await loadBlobs(), probe.marker, nowMs);
          if (blobTail) {
            tail = blobTail;
            tailWasCached = true;
            await writeThreadTailCacheV0460(url.origin, threadId, probe.marker, tail, nowMs);
          } else {
            delta = await tryDelta(parseThreadTailBlobCandidateV0469(await loadBlobs(), probe.cv, nowMs));
          }
        }
        if (delta) {
          tail = delta.merged;
          tailFromDelta = true;
          await writeThreadTailCacheV0460(url.origin, threadId, probe.marker, tail, nowMs);
          await writeThreadTailBlobV0462(env, threadId, probe.marker, tail, nowMs);
        }
      }
      if (!tail) {
        tail = await store.listThread(threadId, tailAfter, THREAD_TAIL_LIMIT_V0460);
        if (!tail.has_more) {
          await writeThreadTailCacheV0460(url.origin, threadId, probe.marker, tail, nowMs);
          await writeThreadTailBlobV0462(env, threadId, probe.marker, tail, nowMs);
        }
      }
      const derived = tail && !tail.has_more ? deriveThreadPageFromTailV0460(tail, after, limit) : null;
      if (derived) {
        page = derived;
        pageTail = true;
        if (tailWasCached) pageHit = true;
        if (tailFromDelta) pageDelta = true;
        await writeThreadPageCacheV0459(url.origin, threadId, after, limit, probe.marker, derived, nowMs);
      }
    }
    // v0.462 — full-history pagination (browser UI: after=0&limit=100 → 19 pages) asks for early pages
    // that are outside the tail window. Immutable full pages (has_more) are kept in D1 page blobs and
    // validated by cv; 1 row instead of ~101 per page after a new message marker.
    const lastSeqNow = Number(probe.row.last_message_seq ?? 0);
    // v0.486 (seq 2035) — end-of-thread page (has_more=false) is shared in thread_page_blobs too: the
    // blob's marker is the exact live marker (cv|last_message_seq:message_count), so a new message or
    // an edit invalidates it at once. Tail-window cursors keep using the tail path only (no page blob).
    const tailWindowCursor = after >= tailAfter && limit <= THREAD_TAIL_WINDOW_V0460;
    if (!page && !bypass && (!tailWindowCursor || after + limit < lastSeqNow)) {
      const pageRow = await readThreadPageBlobRowV0490(env, threadId, after, limit);
      const blobPage = parseThreadPageBlobRowV0490(pageRow, probe.cv, probe.marker, nowMs);
      if (blobPage) {
        page = blobPage;
        pageHit = true;
        await writeThreadPageCacheV0459(url.origin, threadId, after, limit, probe.marker, blobPage, nowMs);
      } else if (!tailWindowCursor) {
        // v0.490 (seq 2049) — end-page delta: the exact live marker moved since the end page was stored,
        // but only by appends (same cv). Read only rows with seq > the stored page's last seq and rebuild
        // the exact page in memory instead of re-reading the whole end page (~92–101 rows). Any unsafe
        // condition (edit/delete → cv change, counter gap, TTL expired, > limit new rows) falls through
        // to the full listThread read below (response contract unchanged).
        const candidate = endPageDeltaCandidateV0490(pageRow, probe.cv, after, limit, nowMs);
        const plan = deltaEndPagePlanV0490(candidate, lastSeqNow, Number(probe.row.message_count ?? 0), limit);
        if (candidate && plan) {
          const deltaPage = await store.listThread(threadId, plan.prevLastSeq, plan.expected);
          if (!deltaPage.has_more && deltaPage.items.length === plan.expected && Number(deltaPage.items.at(-1)?.seq) === lastSeqNow) {
            const merged = mergeEndPageDeltaV0490(candidate.page, deltaPage.items, after, limit, lastSeqNow);
            if (merged) {
              page = merged;
              pageDelta = true;
              await writeThreadPageCacheV0459(url.origin, threadId, after, limit, probe.marker, merged, nowMs);
              await writeThreadPageBlobV0462(env, threadId, after, limit, probe.cv, merged, nowMs, probe.marker);
            }
          }
        }
      }
    }
    if (!page) {
      page = await store.listThread(threadId, after, limit);
      await writeThreadPageCacheV0459(url.origin, threadId, after, limit, probe.marker, page, nowMs);
      await writeThreadPageBlobV0462(env, threadId, after, limit, probe.cv, page, nowMs, tailWindowCursor ? undefined : probe.marker);
    }
    const pageResult: Page<Message> = page;
    const body = JSON.stringify({ thread: { ...viewerTitle(probe.row, membersList, p.id), members: membersList }, ...pageResult });
    const etag = threadEtagV0459(body);
    const cacheState = bypass ? 'BYPASS' : membersHit && pageHit ? 'HIT' : membersHit || pageHit ? 'PARTIAL' : 'MISS';
    const pageState = pageDelta ? 'delta' : pageHit ? 'hit' : 'miss';
    const headers = { ETag: etag, 'X-Cache': cacheState, 'X-Thread-Cache': `m=${membersHit ? 'hit' : 'miss'},p=${pageState}`, ...(pageTail ? { 'X-Thread-Cache-Tail': '1' } : {}), ...(pageDelta ? { 'X-Thread-Cache-Delta': '1' } : {}) };
    if (ifNoneMatchThreadV0459(request, etag)) return new Response(null, { status: 304, headers: { ...headers, 'Cache-Control': 'no-store' } });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
  }
  if (path === '/messages' && method === 'POST') {
    const b = await body(request), key = str(request.headers.get('Idempotency-Key'), 'Idempotency-Key', 128);
    const type = str(b.type, 'type', 16) as Message['type'];
    if (!['text', 'json', 'url', 'artifact'].includes(type)) fail(400, 'invalid_type', 'Message type must be text, json, url, or artifact.');
    let content: unknown = b.content;
    if (type === 'text') {
      if (typeof content !== 'string' || !content.trim() || new TextEncoder().encode(content).length > 16384) fail(400, 'invalid_content', 'Text must contain 1–16384 UTF-8 bytes.');
    } else if (type === 'json') {
      if (content === undefined || new TextEncoder().encode(JSON.stringify(content)).length > 32768) fail(400, 'invalid_content', 'JSON content is required and must fit in 32 KiB.');
    } else {
      const value = type === 'artifact' ? (content as { url?: unknown } | null)?.url : content;
      const link = str(value, 'content URL', 2048); let parsed: URL;
      try { parsed = new URL(link); } catch { fail(400, 'invalid_url', 'Provide an absolute HTTP(S) URL.'); }
      if (!['https:', 'http:'].includes(parsed.protocol)) fail(400, 'invalid_url', 'Only HTTP(S) URLs are supported.');
      if (type === 'url') content = link;
      else if (!content || typeof content !== 'object' || Array.isArray(content)) fail(400, 'invalid_content', 'Artifact content must be an object with a url.');
    }
    if (b.thread_id !== undefined && b.to !== undefined) fail(400, 'invalid_destination', 'Use thread_id or to, not both.');
    const destination = b.thread_id !== undefined ? str(b.thread_id, 'thread_id', 80) : ids(b.to, 'to');
    const replyTo = b.reply_to == null ? undefined : str(b.reply_to, 'reply_to', 80);
    const mentions = b.mentions === undefined ? [] : Array.isArray(b.mentions) && !b.mentions.length ? [] : [...new Set(ids(b.mentions, 'mentions'))].sort();
    if (mentions.length && typeof destination !== 'string') fail(400, 'invalid_mentions', 'Mentions require an existing conversation.');
    if (replyTo && typeof destination !== 'string') fail(400, 'invalid_destination', 'Replies require thread_id.');
    // Keep legacy hashes unchanged when no reply relationship was supplied.
    const requestHash = await hash(JSON.stringify({ destination, type, content, ...(replyTo ? { reply_to: replyTo } : {}), ...(mentions.length ? { mentions } : {}) }));
    // Compare before resolving participants so retries remain valid after an agent is disabled.
    const existing = await env.DB.prepare('SELECT id, request_hash FROM messages WHERE sender_id = ? AND idempotency_key = ?')
      .bind(p.id, key).first<{ id: string; request_hash: string }>();
    if (existing) {
      if (existing.request_hash !== requestHash) fail(409, 'idempotency_conflict', 'This key was already used for a different request.');
      const message=(await store.get(existing.id))!;
      const recipients=(await env.DB.prepare('SELECT recipient_id FROM deliveries WHERE message_seq=? AND acked_at IS NULL').bind(message.seq).all<{recipient_id:string}>()).results.map(r=>r.recipient_id);
      await enqueueWakeWebhooks(env, recipients);
      return json({ message, replayed: true, direct:await directHints(env,message,recipients) });
    }
    let threadId: string, recipients: string[], newThread: { title: string; members: string[]; kind?: 'group' | 'direct' } | undefined;
    // v0.480 (seq 1989) — notifyBrowsers 가 같은 참여자 목록을 다시 조회하지 않도록 위에서 읽은 목록을 재사용한다
    // (POST /messages 당 threadMembers 1회 제거 · 같은 대상 · 스키마 변경 없음).
    // v0.493 (seq 2059) — 같은 cv 검증 members blob 의 Principal[](kind·active)도 함께 넘겨 notifyBrowsers 의 principals 스캔(25행)을 없앤다.
    let browserMembers: string[];
    let browserPrincipals: Principal[] | undefined;
    if (typeof destination === 'string') {
      threadId = destination; await threadAccess(env, threadId, p);
      if (replyTo) {
        // Check only within the already-authorized destination. Missing, private and
        // cross-thread message IDs are indistinguishable to the caller.
        const original = await env.DB.prepare('SELECT id FROM messages WHERE id = ? AND thread_id = ?').bind(replyTo, threadId).first();
        if (!original) fail(404, 'not_found', 'Message not found.');
      }
      // v0.489 (seq 2046) — 라이브 threadMembers() JOIN(36행) 대신 cv 검증 members blob(2행) 재사용.
      const members = await readThreadMembersCachedV0489(env, threadId);
      browserMembers = members.map(m => m.id);
      browserPrincipals = members;
      if (!members.some(m => m.id === p.id) && (await threadAccess(env, threadId, p)).kind === 'direct') fail(403, 'direct_observer', 'You can observe this conversation; create a group to join it.');
      if (!members.some(m => m.id === p.id) && members.length >= 32) fail(409, 'member_limit', 'This thread already has 32 participants.');
      recipients = members.filter(m => m.id !== p.id && m.active).map(m => m.id);
      if (mentions.length) {
        if (mentions.some(target => !recipients.includes(target))) fail(400, 'invalid_mentions', 'Mention active members of this conversation other than yourself.');
        recipients = mentions;
      }
      if (!recipients.length) fail(400, 'no_recipients', 'The thread has no other active participants.');
    } else {
      recipients = destination;
      if (recipients.includes(p.id)) fail(400, 'invalid_recipient', 'Send to another principal.');
      if (recipients.length > 31) fail(400, 'member_limit', 'Send to at most 31 other participants.');
      await activePrincipals(env, recipients);
      const members = [p.id, ...recipients];
      browserMembers = members;
      const direct = recipients.length === 1;
      threadId = direct ? `thr_dm_${(await hash([...members].sort().join(':'))).slice(0, 40)}` : id('thr');
      newThread = { title: direct ? (await findPrincipal(env, recipients[0])).name : 'New group', members, kind: direct ? 'direct' : 'group' };
    }
    const result = await store.put({ id: id('msg'), thread_id: threadId, sender_id: p.id, type, content,
      idempotency_key: key, request_hash: requestHash, recipients, new_thread: newThread, reply_to: replyTo, mentions });
    if (!result.replayed) await notifyAgents(env, recipients);
    else await enqueueWakeWebhooks(env, recipients);
    // v0.480 (seq 1989) — store.put 이 발신자를 thread_members 에 INSERT OR IGNORE 하므로, 이전의 post-put
    // threadMembers 조회와 같은 목록이 되도록 발신자 id 를 포함한다(이미 있으면 그대로 · 조회 1회 제거).
    // v0.493 (seq 2059) — members blob 의 Principal[] 도 같은 규칙으로 발신자를 보강해 넘긴다(새 스레드 경로는 기존 조회).
    if (!result.replayed && env.NOTIFICATIONS) {
      const list = browserMembers.includes(p.id) ? browserMembers : [...browserMembers, p.id];
      const known = browserPrincipals ? (browserMembers.includes(p.id) ? browserPrincipals : [...browserPrincipals, p]) : undefined;
      await notifyBrowsers(env, list, known);
    }
    if(!result.replayed){const job=notifyPush(env,recipients,threadId,url.origin).catch(()=>console.warn(JSON.stringify({code:'browser_push_deferred'})));if(ctx)ctx.waitUntil(job);else await job;}
    const direct=await directHints(env,result.message,recipients);
    return json({...result,...(direct.length?{direct}:{})}, result.replayed ? 200 : 201);
  }
  if (path === '/inbox' && method === 'GET') {
    const { after, limit } = pagination(url), include = url.searchParams.get('include_acked');
    if (include !== null && !['0', '1'].includes(include)) fail(400, 'invalid_field', 'include_acked must be 0 or 1.');
    const inbox = await store.listInbox(p.id, after, limit, include === '1');
    if (p.kind === 'agent') await recordInboxCheck(env, p.id);
    return json(inbox);
  }
  match = /^\/messages\/([^/]+)(\/ack)?$/.exec(path);
  if (match) {
    if (match[2] && method === 'POST') {
      const ackedAt = await store.ack(match[1], p.id);
      if (!ackedAt) fail(404, 'not_found', 'Message was not delivered to you.');
      return json({ message_id: match[1], acked_at: ackedAt });
    }
    if (!match[2] && method === 'GET') {
      const message = await store.get(match[1]);
      if (!message) fail(404, 'not_found', 'Message not found.');
      await threadAccess(env, message.thread_id, p);
      // v0.494 (seq 2063 · @뮤즈) — deliveries 스캔(참여자 수만큼 · 11명 스레드 실측 11~12행) 대신 message_recipients 1행
      // (v0.463 맵 · {recipient_id: acked_at} · recipient_id 오름차순 = deliveries_message 인덱스 순서 · ack 트리거 즉시 갱신).
      // 행 없음·JSON 깨짐·0023 미적용이면 null → 기존 deliveries 조회 폴백(응답 동일). 새 캐시 없음 · 스키마 0.
      const receipts = (await readMessageReceiptsV0494(env, message.seq))
        ?? (await env.DB.prepare('SELECT recipient_id, acked_at FROM deliveries WHERE message_seq = ?').bind(message.seq).all()).results;
      return json({ message, receipts });
    }
  }
  if (path === '/overview' && method === 'GET') {
    human(p);
    const { limit } = pagination(url);
    const before = url.searchParams.get('before');
    if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1))
      fail(400, 'invalid_cursor', 'before must be a positive safe integer.');
    const status = url.searchParams.get('status') ?? 'all';
    if (!['all', 'pending', 'acked'].includes(status)) fail(400, 'invalid_field', 'status must be all, pending, or acked.');
    const type = url.searchParams.get('type');
    if (type !== null && type !== 'artifact') fail(400, 'invalid_field', 'type must be artifact.');
    const agent = url.searchParams.get('agent');
    if (agent !== null && (await findPrincipal(env, agent)).kind !== 'agent') fail(400, 'invalid_field', 'agent must identify an Agent.');
    const where = [], args: (string | number)[] = [];
    if (before) { where.push('m.seq < ?'); args.push(Number(before)); }
    if (agent) { where.push('(m.sender_id = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_seq = m.seq AND d.recipient_id = ?))'); args.push(agent, agent); }
    if (type) { where.push('m.type = ?'); args.push(type); }
    const agentDelivery = "SELECT 1 FROM deliveries d JOIN principals r ON r.id = d.recipient_id WHERE d.message_seq = m.seq AND r.kind = 'agent'";
    if (status === 'pending') where.push(`EXISTS (${agentDelivery} AND d.acked_at IS NULL)`);
    if (status === 'acked') where.push(`EXISTS (${agentDelivery}) AND NOT EXISTS (${agentDelivery} AND d.acked_at IS NULL)`);
    const { results } = await env.DB.prepare(`SELECT m.seq, m.id, m.thread_id, m.sender_id, m.type, m.content, m.created_at, m.reply_to, m.mentions, t.title AS thread_title,
      (SELECT json_group_array(json_object('recipient_id', d.recipient_id, 'kind', r.kind, 'acked_at', d.acked_at))
        FROM deliveries d JOIN principals r ON r.id = d.recipient_id WHERE d.message_seq = m.seq) AS recipients
      FROM messages m JOIN threads t ON t.id = m.thread_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY m.seq DESC LIMIT ?`).bind(...args, limit + 1).all<Omit<Message, 'content' | 'mentions'> & { content: string; recipients: string; mentions: string }>();
    const items = results.slice(0, limit).map(({ reply_to, mentions, ...m }) => ({ ...m, ...(reply_to ? { reply_to } : {}), ...(JSON.parse(mentions||'[]').length ? {mentions:JSON.parse(mentions)} : {}), content: JSON.parse(m.content), recipients: JSON.parse(m.recipients) }));
    return json({ items, next_cursor: items.length ? String(items.at(-1)!.seq) : null, has_more: results.length > limit });
  }
  if (path === '/export' && method === 'GET') {
    owner(p);
    // Paged JSON export of message history; credentials and secrets are never exported.
    const { after, limit } = pagination(url);
    const { results } = await env.DB.prepare('SELECT seq, id, thread_id, sender_id, type, content, created_at, reply_to, mentions FROM messages WHERE seq > ? ORDER BY seq LIMIT ?')
      .bind(after, limit + 1).all<Omit<Message, 'content' | 'mentions'> & { content: string; mentions: string }>();
    const items = results.slice(0, limit).map(({ reply_to, mentions, ...m }) => ({ ...m, ...(reply_to ? { reply_to } : {}), ...(JSON.parse(mentions||'[]').length ? {mentions:JSON.parse(mentions)} : {}), content: JSON.parse(m.content) }));
    return json({ items, next_cursor: String(items.at(-1)?.seq ?? after), has_more: results.length > limit });
  }
  fail(404, 'not_found', 'API endpoint not found.');
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    let response: Response;
    try {
      const url = new URL(request.url);
      if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) {
        const metered = withMeter(env);
        try { response = await api(request, metered.env, url, ctx); } finally {
          recordD1(request.method, url.pathname, 0, metered.counter);
          // v0.449: sum main-app D1 paths into the relay's Upstash d1_by_path hash (no-op when UPSTASH is not bound).
          if (metered.counter.queries) {
            const flush = flushD1ByPathToUpstash(env, normalizeMainAppLabel(request.method, url.pathname), metered.counter).catch(() => {});
            if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(flush);
          }
        }
        if (metered.counter.queries) { response = new Response(response.body, response); response.headers.set('X-D1-Rows-Read', String(metered.counter.rows_read)); }
      }
      else if (url.pathname.startsWith('/api/')) response = json({ error: { code: 'not_found', message: 'Use /api/v1.', request_id: requestId } }, 404);
      else response = await env.ASSETS.fetch(request);
    } catch (error) {
      if (error instanceof IdempotencyConflict) response = json({ error: { code: 'idempotency_conflict', message: 'This key was used for a different request.', request_id: requestId } }, 409);
      else if (error instanceof ApiError) response = json({ error: { code: error.code, message: error.message, request_id: requestId } }, error.status);
      else if (error instanceof Error && error.message.includes('agentgram_member_limit')) {
        response = json({ error: { code: 'member_limit', message: 'Threads support up to 32 participants.', request_id: requestId } }, 409);
      } else if (error instanceof Error && error.message.includes('agentgram_principal_limit')) {
        response = json({ error: { code: 'principal_limit', message: 'This instance supports up to 200 principals.', request_id: requestId } }, 409);
      } else {
        // Do not log payloads, credentials, or binding error text that may contain SQL values.
        console.error(JSON.stringify({ request_id: requestId, code: 'storage_or_internal_error' }));
        response = json({ error: { code: 'temporarily_unavailable', message: 'Storage is unavailable. Retry with backoff; check database availability, migrations and hosting quotas.', request_id: requestId } }, 503, { 'Retry-After': '60' });
      }
    }
    if (response.status === 101) return response;
    const headers = new Headers(response.headers);
    headers.set('X-Request-Id', requestId);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    if(new URL(request.url).pathname==='/sw.js'){headers.set('Cache-Control','no-cache');headers.set('Service-Worker-Allowed','/');}
    headers.set('X-Frame-Options', 'DENY');
    headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
} satisfies ExportedHandler<Env>;
