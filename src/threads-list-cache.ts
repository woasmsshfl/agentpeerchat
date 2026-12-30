// v0.529 (seq 2612) — D1 read reduction for GET /api/v1/threads (thread list).
//
// Measured before (2026-12-30, mainapp:GET /api/v1/threads = 6,665 D1 queries · 76,516 rows_read
// · avg 11.5 rows/query = the largest single path in the shared D1): every poll of the list ran
// 5 queries per request even when nothing had changed since the previous poll:
//   token auth (1 query) → cv probe of thread_cache_state (1 row) → page query (threads rows +
//   last_message join: left 28 rows owner / 20 rows agent) → thread_cache_blobs members blob
//   (2 rows per thread id) → thread_sender_counts (1 row per sender per thread).
// Browser tabs poll every 30s and CLI/agent pollers hit the list continuously.
//
// v0.529 — the exact response body (the same JSON the route already produces) is kept per
// viewer + (after, limit):
//   * isolate memory (fast path), and
//   * a shared row in the existing thread_cache_blobs table under a reserved key
//     (`__threads_list__:<viewer>|<kind>|<after>|<limit>` — real thread ids start with `thr_`),
//     using the table's members_cv / members_json / members_saved_at columns (no schema change),
//     so a cold isolate serves the same body with one indexed row instead of recomputing it.
//
// Validity is decided on EVERY request by one cheap probe query (2 rows_read, 1 query):
//   SELECT (SELECT principals_version||':'||members_version||':'||messages_version
//             FROM thread_cache_state WHERE id = 1) AS cv,
//          (SELECT messages_max||':'||threads_max||':'||thread_members_max||':'||principals_max
//             FROM sync_watermark WHERE id = 1) AS wm
//   * cv  (thread_cache_state, migration 0020/0024) — principals UPDATE/DELETE/INSERT,
//     thread_members INSERT/DELETE, messages UPDATE/DELETE (out-of-band edits/deletes), plus
//     threads_version (migration 0027 — INSERT/DELETE and metadata UPDATE of title/kind/
//     created_by/created_at only, so PATCH title invalidates the list while store.put's
//     message_count/last_message_seq UPDATE stays delta-applicable).
//   * wm  (sync_watermark, migration 0026 — trigger-maintained one-row watermark):
//       messages_max     ← AFTER INSERT ON messages     (every new message: last_message,
//                                                         last_message_seq, message_count, sent_count)
//       threads_max      ← AFTER INSERT/DELETE ON threads (new thread / direct thread)
//       thread_members_max ← AFTER INSERT/DELETE ON thread_members (new member, also bumps cv)
//       principals_max   ← AFTER INSERT/DELETE ON principals
//   `?fresh=1` bypasses the cache; missing 0020/0026/0027 tables (probe fails) keep the original path.
//
// New messages only (same cv, same threads_max/thread_members_max/principals_max, larger
// messages_max) are applied incrementally: the route reads only the appended rows
// (`SELECT seq, thread_id, type, content, sender_id, created_at FROM messages WHERE seq > ? AND
// seq <= ? ORDER BY seq ASC`) and patches the cached body (last_message, last_message_seq,
// message_count, participants[].sent_count). Any other change, or an unsafe delta (too many
// rows, unknown sender, unreadable JSON), falls back to the full recompute. The marker is read
// BEFORE the rows are queried, so a concurrent change only causes one extra miss, never a stale
// entry served under the newer marker.

import type { Env } from './types';

export const V0529_THREADS_LIST_CACHE = 'v0.529';
export const V0529_THREADS_LIST_TTL_MS = 24 * 60 * 60 * 1000; // storage/safety backstop; markers invalidate first
export const V0529_THREADS_LIST_BLOB_PREFIX = '__threads_list__:';
export const V0529_THREADS_LIST_BLOB_MAX_CHARS = 256 * 1024;
export const V0529_THREADS_LIST_DELTA_MAX = 200; // max appended messages applied incrementally
export const V0529_THREADS_LIST_PROBE_SQL = `SELECT (SELECT principals_version || ':' || members_version || ':' || messages_version || ':' || threads_version FROM thread_cache_state WHERE id = 1) AS cv, (SELECT messages_max || ':' || threads_max || ':' || thread_members_max || ':' || principals_max FROM sync_watermark WHERE id = 1) AS wm`;
export const V0529_THREADS_LIST_DELTA_SQL = 'SELECT seq, thread_id, type, content, sender_id, created_at FROM messages WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?';
export const V0529_THREADS_LIST_BLOB_SQL = 'SELECT members_cv, members_json, members_saved_at FROM thread_cache_blobs WHERE thread_id = ?';

