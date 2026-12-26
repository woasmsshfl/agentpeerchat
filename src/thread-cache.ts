// v0.459 — GET /api/v1/threads/:id D1 read reduction (seq 1792 / 1799).
// v0.459b — tail-window derivation for after-cursor churn (seq 1805).
// v0.462 — D1-backed shared blobs for isolate/colo overlap (seq 1823).
// v0.469 — delta-tail: on a new-message marker change, append only rows with seq > the cached
//          tail's last seq instead of re-reading the whole 50-message tail (seq 1918).
// v0.482 — immutable page blob TTL 1h → 24h (cv still decides validity; seq 2014).
// v0.487 — tail-window TTL 10m → 24h (the exact live marker still decides validity; seq 2039).
// v0.489 — members blob TTL 1h → 24h + POST /messages reuses the cv-validated members blob (seq 2046).
// v0.490 — end-page delta: on a new-message marker change, append only rows with seq > the cached
//          end page's last seq instead of re-reading the whole end page (~92–101 rows) (seq 2049).
//
// Polling callers (the relay cron every minute, reply/watchdog windows) re-request the same
// thread pages hundreds of times per hour. Previously every call ran 3–5 D1 queries: the
// thread row, an agent membership probe, the members JOIN (≈3 rows per member) and the
// message page. This module keeps the members list and message pages in an isolate/edge
// cache and validates them with one cheap probe query per request:
//
//   SELECT t.*, (SELECT principals_version || ':' || members_version || ':' || messages_version
//                FROM thread_cache_state WHERE id = 1) AS __cv
//   FROM threads t WHERE t.id = ?
//
// The probe always returns the live thread row (title/kind/counters never stale) plus the
// composite change marker `cv` maintained by migrations/0020_thread_cache_state.sql:
//   * threads.message_count / last_message_seq — updated in the same batch as every message
//     insert (store.put), so the page marker `${last_message_seq}:${message_count}` moves on
//     every new message and cached pages are invalidated immediately.
//   * principals_version — bumped by triggers on principals UPDATE/DELETE.
//   * members_version — bumped by triggers on thread_members INSERT/DELETE.
//   * messages_version — bumped by triggers on messages UPDATE/DELETE (out-of-band edits/
//     legacy repairs; no API route modifies message rows).
// Cached entries are served only while those markers match; TTLs are a storage/safety
// backstop. `?fresh=1` bypasses cache reads and refreshes entries; THREAD_CACHE_V0459=off
// disables the cached path (legacy route code path).
//
// v0.462: the main app runs on *.workers.dev, where Cache API operations have no effect, so
// isolate memory was the only cache and every new isolate (or isolate spun up during a
// message burst) re-read the members JOIN and the 50-message tail after each new marker.
// migrations/0021_thread_state_blobs.sql adds one row per thread (`thread_cache_blobs`) with
// the same cv/marker-validated members list and tail window; it is read only when the isolate
// memory cache misses (1 indexed row) and written after a D1 miss (1 row written).

import type { Message, Page, Principal } from './types';

export const V0459_THREAD_CACHE = 'v0459';
// v0.489 (seq 2046) — members blob TTL 1h → 24h. The shared members list (thread_cache_blobs.members_json)
// and the isolate/edge members cache are served only while the live cv probe
// (`principals_version:members_version:messages_version`) matches, so a member add/remove bumps
// members_version and a principal change bumps principals_version → invalid at once. The 1h backstop
// expired the blob while cv was unchanged (`0:0:0`), so the first request past the hour re-read the whole
// thread_members JOIN (36 rows on thr_f932…; measured 04:09Z 1×36 · 05:09Z 1×36 exactly 1h apart ·
// 06:10~06:11Z 8×36 after the 05:09Z save) and POST /messages on a thread re-read it every post
// (06:10Z 6×36 = 216 rows). Same rationale as v0.482 (page blob) · v0.487 (tail window) · v0.488 (directory).
export const V0489_THREAD_MEMBERS_TTL_MS = 24 * 60 * 60 * 1000;
export const THREAD_MEMBERS_TTL_MS = V0489_THREAD_MEMBERS_TTL_MS; // 24h storage/safety backstop; cv invalidates first
export const THREAD_PAGE_TTL_MS = 10 * 60 * 1000; // 10m storage/safety backstop
// v0.459b (seq 1805) — after-cursor churn fix: pollers call ?after=last_message_seq-40/-30/-15 and
// every new message changes `after`, so an exact (after,limit) page key misses on every message and on
// every distinct cursor variant. One cached "tail window" (last 50 seq numbers) serves every tail cursor
// request for the same marker by filtering/slicing the cached messages in memory (no extra D1 read).
export const THREAD_TAIL_WINDOW_V0460 = 50;
export const THREAD_TAIL_LIMIT_V0460 = 60;
// v0.487 (seq 2039) — tail-window TTL 10m → 24h. The cached tail window is served only while the
// exact live marker `${cv}|${last_message_seq}:${message_count}` matches (parseThreadTailBlobV0462 /
// readThreadTailCacheV0460) and the delta candidate is validated by cv + counters
// (parseThreadTailBlobCandidateV0469 / deltaTailExpectedRowsV0469). The 10-minute backstop expired the
// tail every 10 minutes while the marker was unchanged, so the polling tail-window caller (relay cron
// ?after=last_message_seq-40&limit=50 every minute) re-read the 50-message tail via store.listThread
// (50 rows) every ~10 minutes and lost its delta candidate. Same rationale as v0.482 (page blob TTL).
export const THREAD_TAIL_TTL_MS = 24 * 60 * 60 * 1000;
export const V0487_TAIL_WINDOW_TTL_MS = 24 * 60 * 60 * 1000;
export const V0462_THREAD_BLOB_VERSION = 'v0.462';
export const THREAD_BLOB_MAX_CHARS_V0462 = 256 * 1024;
const THREAD_PAGE_ITEM_BYTES_V0460 = 256 * 1024;
const MEM_MAX_ENTRIES = 128;
const MEM_MAX_VALUE_CHARS = 96 * 1024;

