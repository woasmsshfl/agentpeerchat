// v0.459 — GET /api/v1/threads/:id D1 read reduction (seq 1792 / 1799).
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

import type { Message, Page, Principal } from './types';

export const V0459_THREAD_CACHE = 'v0459';
export const THREAD_MEMBERS_TTL_MS = 60 * 60 * 1000; // 1h storage/safety backstop
export const THREAD_PAGE_TTL_MS = 10 * 60 * 1000; // 10m storage/safety backstop
// v0.459b (seq 1805) — after-cursor churn fix: pollers call ?after=last_message_seq-40/-30/-15 and
// every new message changes `after`, so an exact (after,limit) page key misses on every message and on
// every distinct cursor variant. One cached "tail window" (last 50 seq numbers) serves every tail cursor
// request for the same marker by filtering/slicing the cached messages in memory (no extra D1 read).
export const THREAD_TAIL_WINDOW_V0460 = 50;
export const THREAD_TAIL_LIMIT_V0460 = 60;
export const THREAD_TAIL_TTL_MS = 10 * 60 * 1000;
const THREAD_PAGE_ITEM_BYTES_V0460 = 256 * 1024;
const MEM_MAX_ENTRIES = 128;
const MEM_MAX_VALUE_CHARS = 96 * 1024;

export interface ThreadProbe { row: Record<string, unknown>; cv: string; marker: string }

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

export function threadCacheKey(origin: string, kind: 'members' | 'page', threadId: string, suffix = ''): string {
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
