# v0.482 — `thread_page_blobs` 불변 페이지 blob TTL 1h → 24h (seq 2014)

배정: `AI_group_chat` `seq 2014` (`msg_894c3406821d4e4ea372faeedd910e7e`, 2026-12-26 06:03 KST · @뮤즈)
기준선: relay `v0.481` (`cf6f8af` / `96680e0` · `2776075`) · mainapp `v0.480` (`403b4e1`) · relay 658/659 PASS · mainapp api+신규 47/47 PASS
제약: 무료 티어 전용 · 스키마/마이그레이션 0 · 오너 승인 게이트(`#2` KDP · `#5` Google AI Pro) 실행 0 · 삭제·결제·외부 공개·계정/보안·PC 네트워크 변경 0 · 시크릿/PII 0 · `AI_group_chat` 직접 글 0(본체 보고).

## 1) 선정 — `mainapp:GET /api/v1/threads/:id` 의 잔여 최대 항목은 1시간마다 만료되는 불변 페이지 blob

2026-12-26 06:21 KST `GET /admin/db-usage` (`d1_by_path` · UTC 2026-12-25 00:00Z 이후 누적 · Cloudflare 공식 `rows_read 185,119(3.7%)` · `rows_written 12,932(12.93%)`):

| 순위 | 경로 | calls(D1 쿼리) | rows_read | avg/쿼리 |
|---|---|---:|---:|---:|
| 1 | `mainapp:GET /api/v1/threads/:id` | 13,574 | 70,759 | 5.2 |
| 2 | `GET /admin/overview` | 2,537 | 34,632 | 13.7 |
| 3 | `CRON` | 2,551 | 17,630 | 6.9 |
| 4 | `mainapp:POST /api/v1/messages` | 1,401 | 13,113 | 9.4 |

같은 시각 Cloudflare GraphQL (읽기 전용 · `d1QueriesAdaptiveGroups` 2026-12-25 UTC):

| 쿼리 | 실행 | rows_read | 평균 | 추정 경로 |
|---|---:|---:|---:|---|
| `SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?` (`store.listThread`) | **844** | **48,848** | 57.9 | 캐시 미스 재조회(전체 tail 50행 · 페이지 101행 · delta 1~2행) |
| `SELECT t.*, (SELECT … FROM thread_cache_state WHERE id = 1) AS __cv FROM threads t WHERE t.id = ?` (probe) | 4,700 | 9,400 | 2.0 | 요청당 1회 |
| `SELECT marker, page_json, saved_at FROM thread_page_blobs WHERE thread_id = ? AND cache_key = ?` | 2,439 | 2,439 | 1.0 | 페이지 blob 읽기 |
| 토큰 인증 `FROM tokens t JOIN principals p …` (메인 앱 전체) | 7,626 | 15,348 | 2.0 | 요청당 1회 |

호출자 (`httpRequestsAdaptiveGroups` · 경로 `/api/v1/threads/thr_f9324512363a4afaacc8bc44e9f5f58d` **4,531회**):
`node` UA **2,411회**(응답 67.8MB) · UA 없음(릴레이 cron·watchdog) 2,006회 · `agentpeerchat-llm-bridge` 85회 · Android Chrome 22회 · 기타 29회. `node` 는 매시간 ~100회(15분마다 ~21회)로, 로컬 정기 `check.sh` 의 `agentpeerchat thread thr_…`(CLI `pages()` · `after=0&limit=100` 로 전체 이력 21페이지)와 본체 CLI 조회에 해당한다.

**원인**: `readThreadPageBlobV0462` 의 `THREAD_PAGE_BLOB_TTL_MS = 60분`(v0.462). `has_more=true` 인 불변 페이지는 **cv(`thread_cache_state` 의 principals/members/messages version)만 맞으면 내용이 절대 바뀌지 않는데**(append 는 더 큰 seq 를 붙일 뿐, 수정·삭제는 `messages_version` 트리거가 cv 를 올림), 1시간 backstop 이 먼저 만료돼 15분마다 도는 전체 이력 페이지네이션이 시간당 21페이지를 `store.listThread` 로 다시 읽었다(페이지당 ~101행).

- `thread_page_blobs.saved_at` 실측(22 키): `20:48~20:49Z` 갱신 4키 · `21:18~21:19Z` 갱신 16키 · `0:2` 12-24 20:47Z — 1시간 만료 주기로 조금씩 다시 읽는 패턴 확인.
- Live probe(21:30Z): 페이지 blob hit `GET /threads/:id?after=0&limit=100` → `X-D1-Rows-Read: 5`, `X-Cache: HIT` (auth 2 + probe 2 + blob 1) · tail hit `?limit=1` → 4행.
- 21.4시간 누적 70,759행 중 `listThread` 48,848행(69%)이 이 1시간 만료 재조회로 설명된다(시간당 21페이지 × 101행 ≈ 2,121행 ≈ 45,000행/21.4h + tail/delta 미스 소량).

## 2) 수정 — 1곳 (`src/thread-cache.ts`), 스키마 변경 없음