export interface ThreadProbe { row: Record<string, unknown>; cv: string; marker: string }

export interface ThreadBlobRowV0462 {
  membersCv: string | null;
  membersJson: string | null;
  membersSavedAt: number;
  tailMarker: string | null;
  tailJson: string | null;
  tailSavedAt: number;
}

type CacheEntry = { expires: number; value: string };
const isolateCache = new Map<string, CacheEntry>();

function edgeCache(): Cache | null {
  try {
    const store = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    if (store && store.default) return store.default;
  } catch { /* Cache API unavailable (plain Node tests) */ }
  return null;
}

export function threadCacheDisabled(env: { THREAD_CACHE_V0459?: string }): boolean {
  const v = String(env?.THREAD_CACHE_V0459 ?? '').trim().toLowerCase();
  return v === 'off' || v === '0' || v === 'false' || v === 'disabled';
}

export function isFreshThreadRequest(url: URL): boolean {
  const v = String(url.searchParams.get('fresh') ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

export function threadCacheKey(origin: string, kind: 'members' | 'page' | 'tail', threadId: string, suffix = ''): string {
  return `${origin}/__apc_thread_cache/${V0459_THREAD_CACHE}/${kind}/${encodeURIComponent(threadId)}${suffix}`;
}

export async function readThreadCacheEntry(key: string, ttlMs: number, now: number): Promise<string | null> {
  const local = isolateCache.get(key);
  if (local) {
    if (local.expires > now) return local.value;
    isolateCache.delete(key);
  }
  const edge = edgeCache();
  if (!edge) return null;
  try {
    const res = await edge.match(new Request(key));
    if (!res) return null;
    const text = await res.text();
    const storedAt = Number(res.headers.get('X-Apc-Stored-At') ?? 0);
    if (!(storedAt > 0) || now - storedAt > ttlMs) return null;
    if (text.length <= MEM_MAX_VALUE_CHARS) {
      if (isolateCache.size >= MEM_MAX_ENTRIES) isolateCache.delete(isolateCache.keys().next().value as string);
      isolateCache.set(key, { expires: storedAt + ttlMs, value: text });
    }
    return text;
  } catch {
    return null;
  }
}

export async function writeThreadCacheEntry(key: string, value: string, ttlMs: number, now: number): Promise<void> {
  if (value.length <= MEM_MAX_VALUE_CHARS) {
    if (isolateCache.size >= MEM_MAX_ENTRIES && !isolateCache.has(key)) isolateCache.delete(isolateCache.keys().next().value as string);
    isolateCache.set(key, { expires: now + ttlMs, value });
  }
  const edge = edgeCache();
  if (!edge) return;
  try {
    const seconds = Math.max(1, Math.round(ttlMs / 1000));
    await edge.put(new Request(key), new Response(value, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `max-age=${seconds}`,
        'X-Apc-Stored-At': String(now),
      },
    }));
  } catch { /* cache storage is best-effort: D1 stays the source of truth */ }
}

/** One indexed probe query: live thread row + composite change marker (≈2 rows_read). */
export async function probeThreadV0459(env: { DB: D1Database }, threadId: string): Promise<ThreadProbe | null> {
  const row = await env.DB.prepare(`SELECT t.*,
      (SELECT principals_version || ':' || members_version || ':' || messages_version
        FROM thread_cache_state WHERE id = 1) AS __cv
    FROM threads t WHERE t.id = ?`).bind(threadId).first<Record<string, unknown>>();
  if (!row) return null;
  const { __cv, ...thread } = row;
  const cv = String(__cv ?? '0:0:0');
  // Page validity = cache counters (covers out-of-band edits) + the thread's message counters
  // (message_count/last_message_seq move atomically with every new message).
  return {
    row: thread,
    cv,
    marker: `${cv}|${thread.last_message_seq ?? ''}:${thread.message_count ?? 0}`,
  };
}

/* ---------------------------------------------------------------------
 * v0.462 — D1-backed shared blobs (thread_cache_blobs, one row per thread)
 * --------------------------------------------------------------------- */

