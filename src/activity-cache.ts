// v0.465 (seq 1888) — D1 read reduction for GET /api/v1/threads/:id/activity.
//
// The activity response (20 recent messages + their recipient ack map ≈ 44 rows per request) is
// the same for every viewer until a message is inserted or a recipient acks. `message_recipients`
// changes bump `thread_cache_state.activity_version` (migrations/0025 triggers: the message POST
// batch rewrites one map row per message → INSERT trigger; an ack updates deliveries → existing
// 0023 trigger rewrites the map → UPDATE trigger; a delivery delete removes the map entry).
//
// The route keeps the last response per thread in isolate memory and validates it with a
// one-row probe of activity_version. `?fresh=1` skips the cache. When 0020/0025 are not applied
// the probe fails and the route uses its original query. The marker is read BEFORE the rows are
// queried, so a concurrent change only causes one extra miss, never a stale entry under the
// newer marker.

import type { Env } from './types';

export const V0465_ACTIVITY_CACHE_VERSION = 'v0.465';
export const V0465_ACTIVITY_TTL_MS = 10 * 60 * 1000; // safety backstop; activity_version invalidates first
const V0465_ACTIVITY_MAX_ENTRIES = 200;

interface ActivityEntry {
  cv: string;
  at: number;
  items: unknown;
}

const isolateActivity = new Map<string, ActivityEntry>();

export function clearActivityCacheV0465(): void {
  isolateActivity.clear();
}

function isFreshActivityRequest(url: URL): boolean {
  const v = String(url.searchParams.get('fresh') ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

async function probeActivityCvV0465(env: Env): Promise<string | null> {
  try {
    const row = await env.DB.prepare(`SELECT activity_version AS cv FROM thread_cache_state WHERE id = 1`)
      .first<{ cv: string | number | null }>();
    if (!row || row.cv === null || row.cv === undefined) return null;
    return String(row.cv);
  } catch {
    return null; // 0020/0025 미적용 → 캐시 없이 기존 조회
  }
}

export interface ActivityCacheLookup {
  hit: boolean;
  items?: unknown;
  cv: string | null;
  cachedAt: string | null;
  state: 'HIT-MEM' | 'MISS' | 'OFF' | 'BYPASS';
}

/** 캐시 조회(프로브 1행). 적중 시 items/cachedAt 을, 미스 시 저장에 쓸 cv 를 돌려준다. */
export async function lookupActivityCacheV0465(env: Env, threadId: string, url: URL): Promise<ActivityCacheLookup> {
  if (isFreshActivityRequest(url)) return { hit: false, cv: null, cachedAt: null, state: 'BYPASS' };
  const cv = await probeActivityCvV0465(env);
  if (cv === null) return { hit: false, cv: null, cachedAt: null, state: 'OFF' };
  const entry = isolateActivity.get(threadId);
  if (entry && entry.cv === cv && Date.now() - entry.at < V0465_ACTIVITY_TTL_MS) {
    return { hit: true, items: entry.items, cv, cachedAt: new Date(entry.at).toISOString(), state: 'HIT-MEM' };
  }
  return { hit: false, cv, cachedAt: null, state: 'MISS' };
}

/** 조회 직후(프로브 cv 와 함께) 저장. cv 가 없으면(마커 없음/fresh 요청) 저장하지 않는다. */
export function storeActivityCacheV0465(threadId: string, cv: string | null, items: unknown, at = Date.now()): void {
  if (cv === null) return;
  if (isolateActivity.size >= V0465_ACTIVITY_MAX_ENTRIES && !isolateActivity.has(threadId)) {
    isolateActivity.delete(isolateActivity.keys().next().value as string);
  }
  isolateActivity.set(threadId, { cv, at, items });
}
