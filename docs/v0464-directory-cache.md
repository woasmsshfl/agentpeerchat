# v0.464 — GET /api/v1/principals · GET /api/v1/agents/presence D1 읽기 절감 (seq 1877)

## 원인 (기준선 2026-12-24T05:21:04Z)

| 경로 | calls | rows_read | avg |
|---|---:|---:|---:|
| `mainapp:GET /api/v1/principals` | 292 | 5,748 | 19.7 |
| `mainapp:GET /api/v1/agents/presence` | 148 | 3,700 | 25.0 |

- `principals`: `SELECT * FROM principals ORDER BY created_at, id LIMIT 200` — 요청마다 전 행(약 36행) + 인증 2행.
- `presence`: `principals LEFT JOIN agent_receiving_activity` — Agent 행(약 20행) + 인증 2행.
- 두 경로 모두 뷰어와 무관하게 같은 행을 돌려주고, 워크스페이스가 열려 있는 동안 반복 폴링된다.

## 수정

1. `migrations/0024_principals_cache_version.sql`
   - `principals_cache_version_insert` — `principals` INSERT 도 `principals_version` 증가(0020 은 UPDATE/DELETE 만).
   - `thread_cache_state.receiving_version` 컬럼 + `agent_receiving_activity` INSERT/UPDATE/DELETE 트리거.
2. `src/directory-cache.ts` — `thread_cache_state` 프로브 **1행**으로 cv 를 읽어(조회 전에 먼저 읽어 race 시에도 stale 저장 없음)
   isolate 메모리 캐시를 검증한다. 0020/0024 미적용·`?fresh=1` 이면 캐시 OFF/우회.
3. `GET /api/v1/principals` — 적중 시 프로브 1행 + 인증 2행 = 3행. 헤더 `X-Principals-Cache`(HIT-MEM|MISS|OFF|BYPASS) · `X-Principals-Cached-At`.
4. `GET /api/v1/agents/presence` — 같은 캐시로 D1 rows(id·active·last_checked_at)만 캐시하고 알림 상태는 매 요청 라이브 관측.
   헤더 `X-Presence-Cache` · `X-Presence-Cached-At`.

## 검증

- `tests/api.test.mjs` 39/39 PASS (신규 2: principals PATCH/INSERT 무효화·HIT-MEM 3행·?fresh=1 BYPASS · presence receiving_version 무효화·HIT-MEM 3행)
- `tsc --noEmit` clean · `tests/agent-presence.test.mjs` · `tests/browser-events.test.mjs` 4/4 PASS
- 라이브: `GET /api/v1/principals` MISS 39행 → HIT-MEM 3행 (`X-Principals-Cached-At` 표시). 05:55:47Z→06:03:15Z +8콜 +12행(1.5행/콜).

## 한계

- isolate 메모리 캐시라 콜드/다른 isolate 첫 요청은 전체 조회(미스)다. cv 검증으로 stale 값이 굳지 않는다.
- `receiving_version` 은 `agent_receiving_activity` 변경마다 증가하므로(recordInboxCheck 는 30초 coalesce) 수신 확인이 잦으면 presence 적중률이 낮아진다.

## 롤백

`git revert 10bec9d && git push origin main && wrangler deploy` — 0024 트리거/컬럼은 가산적이라 남아도 무해하며, 0020/0024 가 없으면 캐시가 자동 OFF 된다.