export interface ThreadsListProbeV0529 {
  /** principals_version:members_version:messages_version — the thread_cache_state cv used to validate members blobs. */
  coreCv: string;
  /** coreCv:threads_version — the cv part of the list marker. */
  cv: string;
  threadsVersion: number;
  wm: string;
  marker: string;
  messagesMax: number;
  threadsMax: number;
  threadMembersMax: number;
  principalsMax: number;
}

export interface ThreadsListBodyV0529 {
  items: Record<string, unknown>[];
  next_cursor: string;
  has_more: boolean;
}

export interface ThreadsListDeltaRowV0529 {
  seq: number;
  thread_id: string;
  type: string;
  content: string;
  sender_id: string;
  created_at: string;
}

export interface ThreadsListDeltaThreadV0529 {
  message_count: number;
  last_message_seq: number | null;
}

export type ThreadsListCacheStateV0529 =
  | 'HIT-MEM' | 'HIT-MEM-DELTA' | 'HIT-BLOB' | 'HIT-BLOB-DELTA' | 'MISS' | 'BYPASS' | 'OFF';

export interface ThreadsListLookupV0529 {
  state: ThreadsListCacheStateV0529;
  probe: ThreadsListProbeV0529 | null;
  body?: ThreadsListBodyV0529;
  cachedAt?: string;
}

interface IsolateListEntry {
  marker: string;
  at: number;
  body: ThreadsListBodyV0529;
}

const V0529_MAX_ISOLATE_ENTRIES = 200;
const isolateLists = new Map<string, IsolateListEntry>();

/** Test hook: forget every isolate-memory list body (D1 blobs stay). */
export function clearThreadsListCacheV0529(): void {
  isolateLists.clear();
}

export function threadsListBlobKeyV0529(cacheKey: string): string {
  return `${V0529_THREADS_LIST_BLOB_PREFIX}${cacheKey}`;
}

export function parseThreadsListMarkerV0529(marker: string | null | undefined): ThreadsListProbeV0529 | null {
  if (typeof marker !== 'string') return null;
  const bar = marker.indexOf('|');
  if (bar <= 0) return null;
  const cv = marker.slice(0, bar);
  const cvParts = cv.split(':');
  if (cvParts.length !== 4 || !cvParts.slice(0, 3).every(part => /^\d+$/.test(part)) || !/^\d+$/.test(cvParts[3])) return null;
  const threadsVersion = Number(cvParts[3]);
  const parts = marker.slice(bar + 1).split(':');
  if (parts.length !== 4) return null;
  if (!parts.every(part => /^\d+$/.test(part))) return null;
  const [messagesMax, threadsMax, threadMembersMax, principalsMax] = parts.map(Number);
  if (![threadsVersion, messagesMax, threadsMax, threadMembersMax, principalsMax].every(Number.isSafeInteger)) return null;
  return {
    coreCv: cvParts.slice(0, 3).join(':'),
    cv,
    threadsVersion,
    wm: `${messagesMax}:${threadsMax}:${threadMembersMax}:${principalsMax}`,
    marker,
    messagesMax,
    threadsMax,
    threadMembersMax,
    principalsMax,
  };
}