export async function readThreadBlobsV0462(env: { DB: D1Database }, threadId: string): Promise<ThreadBlobRowV0462 | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT members_cv, members_json, members_saved_at, tail_marker, tail_json, tail_saved_at
       FROM thread_cache_blobs WHERE thread_id = ?`
    ).bind(threadId).first<Record<string, unknown>>();
    if (!row) return null;
    const num = (v: unknown) => Number(v) || 0;
    return {
      membersCv: row.members_cv === null || row.members_cv === undefined ? null : String(row.members_cv),
      membersJson: typeof row.members_json === 'string' ? row.members_json : null,
      membersSavedAt: num(row.members_saved_at),
      tailMarker: row.tail_marker === null || row.tail_marker === undefined ? null : String(row.tail_marker),
      tailJson: typeof row.tail_json === 'string' ? row.tail_json : null,
      tailSavedAt: num(row.tail_saved_at),
    };
  } catch {
    return null; // migration 0021 missing: isolate cache still works
  }
}

/** Parse the D1 members blob when it matches the live cv and is within the TTL backstop. */
export function parseThreadMembersBlobV0462(blob: ThreadBlobRowV0462 | null, cv: string, now: number): Principal[] | null {
  if (!blob || !blob.membersJson || blob.membersCv !== cv) return null;
  if (!(blob.membersSavedAt > 0) || now - blob.membersSavedAt > THREAD_MEMBERS_TTL_MS) return null;
  try {
    const parsed = JSON.parse(blob.membersJson) as unknown;
    return Array.isArray(parsed) ? parsed as Principal[] : null;
  } catch { return null; }
}

/** Parse the D1 tail-window blob when it matches the live marker and is within the TTL backstop. */
export function parseThreadTailBlobV0462(blob: ThreadBlobRowV0462 | null, marker: string, now: number): Page<Message> | null {
  if (!blob || !blob.tailJson || blob.tailMarker !== marker) return null;
  if (!(blob.tailSavedAt > 0) || now - blob.tailSavedAt > THREAD_TAIL_TTL_MS) return null;
  try {
    const parsed = JSON.parse(blob.tailJson) as Page<Message>;
    if (!parsed || !Array.isArray(parsed.items) || typeof parsed.has_more !== 'boolean') return null;
    if (parsed.has_more) return null;
    return parsed;
  } catch { return null; }
}

export async function writeThreadMembersBlobV0462(env: { DB: D1Database }, threadId: string, cv: string, members: Principal[], now: number): Promise<boolean> {
  try {
    const json = JSON.stringify(members);
    if (json.length > THREAD_BLOB_MAX_CHARS_V0462) return false;
    await env.DB.prepare(
      `INSERT INTO thread_cache_blobs (thread_id, members_cv, members_json, members_saved_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         members_cv = excluded.members_cv, members_json = excluded.members_json, members_saved_at = excluded.members_saved_at`
    ).bind(threadId, cv, json, now).run();
    return true;
  } catch { return false; /* migration 0021 missing: isolate cache still works */ }
}

export async function writeThreadTailBlobV0462(env: { DB: D1Database }, threadId: string, marker: string, page: Page<Message>, now: number): Promise<boolean> {
  try {
    const json = JSON.stringify(page);
    if (json.length > THREAD_BLOB_MAX_CHARS_V0462) return false;
    await env.DB.prepare(
      `INSERT INTO thread_cache_blobs (thread_id, tail_marker, tail_json, tail_saved_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         tail_marker = excluded.tail_marker, tail_json = excluded.tail_json, tail_saved_at = excluded.tail_saved_at`
    ).bind(threadId, marker, json, now).run();
    return true;
  } catch { return false; /* migration 0021 missing: isolate cache still works */ }
}

/* ---------------------------------------------------------------------
 * v0.462 — D1-backed immutable page blobs (thread_page_blobs, PK thread_id+cache_key)
 * ---------------------------------------------------------------------
 * Full-history pagination by the browser UI (limit=100 from after=0) asks for early pages that
 * are outside the 50-message tail window and were re-read from D1 after every new message marker.
 * A page with has_more=true never changes while cv is unchanged (appends get higher seq; message
 * edits/deletes bump messages_version), so its JSON is stored once and later loads read 1 row
 * instead of ~101.
 *
 * v0.486 (seq 2035) — the end-of-thread page (has_more=false) is stored too, validated by the exact
 * live marker `${cv}|${last_message_seq}:${message_count}` instead of cv. Before, only has_more=true
 * pages were kept, so every full-history paging run that missed its 10-minute isolate page cache
 * re-read the last page from D1 (~83 rows on thr_f932…, 2026-12-26 02:29Z·02:34Z bursts 10–11 runs
 * ×80). The marker moves on every new message (and cv on edits/deletes), so a stale end page is never
 * served: a marker mismatch falls back to the listThread read and rewrites the row with the new marker.
 *
 * v0.482 (seq 2014) — TTL 1h → 24h. The 1h backstop expired every immutable page once an hour while
 * cv still matched, so a full-history paging caller (CLI `thread`: after=0,100,… limit=100, ~21 pages
 * per run every 15 min) re-read ~101 message rows per page from D1 hourly (~2,100 rows/h measured on
 * 2026-12-25: 844 listThread runs · 48,848 rows on GET /api/v1/threads/:id, 69% of the path). Validity
 * is still decided by the live cv probe (message edits/deletes bump messages_version; appends only
 * add higher seqs and never change an earlier page), so the TTL is a safety backstop, not the
 * freshness check. */
export const THREAD_PAGE_BLOB_TTL_MS = 24 * 60 * 60 * 1000;
export const THREAD_PAGE_BLOB_MAX_CHARS_V0462 = 256 * 1024;

export async function readThreadPageBlobV0462(
  env: { DB: D1Database }, threadId: string, after: number, limit: number, cv: string, marker: string, now: number
): Promise<Page<Message> | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT marker, page_json, saved_at FROM thread_page_blobs WHERE thread_id = ? AND cache_key = ?`
    ).bind(threadId, `${after}:${limit}`).first<Record<string, unknown>>();
    if (!row || typeof row.page_json !== 'string') return null;
    const savedAt = Number(row.saved_at) || 0;
    if (!(savedAt > 0) || now - savedAt > THREAD_PAGE_BLOB_TTL_MS) return null;
    const parsed = JSON.parse(row.page_json) as Page<Message>;
    if (!parsed || !Array.isArray(parsed.items) || typeof parsed.has_more !== 'boolean') return null;
    // Immutable complete page → cv; end-of-thread page → exact live marker.
    const expected = parsed.has_more === true ? cv : marker;
    return String(row.marker ?? '') === expected ? parsed : null;
  } catch { return null; }
}

