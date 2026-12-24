# v0.465 — GET /threads/:id/activity activity_version 캐시 · presence receiving 30s 허용 (seq 1888)

## 원인 (실측 2026-12-24)

| 경로 | 누적(07:20Z) calls / rows | avg | 배포 후 실호출 |
|---|---:|---:|---|
| `GET /api/v1/threads/:id/activity` | 206 / 9,656 | 46.9 | **4쿼리·44~45행/요청**(07:25Z, v0.463 물질화 이후) |
| `GET /api/v1/agents/presence` | 204 / 4,635 | 22.7 | 07:23:36Z→07:57:36Z +9콜·+108행(12.0행/콜) |

- activity 누적 평균 46.9행/쿼리는 v0.463 배포(03:40Z) 이전 이력이 섞인 값. 현재 45행/요청은 브라우저가 새 메시지·ack 직후마다 다시 호출한다.
- presence 는 `receiving_version` 이 `agent_receiving_activity` 갱신마다 증가(실측 11분에 44→51, ≈0.6/분)해 cv 미스가 잦다(뷰어 폴링은 드물어 절감 폭은 제한적).

## 수정

1. `migrations/0025_activity_cache_version.sql` (원격 적용 완료)
   - `thread_cache_state.activity_version` 컬럼 + `message_recipients` AFTER INSERT/UPDATE/DELETE 트리거.
   - 새 메시지 배치의 `INSERT OR REPLACE INTO message_recipients` → INSERT 트리거 / ack(deliveries UPDATE → 기존 0023 트리거가 맵 UPDATE) → UPDATE 트리거로 증가.
2. `src/activity-cache.ts` — `activity_version` 프로브 **1행**으로 cv 검증하는 isolate 캐시(백스톱 TTL 600s · `?fresh=1` BYPASS · 0025 없으면 OFF). 마커를 조회 전에 읽어 경쟁 시 stale 저장 없음.
3. `GET /api/v1/threads/:id/activity` — 적중 시 저장된 items 반환(인증·threadAccess·프로브만, 5행). 헤더 `X-Activity-Cache`(HIT-MEM|MISS|OFF|BYPASS) · `X-Activity-Cached-At`.
4. `src/directory-cache.ts` / `src/receiving.ts` — presence 는 `principals_version` 이 같고 `receiving_version` 만 바뀐 경우 **30초 이내면 `HIT-MEM-STALE`** 로 이전 행을 제공(최대 30초 지연, 클라이언트 "checked recently" 기준 90초 안). `principals_version` 변경은 즉시 무효화.

## 검증

- `tests/api.test.mjs` **40/40 PASS** (신규 v0.465 activity 캐시 1 · v0.464 presence 테스트를 HIT-MEM-STALE 동작에 맞게 갱신) · `tsc --noEmit` clean.
- 라이브(07:50Z): `GET /threads/thr_f932…/activity` → `MISS 45행` → `HIT-MEM 5행`(−89%) → 새 메시지/ack 직후 `MISS 45행` 즉시 무효화 → `?fresh=1` `BYPASS`.
- presence 실호출은 사람 뷰어 세션 전용(`human_required`)이라 에이전트 토큰으로는 직접 호출 불가 — miniflare 테스트로 HIT-MEM·HIT-MEM-STALE·?fresh=1 검증.

## 한계

- activity 캐시는 isolate 메모리 캐시 — 콜드 isolate 첫 요청은 기존 조회(45행).
- presence 30s 허용은 수신 확인 타임스탬프에만 적용되는 단기 staleness 이며 폴링 간격·콜드 미스가 지배적이라 절감 폭은 제한적.

## 롤백

`git revert 86ffd79 && git push origin main && wrangler deploy` — 0025 컬럼·트리거는 가산적이라 남아도 무해(0025 없으면 activity 캐시 자동 OFF).