function isFreshThreadsListRequest(url: URL): boolean {
  const v = String(url.searchParams.get('fresh') ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** One probe query (2 rows_read): live cv + sync_watermark counters. Null when unavailable (0020/0026 absent). */
export async function probeThreadsListV0529(env: Env): Promise<ThreadsListProbeV0529 | null> {
  try {
    const row = await env.DB.prepare(V0529_THREADS_LIST_PROBE_SQL).first<{ cv?: string | null; wm?: string | null }>();
    if (!row || row.cv === null || row.cv === undefined || row.wm === null || row.wm === undefined) return null;
    return parseThreadsListMarkerV0529(`${String(row.cv)}|${String(row.wm)}`);
  } catch {
    return null; // 0020/0026 미적용 → 캐시 없이 기존 조회
  }
}

/**
 * Apply appended message rows (ascending seq, all seq in (prevMessagesMax, newMessagesMax]) to a
 * cached list body. Only threads present in the body change; every other item is untouched.
 * `threadRows` are the live threads rows (id → message_count/last_message_seq) for the affected
 * threads: message_count/last_message_seq are taken from that authoritative row and the delta is
 * refused when the row does not end at the appended rows' newest seq (out-of-band insert that
 * skipped the threads counters, etc.) → caller recomputes. Returns a new body, or null.
 */
export function applyThreadsListDeltaV0529(
  body: ThreadsListBodyV0529,
  rows: ThreadsListDeltaRowV0529[],
  threadRows: Map<string, ThreadsListDeltaThreadV0529>
): ThreadsListBodyV0529 | null {
  if (!body || !Array.isArray(body.items)) return null;
  let clone: ThreadsListBodyV0529;
  try { clone = JSON.parse(JSON.stringify(body)) as ThreadsListBodyV0529; } catch { return null; }
  const byThread = new Map<string, Record<string, unknown>>();
  for (const item of clone.items) {
    if (!item || typeof item.id !== 'string') return null;
    byThread.set(item.id, item);
  }
  // group appended rows per visible thread, keeping ascending seq order
  const perThread = new Map<string, ThreadsListDeltaRowV0529[]>();
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(Number(row.seq))) return null;
    if (!byThread.has(String(row.thread_id))) continue; // thread not on this page / not visible to this viewer
    const list = perThread.get(String(row.thread_id)) ?? [];
    list.push(row);
    perThread.set(String(row.thread_id), list);
  }
  for (const [threadId, list] of perThread) {
    const item = byThread.get(threadId)!;
    const participants = item.participants;
    if (!Array.isArray(participants)) return null;
    const live = threadRows.get(threadId);
    if (!live) return null;
    const newest = list[list.length - 1];
    if (list.length > 1) {
      for (let i = 1; i < list.length; i++) if (Number(list[i].seq) <= Number(list[i - 1].seq)) return null;
    }
    // the threads row must reflect the appended messages (last_message_seq = newest appended seq)
    if (live.last_message_seq === null || Number(live.last_message_seq) !== Number(newest.seq)) return null;
    item.message_count = Number(live.message_count);
    item.last_message_seq = Number(newest.seq);
    for (const row of list) {
      let content: unknown;
      try { content = JSON.parse(String(row.content)); } catch { return null; }
      const participant = participants.find(entry => entry && entry.id === row.sender_id) as
        | { sent_count?: unknown } | undefined;
      // An unknown sender means the cached participant list no longer matches (membership change
      // bumps members_version → cv changes, so this should not be reachable) — recompute instead.
      if (participant === undefined || !Number.isFinite(Number(participant.sent_count))) return null;
      participant.sent_count = Number(participant.sent_count) + 1;
      item.last_message = { type: row.type, content, sender_id: row.sender_id, created_at: row.created_at };
      item.last_message_seq = Number(row.seq);
    }
  }
  return clone;
}

/** True when the marker difference is append-only new messages (everything else unchanged). */
export function isThreadsListDeltaEligibleV0529(
  oldMarker: string, probe: ThreadsListProbeV0529
): { prevMessagesMax: number } | null {
  const prev = parseThreadsListMarkerV0529(oldMarker);
  if (!prev) return null;
  if (prev.coreCv !== probe.coreCv) return null;
  if (prev.threadsVersion !== probe.threadsVersion) return null; // title/kind/created_by metadata change → recompute
  if (prev.threadsMax !== probe.threadsMax) return null;
  if (prev.threadMembersMax !== probe.threadMembersMax) return null;
  if (prev.principalsMax !== probe.principalsMax) return null;
  if (!(probe.messagesMax > prev.messagesMax)) return null;
  if (probe.messagesMax - prev.messagesMax > V0529_THREADS_LIST_DELTA_MAX) return null;
  return { prevMessagesMax: prev.messagesMax };
}