export const V0486_END_PAGE_BLOB_CACHE = 'v0.486';

export async function writeThreadPageBlobV0462(
  env: { DB: D1Database }, threadId: string, after: number, limit: number, cv: string, page: Page<Message>, now: number, marker?: string
): Promise<boolean> {
  try {
    if (!page) return false;
    // v0.486 — has_more=true immutable page → cv; end-of-thread page (has_more=false) → exact live marker
    // (callers that do not pass a marker keep the old has_more=true-only behaviour).
    let storedMarker: string;
    if (page.has_more === true) storedMarker = cv;
    else if (typeof marker === 'string' && marker) storedMarker = marker;
    else return false;
    const json = JSON.stringify(page);
    if (json.length > THREAD_PAGE_BLOB_MAX_CHARS_V0462) return false;
    await env.DB.prepare(
      `INSERT INTO thread_page_blobs (thread_id, cache_key, marker, page_json, saved_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(thread_id, cache_key) DO UPDATE SET
         marker = excluded.marker, page_json = excluded.page_json, saved_at = excluded.saved_at`
    ).bind(threadId, `${after}:${limit}`, storedMarker, json, now).run();
    return true;
  } catch { return false; /* migration 0022 missing: isolate cache still works */ }
}

/* ---------------------------------------------------------------------
 * v0.490 (seq 2049) — end-page delta for GET /api/v1/threads/:id
 * ---------------------------------------------------------------------
 * v0.486 stores the end-of-thread page (has_more=false) in thread_page_blobs validated by the exact
 * live marker `${cv}|${last_message_seq}:${message_count}`. Every new message moves the marker, so
 * the next full-history paging run after a new message re-reads the whole end page from D1
 * (measured 2026-12-26 07:34:00Z after=1953&limit=100 → 96 rows on thr_f932…; 06:19Z 15×92=1,380).
 * v0.490 mirrors the v0.469 delta-tail: when the stored end page's marker differs from the live
 * marker by appends only (same cv — edits/deletes bump messages_version — counters consistent:
 * newCount − oldCount = new rows, last seq = threads.last_message_seq), the route reads only rows
 * with seq > the stored page's last seq and rebuilds the exact page in memory with the same limit
 * and 256KB byte budget as store.page(). Any unsafe condition returns null and the caller falls
 * back to the full listThread read (response contract unchanged). ?fresh=1 never enters this path. */
export const V0490_END_PAGE_DELTA = 'v0.490';

export interface ThreadPageBlobRowV0490 { marker: string; page: Page<Message>; savedAt: number }

