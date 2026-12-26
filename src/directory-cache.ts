// v0.464 (seq 1877) — D1 read reduction for the two directory reads every viewer polls.
//
//   GET /api/v1/principals        → SELECT * FROM principals ORDER BY created_at, id LIMIT 200   (~20 rows)
//   GET /api/v1/agents/presence   → principals LEFT JOIN agent_receiving_activity (agents only)    (~25 rows)
//
// Both return the same rows to every viewer and are polled while a workspace is open. The rows
// are kept in isolate memory and validated by a one-row change marker from thread_cache_state:
//   principals_version (blocks on principals INSERT/UPDATE/DELETE — 0020 triggers + 0024 INSERT trigger)
//   receiving_version  (bumps on agent_receiving_activity writes — 0024 triggers)
// A warm request costs one probe row (`SELECT ... FROM thread_cache_state WHERE id = 1`) instead
// of re-reading every row. The marker is read BEFORE the rows are queried, so a concurrent change
// only causes one extra miss, never a stale entry under the newer marker. When 0020/0024 are not
// applied the probe fails and the routes use their original query. `?fresh=1` skips the cache.
//
// v0.488 (seq 2042) — directory cache TTL 10m → 24h (cv still validates every request; the TTL
// is only a storage/safety backstop, same rationale as v0.482 page blob · v0.487 tail window).
//
// v0.491 (seq 2052) — cold-isolate directory miss: the isolate cache above is validated by the live
// cv probe but lives in one isolate only, so every cold isolate re-reads the whole principals list
// (36 rows; measured after v0.488: 23 misses in 3.4h = 828 rows → ~3,900 rows/day pace). The
// principals list is stored once in the existing thread_cache_blobs table (same members_cv /
// members_json / members_saved_at columns as the thread members blob) under a reserved key that is
// not a thread id, so no schema/migration change is needed. Validity is still decided by the live
// cv probe (principals_version); the 24h TTL is only a storage backstop, exactly like the isolate
// cache. A blob hit is served with `X-Principals-Cache: HIT-BLOB`; ?fresh=1 and missing tables keep
// the original full query.

import type { Env } from './types';

export const V0464_DIRECTORY_CACHE_VERSION = 'v0.464';
// v0.488 (seq 2042) — 10m → 24h. Every lookup still compares the live cv from thread_cache_state
// (principals_version for /principals · principals_version:receiving_version for /presence with the
// v0.466 incremental path), so a principal change invalidates at once. The 10-minute backstop
// expired entries while cv was unchanged (`0:0:0`), so a /api/v1/principals poll more than 10 minutes
// after the previous one re-read all principal rows (36 rows · 39 rows_read including auth+probe)
// instead of the 3-row hit — measured 05:43:40Z HIT 3행 at age 9m34s → 05:44:30Z MISS 39행 at age 10m16s.
export const V0488_DIRECTORY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const V0464_DIRECTORY_TTL_MS = V0488_DIRECTORY_CACHE_TTL_MS; // storage/safety backstop; cv invalidates first
// v0.465 (seq 1888) — presence rows (last_checked_at) are observation data: when only
// receiving_version changed (agent inbox checks coalesced every ≥30s), a cached presence row
// up to this long is served as HIT-MEM-STALE instead of re-reading every agent row on each poll.
// principals_version changes (agent added/renamed/archived) always invalidate immediately.
// v0.466 (seq 1895) — HIT-MEM-STALE 대신 receiving_version만 바뀐 경우 agent_receiving_activity만
// 증분 조회해 이전 행의 last_checked_at만 갱신한다(HIT-MEM-INCR · 지연 없음 · 실측 ~5행 vs ~25행).
export const V0465_PRESENCE_RECEIVING_TOLERANCE_MS = 30 * 1000;
export const V0466_PRESENCE_INCREMENTAL_VERSION = 'v0.466';

function principalsVersionOf(cv: string): string {
  return String(cv).split(':')[0];
}

type DirectoryKind = 'principals' | 'presence';

interface DirectoryEntry {
  cv: string;
  at: number;
  rows: unknown;
}

const isolateCache = new Map<DirectoryKind, DirectoryEntry>();

export function clearDirectoryCacheV0464(): void {
  isolateCache.clear();
}