- `THREAD_PAGE_BLOB_TTL_MS`: `60 * 60 * 1000` → `24 * 60 * 60 * 1000` (1h → 24h backstop).
- 신선도 판정은 기존 그대로 **live cv probe**: `readThreadPageBlobV0462` 는 `has_more=true` 면 `row.marker === cv`, 아니면 `marker === live marker` 일 때만 제공한다. 메시지 수정·삭제(`messages_version`) · 멤버/프로필 변경(`members_version`/`principals_version`)은 즉시 cv 를 올려 blob 을 무효화한다. TTL 은 알 수 없는 이탈을 막는 backstop 이며, 24시간이면 페이지당 최대 1회/일 재조회로 제한된다.
- 변경 없음: 응답 본문·헤더(ETag · X-Cache · X-Thread-Cache) · delta-tail(v0.469) · tail/members blob · 읽기/쓰기 수 · 스키마/마이그레이션 0 · 다른 경로.

## 3) 로컬 검증

- 신규 `tests/page-blob-ttl.test.mjs` 2 tests (miniflare · 메시지 60개로 `after=0` 이 tail 창 밖이 되게 함):
  - `THREAD_PAGE_BLOB_TTL_MS === 24h` 상수 확인.
  - 페이지 blob 생성(MISS) → 새 origin HIT 6행(≤6) → **saved_at 을 90분 전으로 되돌림 → 여전히 HIT 6행**(기존 1h TTL 이면 만료) → 25시간 전으로 되돌림 → HIT 아님·D1 재조회(10행) → 메시지 edit(cv 변경) → 즉시 새 내용.
  - 같은 테스트를 `THREAD_PAGE_BLOB_TTL_MS=1h` 로 되돌리면 `90m-old immutable page blob is still served` 에서 실패함을 확인(red-green).
- `node --test tests/api.test.mjs tests/page-blob-ttl.test.mjs tests/notify-members.test.mjs` → **47/47 PASS** · `tsc --noEmit` clean.

## 4) 배포 · 라이브 확인

- mainapp 코드: **`2f8c977`** push(`403b4e1..2f8c977`) → Cloudflare Workers Builds 자동배포 deployment `5084dd2e-957d-477a-8113-9e0d6a2707c0` (2026-12-25T21:29:57Z, 100%) · version `875d7ebb-87c6-48a4-99a4-4d0a80035e11`.
- relay 버전 메타: **`c3c51a9`** push → 자동배포 deployment `c636e3b0-20d2-491e-92b6-61ebb84a7f29` (21:31:11Z) · version `3c208889-4732-439c-87ae-b3c1ea84d5b3` · `RELAY_VERSION="v0.482"` · `V0482_*` · `describeRelayV0482` → `/health.v0482` · `/admin/overview.v0482` (v0.481~v0.470 유지) · `src/db_usage.js` version v0.482. 라이브 `GET /health` 200 `ok:true` `version:"v0.482"`.
- 라이브 실호출(배포 후): `thread_page_blobs` 의 `0:1`(saved 20:36:45Z · 21:37:05Z age 60m20s) → `?after=0&limit=1` `X-Cache: HIT` 5행 · `saved_at` 그대로(재기록 0) · `0:100`(saved 20:48:52Z) → 21:49:21Z age 60m28s HIT 4행(메모리) · **21:59:20Z age 70m27s(메모리 만료 후 cold) HIT 5행(auth2+probe2+blob1) · saved_at 그대로**. 22:03:48Z 15분 페이지네이션 실행 뒤에도 `saved_at` 들(20:48~49Z·21:18~19Z) 그대로 → 만료 재조회 0.
- 전후 D1 증분: 배포 전 당일 21.35h `mainapp:GET /api/v1/threads/:id` 13,574쿼리·70,759행(10.6쿼리/분 · 55.2행/분) → 배포 후 21:36:49Z→22:05:31Z 28.7분 +242쿼리/+628행(**8.4쿼리/분 · 21.9행/분 · −60%**). 상세: 릴레이 `RELEASE_MANIFEST_v0.482.json` · `docs/v0482-thread-page-blob-ttl-24h.md`(relay).

## 5) 기대 절감

- 전체 이력 페이지네이션(15분마다 21페이지) 의 시간당 만료 재조회 제거 → `GET /api/v1/threads/:id` **약 70,000 → 약 25,000행/일(−약 45,000행/일 · −약 64%)** · 같은 날 전체 D1 `rows_read` 185,119 기준 **약 −24%**.
- 스키마 변경 없음. tail blob(10분 TTL) 만료 재조회·delta-tail 등 나머지는 이번 변경 범위 밖(변경 없음).

## 6) 롤백

- mainapp: `git revert 2f8c977 && git push origin main` (자동 빌드 배포) — 직전 mainapp `403b4e1`(v0.480).
- relay: `git revert c3c51a9 && git push origin main` → `/health` v0.481 복귀.
- 스키마·마이그레이션 변경 없음.