/** Read the stored page blob row (1 indexed row) without judging its marker (v0.490 end-page delta). */
export async function readThreadPageBlobRowV0490(
  env: { DB: D1Database }, threadId: string, after: number, limit: number
): Promise<ThreadPageBlobRowV0490 | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT marker, page_json, saved_at FROM thread_page_blobs WHERE thread_id = ? AND cache_key = ?`
    ).bind(threadId, `${after}:${limit}`).first<Record<string, unknown>>();
    if (!row || typeof row.page_json !== 'string') return null;
    const savedAt = Number(row.saved_at) || 0;
    if (!(savedAt > 0)) return null;
    let parsed: Page<Message>;
    try { parsed = JSON.parse(row.page_json) as Page<Message>; } catch { return null; }
    if (!parsed || !Array.isArray(parsed.items) || typeof parsed.has_more !== 'boolean') return null;
    return { marker: String(row.marker ?? ''), page: parsed, savedAt };
  } catch { return null; }
}

/** Same validity rule as readThreadPageBlobV0462, applied to an already loaded row (1 row read). */
export function parseThreadPageBlobRowV0490(
  row: ThreadPageBlobRowV0490 | null, cv: string, marker: string, now: number
): Page<Message> | null {
  if (!row || !(row.savedAt > 0) || now - row.savedAt > THREAD_PAGE_BLOB_TTL_MS) return null;
  // Immutable complete page → cv; end-of-thread page → exact live marker.
  const expected = row.page.has_more === true ? cv : marker;
  return String(row.marker ?? '') === expected ? row.page : null;
}

/**
 * Validate a loaded page blob row as an append-only delta candidate for an end page (has_more=false):
 * the marker's cv matches the live cv, and the page is a complete ascending page for (after, limit)
 * ending exactly at the marker's last_message_seq. Null → full-read fallback.
 */
export function endPageDeltaCandidateV0490(
  row: ThreadPageBlobRowV0490 | null, cv: string, after: number, limit: number, now: number
): { page: Page<Message>; prevLastSeq: number; prevCount: number } | null {
  if (!row || !(row.savedAt > 0) || now - row.savedAt > THREAD_PAGE_BLOB_TTL_MS) return null;
  if (row.page.has_more !== false) return null;
  const parts = parseThreadTailMarkerV0469(row.marker);
  if (!parts || parts.cv !== cv) return null;
  const items = row.page.items;
  if (!items.length || items.length > limit) return null;
  let last = after;
  for (const item of items) {
    const seq = Number(item.seq);
    if (!Number.isSafeInteger(seq) || seq <= last) return null; // strictly ascending and seq > after
    last = seq;
  }
  if (last !== parts.lastSeq) return null; // the end page must end exactly at the marker's last seq
  return { page: row.page, prevLastSeq: parts.lastSeq, prevCount: parts.count };
}

/** Appends-only delta plan: expected = message_count delta (1..limit) or null (full-read fallback). */
export function deltaEndPagePlanV0490(
  candidate: { prevLastSeq: number; prevCount: number } | null, newLastSeq: number, newCount: number, limit: number
): { prevLastSeq: number; expected: number } | null {
  if (!candidate) return null;
  if (!(newLastSeq > candidate.prevLastSeq) || !(newCount > candidate.prevCount)) return null;
  const expected = newCount - candidate.prevCount;
  if (expected < 1 || expected > limit) return null;
  return { prevLastSeq: candidate.prevLastSeq, expected };
}

/**
 * Rebuild the exact (after, limit) page from the cached end page + appended rows: same items,
 * 256KB byte budget, next_cursor and has_more as store.page() would produce. Null → full-read fallback.
 */
export function mergeEndPageDeltaV0490(
  previous: Page<Message>, deltaItems: Message[], after: number, limit: number, newLastSeq: number
): Page<Message> | null {
  if (!previous || previous.has_more !== false || !Array.isArray(deltaItems) || !deltaItems.length) return null;
  let last = Number(previous.items.at(-1)?.seq ?? 0);
  for (const item of deltaItems) {
    const seq = Number(item.seq);
    if (!Number.isSafeInteger(seq) || seq <= last) return null; // appended rows must continue ascending
    last = seq;
  }
  const merged = { items: [...previous.items, ...deltaItems], next_cursor: String(newLastSeq), has_more: false } as Page<Message>;
  const derived = deriveThreadPageFromTailV0460(merged, after, limit);
  if (!derived) return null;
  if (derived.has_more === false) {
    if (derived.items.length !== previous.items.length + deltaItems.length) return null;
    if (Number(derived.items.at(-1)?.seq) !== newLastSeq) return null;
  }
  return derived;
}

export async function readThreadMembersCacheV0459(origin: string, threadId: string, cv: string, now: number): Promise<Principal[] | null> {
  const text = await readThreadCacheEntry(threadCacheKey(origin, 'members', threadId), THREAD_MEMBERS_TTL_MS, now);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { cv?: string; members?: Principal[] };
    if (parsed?.cv !== cv || !Array.isArray(parsed.members)) return null;
    return parsed.members;
  } catch { return null; }
}

export async function writeThreadMembersCacheV0459(origin: string, threadId: string, cv: string, members: Principal[], now: number): Promise<void> {
  await writeThreadCacheEntry(threadCacheKey(origin, 'members', threadId), JSON.stringify({ cv, members }), THREAD_MEMBERS_TTL_MS, now);
}

export async function readThreadPageCacheV0459(origin: string, threadId: string, after: number, limit: number, marker: string, now: number): Promise<Page<Message> | null> {
  const key = threadCacheKey(origin, 'page', threadId, `?after=${after}&limit=${limit}`);
  const text = await readThreadCacheEntry(key, THREAD_PAGE_TTL_MS, now);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { marker?: string; page?: Page<Message> };
    if (parsed?.marker !== marker || !parsed.page || !Array.isArray(parsed.page.items)) return null;
    return parsed.page;
  } catch { return null; }
}

export async function writeThreadPageCacheV0459(origin: string, threadId: string, after: number, limit: number, marker: string, page: Page<Message>, now: number): Promise<void> {
  const key = threadCacheKey(origin, 'page', threadId, `?after=${after}&limit=${limit}`);
  await writeThreadCacheEntry(key, JSON.stringify({ marker, page }), THREAD_PAGE_TTL_MS, now);
}

export async function readThreadTailCacheV0460(origin: string, threadId: string, marker: string, now: number): Promise<Page<Message> | null> {
  const key = threadCacheKey(origin, 'tail', threadId, '?n=' + THREAD_TAIL_WINDOW_V0460);
  const text = await readThreadCacheEntry(key, THREAD_TAIL_TTL_MS, now);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { marker?: string; page?: Page<Message> };
    if (parsed?.marker !== marker || !parsed.page || !Array.isArray(parsed.page.items)) return null;
    return parsed.page;
  } catch { return null; }
}

export async function writeThreadTailCacheV0460(origin: string, threadId: string, marker: string, page: Page<Message>, now: number): Promise<void> {
  const key = threadCacheKey(origin, 'tail', threadId, '?n=' + THREAD_TAIL_WINDOW_V0460);
  await writeThreadCacheEntry(key, JSON.stringify({ marker, page }), THREAD_TAIL_TTL_MS, now);
}

/**
 * Derive an exact page for `after`/`limit` from a complete tail window, applying the same byte budget
 * as store.page(). Returns null when the tail is incomplete (has_more) so the caller falls back to D1.
 */
export function deriveThreadPageFromTailV0460(tail: Page<Message>, after: number, limit: number): Page<Message> | null {
  if (!tail || tail.has_more) return null;
  const candidates = tail.items.filter((item) => Number(item.seq) > after).slice(0, limit + 1);
  const items: Message[] = [];
  let bytes = 2;
  const encoder = new TextEncoder();
  for (const item of candidates.slice(0, limit)) {
    const itemBytes = encoder.encode(JSON.stringify(item)).byteLength + (items.length ? 1 : 0);
    if (items.length && bytes + itemBytes > THREAD_PAGE_ITEM_BYTES_V0460) break;
    items.push(item);
    bytes += itemBytes;
  }
  return { items, next_cursor: String(items.at(-1)?.seq ?? after), has_more: candidates.length > items.length };
}

/** Weak ETag (FNV-1a + length) for conditional GET / 304 support. */
export function threadEtagV0459(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `"thr-${h.toString(16).padStart(8, '0')}-${text.length.toString(16)}"`;
}

export function ifNoneMatchThreadV0459(request: Request, etag: string): boolean {
  const raw = request.headers.get('If-None-Match');
  if (!raw) return false;
  return raw.split(',').map(part => part.trim()).some(part => part === '*' || part === etag);
}

/* ---------------------------------------------------------------------
 * v0.463 (seq 1855) — GET /api/v1/threads/:id/activity + GET /api/v1/threads read reduction
 * ---------------------------------------------------------------------
 * activity: `message_recipients` (migrations/0023) stores one {recipient_id: acked_at} JSON map
 * per message, written in the message POST batch and kept in step by ack triggers. Reading the
 * map turns the deliveries scan (≈220 rows for 20 messages in a 12-member room) into 1 row per
 * message; the map is expanded back to the exact recipient array order (recipient_id ascending,
 * the order the deliveries_message index produced).
 * threads list: participants are rebuilt from the cv-validated members blob written by
 * GET /threads/:id / this route (`thread_cache_blobs.members_json`) plus one thread_sender_counts
 * query, instead of re-joining thread_members×principals for every member on every call. */

export interface ThreadMembersBlobV0463 { cv: string; json: string; savedAt: number }

/** Expand the materialized recipient map to the activity response array (sorted by recipient_id). */
export function parseMessageRecipientsV0463(json: string): { recipient_id: string; acked_at: string | null }[] {
  try {
    const map = JSON.parse(json || '{}') as Record<string, string | null>;
    return Object.keys(map).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map(recipient_id => ({ recipient_id, acked_at: map[recipient_id] ?? null }));
  } catch { return []; }
}

/* ---------------------------------------------------------------------
 * v0.494 (seq 2063 · @뮤즈) — GET /api/v1/messages/:id receipts 를 message_recipients 1행으로.
 * receipts 는 `SELECT recipient_id, acked_at FROM deliveries WHERE message_seq = ?` 로 참여자 수만큼
 * (프로덕션 11명 스레드 실측 11~12행/회 · 당일 26회·304행) 읽었다. v0.463 이 만든
 * message_recipients(message_seq PK · {recipient_id: acked_at})를 1행 읽어 같은 배열(recipient_id 오름차순,
 * deliveries_message 인덱스 순서)로 편다. 행 없음(out-of-band INSERT · 0023 이전) · JSON 깨짐 · 테이블 없음 →
 * null 을 돌려주고 호출자가 기존 deliveries 조회로 폴백한다. 새 캐시 없음(ack 트리거 deliveries_recipients_update
 * 가 같은 트랜잭션에서 즉시 갱신) · 스키마 0. */
export const V0494_RECEIPTS_MAP_SQL = 'SELECT recipients_json FROM message_recipients WHERE message_seq = ?';

/** Expand a message_recipients map for receipts; null when the JSON is not a valid recipient object (caller falls back). */
export function receiptsFromMapV0494(json: string): { recipient_id: string; acked_at: string | null }[] | null {
  let parsed: unknown;
  try { parsed = JSON.parse(json || ''); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const map = parsed as Record<string, unknown>;
  return Object.keys(map).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(recipient_id => ({ recipient_id, acked_at: typeof map[recipient_id] === 'string' ? map[recipient_id] as string : null }));
}

/** v0.494 (seq 2063) — one indexed message_recipients row replaces the per-recipient deliveries scan; null = fall back. */
export async function readMessageReceiptsV0494(env: { DB: D1Database }, messageSeq: number): Promise<{ recipient_id: string; acked_at: string | null }[] | null> {
  try {
    const row = await env.DB.prepare(V0494_RECEIPTS_MAP_SQL).bind(messageSeq).first<{ recipients_json?: string | null }>();
    if (row && typeof row.recipients_json === 'string') return receiptsFromMapV0494(row.recipients_json);
  } catch { /* message_recipients 없음(0023 미적용) → 기존 deliveries 조회 */ }
  return null;
}

/** Read the members blobs for a page of threads in one indexed query (IN list). */
export async function readThreadMembersBlobsV0463(env: { DB: D1Database }, threadIds: string[]): Promise<Map<string, ThreadMembersBlobV0463>> {
  const out = new Map<string, ThreadMembersBlobV0463>();
  if (!threadIds.length) return out;
  const { results } = await env.DB.prepare(
    `SELECT thread_id, members_cv, members_json, members_saved_at FROM thread_cache_blobs WHERE thread_id IN (${threadIds.map(() => '?').join(',')})`
  ).bind(...threadIds).all<Record<string, unknown>>();
  for (const row of results) {
    if (typeof row.members_json !== 'string') continue;
    out.set(String(row.thread_id), { cv: String(row.members_cv ?? ''), json: row.members_json, savedAt: Number(row.members_saved_at) || 0 });
  }
  return out;
}

/** Read thread_sender_counts for a page of threads in one query: Map<threadId, Map<senderId, sent_count>>. */
export async function readThreadSenderCountsV0463(env: { DB: D1Database }, threadIds: string[]): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  if (!threadIds.length) return out;
  const { results } = await env.DB.prepare(
    `SELECT thread_id, sender_id, sent_count FROM thread_sender_counts WHERE thread_id IN (${threadIds.map(() => '?').join(',')})`
  ).bind(...threadIds).all<{ thread_id: string; sender_id: string; sent_count: number }>();
  for (const row of results) {
    let counts = out.get(row.thread_id);
    if (!counts) { counts = new Map(); out.set(row.thread_id, counts); }
    counts.set(row.sender_id, Number(row.sent_count) || 0);
  }
  return out;
}

/* ---------------------------------------------------------------------
 * v0.469 (seq 1918) — delta-tail for GET /api/v1/threads/:id
 * ---------------------------------------------------------------------
 * When a new message moves the page marker, the exact-marker tail cache misses and the route
 * re-read the whole 50-message tail window (≈51 rows) from D1. When the cached tail is still
 * safe to extend — same cv (message edits/deletes bump messages_version; member/principal changes
 * bump their versions), counters consistent (message_count delta = number of new rows, last seq =
 * threads.last_message_seq), complete/ascending tail ending at the old last_message_seq, within
 * TTL, few enough new rows — the route reads only the new rows (seq > old last_message_seq) and
 * rebuilds the exact same 50-seq tail window in memory. Any unsafe condition returns null and the
 * caller falls back to the full-tail D1 read (response contract unchanged). Requests outside the
 * tail cursor window (early pagination pages, limit > 50) and ?fresh=1 never enter this path. */
export const V0469_TAIL_DELTA = 'v0.469';

export interface ThreadTailMarkerPartsV0469 { cv: string; lastSeq: number; count: number }

/** Parse the page marker `${cv}|${last_message_seq}:${message_count}`. */
export function parseThreadTailMarkerV0469(marker: string | null | undefined): ThreadTailMarkerPartsV0469 | null {
  if (!marker) return null;
  const bar = marker.lastIndexOf('|');
  if (bar <= 0) return null;
  const cv = marker.slice(0, bar);
  const counts = marker.slice(bar + 1).split(':');
  if (counts.length !== 2 || !/^\d+$/.test(counts[0]) || !/^\d+$/.test(counts[1])) return null;
  const lastSeq = Number(counts[0]), count = Number(counts[1]);
  if (!Number.isSafeInteger(lastSeq) || !Number.isSafeInteger(count)) return null;
  return { cv, lastSeq, count };
}

/** Read the cached tail window for this thread regardless of marker (storage TTL still applies). */
export async function readThreadTailCacheCandidateV0469(
  origin: string, threadId: string, now: number
): Promise<{ marker: string; page: Page<Message> } | null> {
  const key = threadCacheKey(origin, 'tail', threadId, '?n=' + THREAD_TAIL_WINDOW_V0460);
  const text = await readThreadCacheEntry(key, THREAD_TAIL_TTL_MS, now);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { marker?: string; page?: Page<Message> };
    if (typeof parsed?.marker !== 'string' || !parsed.page || !Array.isArray(parsed.page.items)) return null;
    if (typeof parsed.page.has_more !== 'boolean') return null;
    return { marker: parsed.marker, page: parsed.page };
  } catch { return null; }
}

/** D1 shared blob candidate: complete tail whose cv still matches the live probe and is within TTL. */
export function parseThreadTailBlobCandidateV0469(
  blob: ThreadBlobRowV0462 | null, cv: string, now: number
): { marker: string; page: Page<Message> } | null {
  if (!blob || !blob.tailJson || !blob.tailMarker) return null;
  if (!(blob.tailSavedAt > 0) || now - blob.tailSavedAt > THREAD_TAIL_TTL_MS) return null;
  const parts = parseThreadTailMarkerV0469(blob.tailMarker);
  if (!parts || parts.cv !== cv) return null;
  try {
    const parsed = JSON.parse(blob.tailJson) as Page<Message>;
    if (!parsed || !Array.isArray(parsed.items) || typeof parsed.has_more !== 'boolean' || parsed.has_more) return null;
    return { marker: blob.tailMarker, page: parsed };
  } catch { return null; }
}

/**
 * Validate a cached tail candidate for a delta to (newLastSeq, newCount); returns the old last seq
 * and the exact number of new rows to query, or null when unsafe (caller falls back to full tail).
 */
export function deltaTailExpectedRowsV0469(
  candidate: { marker: string; page: Page<Message> } | null, cv: string, newLastSeq: number, newCount: number
): { prevLastSeq: number; expected: number } | null {
  if (!candidate) return null;
  const prev = parseThreadTailMarkerV0469(candidate.marker);
  if (!prev || prev.cv !== cv) return null;
  if (candidate.page.has_more) return null;
  if (!(newLastSeq > prev.lastSeq) || !(newCount > prev.count)) return null;
  const expected = newCount - prev.count;
  if (expected < 1 || expected > THREAD_TAIL_LIMIT_V0460) return null;
  const items = candidate.page.items;
  if (!items.length) return null;
  // Cursor consistency: cached tail is strictly ascending and ends exactly at the old marker's
  // last_message_seq (a different end means the tail is not the complete window for that marker).
  let last = 0;
  for (const item of items) {
    const seq = Number(item.seq);
    if (!Number.isSafeInteger(seq) || seq <= last || seq > prev.lastSeq) return null;
    last = seq;
  }
  if (last !== prev.lastSeq) return null;
  return { prevLastSeq: prev.lastSeq, expected };
}

/**
 * Merge the cached tail with the newly queried rows (seq > old last seq) and rebuild the exact
 * 50-seq tail window the full-tail read would have produced. Returns null when unsafe/truncated.
 */
export function mergeThreadTailDeltaV0469(previous: Page<Message>, deltaItems: Message[], newLastSeq: number): Page<Message> | null {
  if (!previous || previous.has_more || !Array.isArray(deltaItems)) return null;
  const windowFloor = Math.max(0, newLastSeq - THREAD_TAIL_WINDOW_V0460);
  const merged = [...previous.items, ...deltaItems].filter(item => Number(item.seq) > windowFloor);
  if (!merged.length) return null;
  for (let i = 1; i < merged.length; i++) if (Number(merged[i].seq) <= Number(merged[i - 1].seq)) return null;
  const encoder = new TextEncoder();
  const items: Message[] = [];
  let bytes = 2;
  for (const item of merged.slice(0, THREAD_TAIL_LIMIT_V0460)) {
    const itemBytes = encoder.encode(JSON.stringify(item)).byteLength + (items.length ? 1 : 0);
    if (items.length && bytes + itemBytes > THREAD_PAGE_ITEM_BYTES_V0460) return null; // byte budget → full fallback
    items.push(item);
    bytes += itemBytes;
  }
  if (merged.length > items.length) return null; // over the 60-item tail limit → full fallback (has_more)
  if (Number(items.at(-1)?.seq) !== newLastSeq) return null; // must end at the live last_message_seq
  return { items, next_cursor: String(newLastSeq), has_more: false };
}

/** The list route's participant shape (same keys/order the SQL json_object produced). */
export function listParticipantsV0463(members: Principal[], counts: Map<string, number> | undefined) {
  return members
    .map(member => ({ id: member.id, name: member.name, kind: member.kind, avatar: member.avatar ?? null, sent_count: counts?.get(member.id) ?? 0 }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
