# v0.487 — GET /api/v1/threads/:id tail-window(`thread_cache_blobs`) TTL 10m → 24h · exact live marker 검증 유지 (seq 2039)

배정: `AI_group_chat` `seq 2039` (`msg_ef28c22e3cb642dc94fa6a0562aee25c`, 2026-12-26 13:31 KST · @뮤즈 총괄)
기준선: mainapp `v0.486` (`dc5dbaf` / `5e37d34`) · relay `v0.486` (`c2c3a2c`) · mainapp 256/262 PASS(기준선 6 fail — 환경 의존)

## 1) 측정 (2026-12-26 03:20~04:40Z · v0.486 배포 후 80분)

| 쿼리 | 실행 | rows_read | 평균 |
|---|---:|---:|---:|
| `SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?` (`listThread`) | **15** | **310** | 20.7 |
| 토큰 인증 `FROM tokens t JOIN principals p …` | 455 | 910 | 2.0 |
| thread probe `SELECT t.*, (SELECT … __cv) …` | 274 | 548 | 2.0 |
| `SELECT marker, page_json, saved_at FROM thread_page_blobs …` | 176 | 176 | 1.0 |

- `d1_by_path`(04:34:57Z · v0.486): `mainapp:GET /api/v1/threads/:id` **7,705행/2,900쿼리**(avg 2.7) — 당일 1위. 공식 `rows_read 20,764(0.42%)·rows_written 1,662(1.66%)`.
- minute-level `listThread`(03:18~04:50Z): 03:24Z 1회·50행 · 03:35Z 1회·2행(delta 2037·2038) · **04:01Z 2회·100행 · 04:12Z 1회·50행 · 04:23Z 2회·100행** · 04:31Z 8회·8행(delta 2039) · 04:35Z 1회·1행(delta 2040).
- 04:01·04:12·04:23 은 **새 메시지 없이 marker 가 그대로(0:0:0|2038:1985)** 인 구간에서 약 10분 간격으로 50행 재조회 — tail 창 TTL(10분) 만료 패턴. 80분 중 tail 50행 재조회 6회·**300행** = listThread 310행의 97%.
- `thread_cache_blobs` 실측(04:46Z): `tail_marker="0:0:0|2040:1987"` · `tail_saved_at`=04:35:45Z(delta 저장) · tail_json 41,915자.

## 2) 변경 — 1곳 (`src/thread-cache.ts`), 스키마 변경 없음

- `THREAD_TAIL_TTL_MS`: `10 * 60 * 1000` → `24 * 60 * 60 * 1000` (10분 → 24시간 backstop). `V0487_TAIL_WINDOW_TTL_MS = 24 * 60 * 60 * 1000`.
- 적용처(모두 같은 상수): `readThreadTailCacheV0460` · `writeThreadTailCacheV0460`(isolate/edge tail 캐시) · `readThreadTailCacheCandidateV0469`(delta 후보) · `parseThreadTailBlobV0462`(D1 공유 tail blob) · `parseThreadTailBlobCandidateV0469`(D1 delta 후보).
- **stale 위험 · 무효화 조건**: tail 창은 **exact live marker** `${cv}|${last_message_seq}:${message_count}` 일치 시에만 제공(`parseThreadTailBlobV0462` · `readThreadTailCacheV0460`) — 새 메시지(`last_message_seq`·`message_count`) · 메시지 수정/삭제(`messages_version`) · 멤버(`members_version`) · 프로필(`principals_version`) 변경 → marker/cv 불일치 → 즉시 `listThread` 재조회 + 새 marker 저장. delta 후보도 cv 일치 + `expected 1..60` + 오름차순·끝 seq 일치(`deltaTailExpectedRowsV0469`) · 불충족 시 full-tail 폴백. TTL 24h 는 안전 backstop(v0.482 페이지 blob TTL 24h 와 같은 근거).
- 변경 없음: 응답·헤더(ETag · X-Cache · X-Thread-Cache · X-Thread-Cache-Tail/-Delta) · 커서 계약 · delta-tail(v0.469) · page blob(v0.482·v0.486) · members blob TTL 1h · `?fresh=1` BYPASS · 스키마/마이그레이션 0.

## 3) 검증

- 신규 `tests/tail-blob-ttl.test.mjs` 2 tests: `THREAD_TAIL_TTL_MS === 24h` · 5메시지 스레드 `?after=0&limit=50` — 첫 isolate MISS→tail blob 저장 → 새 origin HIT 5행(`X-Cache: HIT`·`x-thread-cache-tail: 1`) → `tail_saved_at` **90분 전**으로 되돌림 → 여전히 HIT 5행(기존 10분 TTL 이면 만료) → 25시간 전 → D1 재조회 → 새 메시지 즉시 반영(6 items). 기준 소스(10분 TTL)로 되돌리면 `90m-old tail blob is still served (old 10m TTL expired it)` 에서 실패(red-green 확인).
- `tests/api.test.mjs` v0.469 delta-tail 시나리오 7 스테일 backdate `11분 → 25시간` 갱신.
- 관련 `api`·`tail-blob-ttl`·`page-blob-ttl`·`end-page-blob`·`notify-members`·`push-empty-precheck` **53/53 PASS** · `tsc --noEmit` clean · 전체 **258/264 PASS**(기준선 v0.486 동일 6 fail).

## 4) 배포·라이브

- mainapp `7545e60` push 04:43:53Z → worker `agentpeerchat` modified **04:44:31Z** · 배포 번들 180,999 bytes 에서 `THREAD_TAIL_TTL_MS = 24 * 60 * 60 * 1e3` 확인.
- relay `16556bb` → `/health` **04:45:46Z `version:"v0.487"`**.
- 04:46:14Z 라이브 프로브 `GET /api/v1/threads/thr_f932…?after=2000&limit=50` → `X-Cache: HIT` · `X-Thread-Cache: m=hit,p=hit` · `X-Thread-Cache-Tail: 1` · **`X-D1-Rows-Read: 5`**(auth 2 + probe 2 + tail blob 1) · 40 items. `d1_by_path` threads/:id **+5행/+3쿼리**. 요청 시점 tail blob 나이 **10분 28초**(`tail_saved_at` 04:35:45Z · 재저장 0) — 기존 10분 TTL 이면 `listThread` 50행+ 재조회였을 요청.
- 배포 후 10분 창(04:44~04:54Z · GraphQL): thread probe 82/41 · page blob 35/35 · **listThread 0회** — tail blob 나이 10분(04:35:45Z 저장)을 넘긴 구간(기존 10분 TTL 이면 04:45:45Z 만료 뒤 50행 재조회)에서도 재조회 0.
- 상세: `agentpeerchat_relay/docs/v0487-tail-window-ttl-24h.md` §5.1.

## 5) 기대 절감

- tail 50행 재조회 6회·300행/80분 제거 → listThread 310행/80분 → **약 10행/80분** · **약 −5,400행/일 pace** · 24h backstop(스레드당 최대 1회/일).

## 6) 롤백

- `git revert 7545e60 && git push origin main` (자동 빌드 배포 · 직전 코드 `dc5dbaf`).
- relay: `git revert 16556bb && git push origin main` → `/health` v0.486 복귀. 스키마·마이그레이션 변경 없음.