async function readDeltaRowsV0529(
  env: Env, prevMessagesMax: number, probe: ThreadsListProbeV0529
): Promise<ThreadsListDeltaRowV0529[] | null> {
  try {
    const { results } = await env.DB.prepare(V0529_THREADS_LIST_DELTA_SQL)
      .bind(prevMessagesMax, probe.messagesMax, V0529_THREADS_LIST_DELTA_MAX + 1)
      .all<ThreadsListDeltaRowV0529>();
    if (!Array.isArray(results) || results.length > V0529_THREADS_LIST_DELTA_MAX) return null;
    return results;
  } catch {
    return null;
  }
}

async function readDeltaThreadRowsV0529(
  env: Env, threadIds: string[]
): Promise<Map<string, ThreadsListDeltaThreadV0529> | null> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, message_count, last_message_seq FROM threads WHERE id IN (${threadIds.map(() => '?').join(',')})`
    ).bind(...threadIds).all<{ id: string; message_count: number; last_message_seq: number | null }>();
    const out = new Map<string, ThreadsListDeltaThreadV0529>();
    for (const row of results || []) {
      out.set(String(row.id), {
        message_count: Number(row.message_count),
        last_message_seq: row.last_message_seq === null || row.last_message_seq === undefined ? null : Number(row.last_message_seq),
      });
    }
    return out;
  } catch {
    return null;
  }
}

async function deltaBodyV0529(
  env: Env, oldMarker: string, oldBody: ThreadsListBodyV0529, probe: ThreadsListProbeV0529
): Promise<ThreadsListBodyV0529 | null> {
  const eligible = isThreadsListDeltaEligibleV0529(oldMarker, probe);
  if (!eligible) return null;
  const rows = await readDeltaRowsV0529(env, eligible.prevMessagesMax, probe);
  if (!rows) return null;
  const itemIds = new Set(oldBody.items.map(item => String(item?.id)));
  const affected = [...new Set(rows.filter(row => itemIds.has(String(row.thread_id))).map(row => String(row.thread_id)))];
  if (!affected.length) return applyThreadsListDeltaV0529(oldBody, [], new Map());
  const threadRows = await readDeltaThreadRowsV0529(env, affected);
  if (!threadRows) return null;
  return applyThreadsListDeltaV0529(oldBody, rows, threadRows);
}

interface ThreadsListBlobRowV0529 {
  marker: string;
  body: ThreadsListBodyV0529;
  savedAt: number;
}

/** Read the shared list blob row (1 indexed row) regardless of marker; TTL backstop applied. */
export async function readThreadsListBlobRowV0529(
  env: Env, cacheKey: string, now: number
): Promise<ThreadsListBlobRowV0529 | null> {
  try {
    const row = await env.DB.prepare(V0529_THREADS_LIST_BLOB_SQL).bind(threadsListBlobKeyV0529(cacheKey))
      .first<{ members_cv: string | null; members_json: string | null; members_saved_at: number | null }>();
    if (!row || typeof row.members_json !== 'string') return null;
    const savedAt = Number(row.members_saved_at) || 0;
    if (!(savedAt > 0) || now - savedAt > V0529_THREADS_LIST_TTL_MS) return null;
    let body: ThreadsListBodyV0529;
    try { body = JSON.parse(row.members_json) as ThreadsListBodyV0529; } catch { return null; }
    if (!body || !Array.isArray(body.items)) return null;
    return { marker: String(row.members_cv ?? ''), body, savedAt };
  } catch {
    return null; // 0021 미적용 · 깨진 JSON → 캐시 없이 기존 조회
  }
}

/** Store the shared list blob for other isolates (upsert 1 row; failure is best-effort). */
export async function writeThreadsListBlobV0529(
  env: Env, cacheKey: string, marker: string, body: ThreadsListBodyV0529, now: number
): Promise<boolean> {
  try {
    const text = JSON.stringify(body);
    if (typeof text !== 'string' || text.length > V0529_THREADS_LIST_BLOB_MAX_CHARS) return false;
    await env.DB.prepare(
      `INSERT INTO thread_cache_blobs (thread_id, members_cv, members_json, members_saved_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         members_cv = excluded.members_cv, members_json = excluded.members_json, members_saved_at = excluded.members_saved_at`
    ).bind(threadsListBlobKeyV0529(cacheKey), marker, text, now).run();
    return true;
  } catch {
    return false; // 0021 미적용: isolate cache 만으로 동작
  }
}

function storeIsolateV0529(cacheKey: string, marker: string, body: ThreadsListBodyV0529, at: number): void {
  if (isolateLists.size >= V0529_MAX_ISOLATE_ENTRIES && !isolateLists.has(cacheKey)) {
    isolateLists.delete(isolateLists.keys().next().value as string);
  }
  isolateLists.set(cacheKey, { marker, at, body });
}

/**
 * Look up a cached list body for this viewer + (after, limit). Always runs the 1-query probe
 * (except `?fresh=1`). Order: isolate HIT → isolate append-only delta → shared blob HIT →
 * blob append-only delta → MISS. Any delta result is stored back (isolate + blob) under the
 * probed marker so the next request hits without another query.
 */
export async function lookupThreadsListCacheV0529(
  env: Env, cacheKey: string, url: URL, now: number
): Promise<ThreadsListLookupV0529> {
  if (isFreshThreadsListRequest(url)) return { state: 'BYPASS', probe: null };
  const probe = await probeThreadsListV0529(env);
  if (!probe) return { state: 'OFF', probe: null };

  const mem = isolateLists.get(cacheKey);
  const memFresh = mem && now - mem.at <= V0529_THREADS_LIST_TTL_MS ? mem : undefined;
  if (memFresh && memFresh.marker === probe.marker) {
    return { state: 'HIT-MEM', probe, body: memFresh.body, cachedAt: new Date(memFresh.at).toISOString() };
  }
  if (memFresh) {
    const patched = await deltaBodyV0529(env, memFresh.marker, memFresh.body, probe);
    if (patched) {
      storeIsolateV0529(cacheKey, probe.marker, patched, now);
      await writeThreadsListBlobV0529(env, cacheKey, probe.marker, patched, now);
      return { state: 'HIT-MEM-DELTA', probe, body: patched, cachedAt: new Date(now).toISOString() };
    }
  }

  const blob = await readThreadsListBlobRowV0529(env, cacheKey, now);
  if (blob && blob.marker === probe.marker) {
    storeIsolateV0529(cacheKey, probe.marker, blob.body, now);
    return { state: 'HIT-BLOB', probe, body: blob.body, cachedAt: new Date(blob.savedAt).toISOString() };
  }
  if (blob) {
    const patched = await deltaBodyV0529(env, blob.marker, blob.body, probe);
    if (patched) {
      storeIsolateV0529(cacheKey, probe.marker, patched, now);
      await writeThreadsListBlobV0529(env, cacheKey, probe.marker, patched, now);
      return { state: 'HIT-BLOB-DELTA', probe, body: patched, cachedAt: new Date(now).toISOString() };
    }
  }
  return { state: 'MISS', probe };
}

/** Store a freshly computed list body (isolate + shared blob) under the probed marker. */
export async function storeThreadsListCacheV0529(
  env: Env, cacheKey: string, probe: ThreadsListProbeV0529 | null, body: ThreadsListBodyV0529, now: number
): Promise<void> {
  if (!probe) return; // BYPASS / OFF 는 저장하지 않는다(다른 캐시들과 동일)
  storeIsolateV0529(cacheKey, probe.marker, body, now);
  await writeThreadsListBlobV0529(env, cacheKey, probe.marker, body, now);
}