function isFreshDirectoryRequest(url: URL): boolean {
  const v = String(url.searchParams.get('fresh') ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

async function probeDirectoryCvV0464(env: Env, kind: DirectoryKind): Promise<string | null> {
  try {
    const sql = kind === 'presence'
      ? `SELECT principals_version || ':' || receiving_version AS cv FROM thread_cache_state WHERE id = 1`
      : `SELECT principals_version AS cv FROM thread_cache_state WHERE id = 1`;
    const row = await env.DB.prepare(sql).first<{ cv: string | number | null }>();
    if (!row || row.cv === null || row.cv === undefined) return null;
    return String(row.cv);
  } catch {
    return null; // 0020/0024 미적용 → 캐시 없이 기존 조회
  }
}

export interface DirectoryCacheLookup<T> {
  hit: boolean;
  rows?: T;
  cv: string | null;
  cachedAt: string | null;
  state: 'HIT-MEM' | 'HIT-MEM-STALE' | 'HIT-MEM-INCR' | 'MISS' | 'OFF' | 'BYPASS';
  /** v0.466 — MISS 이지만 principals_version 이 같은 이전 캐시가 있으면 증분 갱신용으로 넘긴다. */
  previous?: T;
  previousCachedAt?: string | null;
}

/** 캐시 조회(프로브 1행). 적중 시 rows/cachedAt 을, 미스 시 저장에 쓸 cv 를 돌려준다. */
export async function lookupDirectoryCacheV0464<T>(env: Env, kind: DirectoryKind, url: URL): Promise<DirectoryCacheLookup<T>> {
  if (isFreshDirectoryRequest(url)) return { hit: false, cv: null, cachedAt: null, state: 'BYPASS' };
  const cv = await probeDirectoryCvV0464(env, kind);
  if (cv === null) return { hit: false, cv: null, cachedAt: null, state: 'OFF' };
  const entry = isolateCache.get(kind);
  const age = entry ? Date.now() - entry.at : Infinity;
  if (entry && entry.cv === cv && age < V0464_DIRECTORY_TTL_MS) {
    return { hit: true, rows: entry.rows as T, cv, cachedAt: new Date(entry.at).toISOString(), state: 'HIT-MEM' };
  }
  // v0.466 — presence: principals_version 이 같고 receiving_version 만 바뀐 경우, 이전 행을 넘겨
  // activity 테이블만 증분 조회하게 한다(지연 없음 · 전체 조인 재조회 대신).
  if (entry && kind === 'presence' && age < V0464_DIRECTORY_TTL_MS && principalsVersionOf(entry.cv) === principalsVersionOf(cv)) {
    return { hit: false, cv, cachedAt: null, state: 'MISS', previous: entry.rows as T, previousCachedAt: new Date(entry.at).toISOString() };
  }
  return { hit: false, cv, cachedAt: null, state: 'MISS' };
}

/** 조회 직후(프로브 cv 와 함께) 저장. cv 가 없으면(마커 없음/fresh 요청) 저장하지 않는다. */
export function storeDirectoryCacheV0464<T>(kind: DirectoryKind, cv: string | null, rows: T, at = Date.now()): void {
  if (cv === null) return;
  isolateCache.set(kind, { cv, at, rows });
}

/* ---------------------------------------------------------------------
 * v0.491 (seq 2052) — shared principals directory blob (thread_cache_blobs, existing table)
 * ---------------------------------------------------------------------
 * The isolate cache (v0.464) is validated by the live cv probe, but a cold isolate has to re-read
 * all principal rows (36 rows on 2026-12-26). The identical list is kept in the existing
 * thread_cache_blobs table under a reserved key (`__directory__:principals` — real thread ids
 * always start with `thr_`) using the table's members_cv / members_json / members_saved_at
 * columns, the same columns the thread members blob uses. No schema or migration change.
 * Validity: the row is served only when members_cv equals the live cv returned by the same probe
 * that guards the isolate cache (principals_version — INSERT/UPDATE/DELETE triggers 0020 · 0024
 * bump it), the JSON parses to an array and the 24h TTL backstop has not expired. Any miss, cv
 * mismatch, TTL expiry, parse failure or missing table falls back to the full SELECT below
 * (response/contract unchanged). ?fresh=1 (BYPASS · cv null) never reads or writes the blob. */
export const V0491_DIRECTORY_BLOB = 'v0.491';
export const DIRECTORY_BLOB_KEY_V0491 = '__directory__:principals';
export const DIRECTORY_BLOB_MAX_CHARS_V0491 = 256 * 1024;

export interface DirectoryBlobV0491<T> { rows: T; savedAt: number }

/** Read the shared principals blob (1 indexed row) when cv matches and the 24h TTL backstop holds. */
export async function readDirectoryBlobV0491<T>(env: Env, cv: string, now: number): Promise<DirectoryBlobV0491<T> | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT members_cv, members_json, members_saved_at FROM thread_cache_blobs WHERE thread_id = ?`
    ).bind(DIRECTORY_BLOB_KEY_V0491).first<{ members_cv: string | null; members_json: string | null; members_saved_at: number | null }>();
    if (!row || typeof row.members_json !== 'string') return null;
    if (String(row.members_cv ?? '') !== cv) return null;
    const savedAt = Number(row.members_saved_at) || 0;
    if (!(savedAt > 0) || now - savedAt > V0464_DIRECTORY_TTL_MS) return null;
    const parsed = JSON.parse(row.members_json) as unknown;
    if (!Array.isArray(parsed)) return null;
    return { rows: parsed as T, savedAt };
  } catch {
    return null; // 0021 미적용 · 잘못된 JSON → 기존 전체 조회
  }
}

/** Store the shared principals blob for other isolates (upsert 1 row; failure is best-effort). */
export async function writeDirectoryBlobV0491(env: Env, cv: string, rows: unknown, now: number): Promise<boolean> {
  try {
    const text = JSON.stringify(rows);
    if (typeof text !== 'string' || text.length > DIRECTORY_BLOB_MAX_CHARS_V0491) return false;
    await env.DB.prepare(
      `INSERT INTO thread_cache_blobs (thread_id, members_cv, members_json, members_saved_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         members_cv = excluded.members_cv, members_json = excluded.members_json, members_saved_at = excluded.members_saved_at`
    ).bind(DIRECTORY_BLOB_KEY_V0491, cv, text, now).run();
    return true;
  } catch {
    return false; // 0021 미적용: isolate cache 만으로 동작
  }
}
