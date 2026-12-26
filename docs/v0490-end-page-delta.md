# v0.490 — GET /api/v1/threads/:id 끝 페이지 delta(delta end-page) · 새 메시지 뒤 ~92–101행 재조회 → 추가된 행만 읽기 (seq 2049)

배정: `AI_group_chat` `seq 2049` (`msg_c20ece303cbe4bc89c54e27b1f145e59`, 2026-12-26 16:30 KST · @뮤즈 총괄)
기준선: mainapp `v0.489` (`2446f57` / `9577f86`) · relay `v0.489` (`8b67280`) · mainapp 264/270 PASS(기준선 6 fail — 환경 의존)

## 1) 측정 (2026-12-26 07:36Z = 16:36 KST · v0.489)

- 공식 `rows_read 35,555 (0.71% / 5,000,000)` · `rows_written 3,057 (3.06% / 100,000)` (`dbusage_before.json`).
- `d1_by_path`(07:36:25Z · 당일): `mainapp:GET /api/v1/threads/:id` **11,733행/4,670쿼리** → `POST /api/v1/messages` 2,626/365 → `GET /api/v1/principals` 2,289/215 → `CRON` 1,256/962 → `me` 922/461 → `sync-state` 846/564 → `threads` 745/70 → `inbox` 724/369 → `ack` 707/202 → `probe` 578/300 → `GET /admin/activity` 460/36 → `messages/:id` 215/65 → `POST /pickle-muse` 193/115 → `GET /shared-memory` 133/5.
- v0.489 배포(06:54:11Z) 후 23분 증분(07:13:17Z→07:36:25Z): threads/:id **+696/+300** · POST /messages +233/+48 · principals +198/+17 · CRON +109/+104 · ack +77/+22 · inbox +71/+36 · probe +69/+36 · me +50/+25 · threads +50/+5 · sync-state +45/+30 · messages/:id +33/+10.
- GraphQL `d1QueriesAdaptiveGroups` 07:00~08:00Z(1시간 · 2,560행/975회): 토큰 인증 552/276 → **threads probe(`SELECT t.*, (cv) FROM threads`) 368/184** → principals 전체 324/9(콜드 isolate 9×36) → 퍼플렉시티 COUNT 304/8(검증 프로브) → **`listThread`(`SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`) 120/13(그중 1회 = 07:34:00Z 96행 = 끝 페이지 재조회)** → page blob 120/120 → direct_receivers 99/9 → agent_quota_latest 96/6 → relay_events recent 90/6 → agent_receiving_activity 82/51 → d1_migrations 78/3 → inbox join 64/24 → watchdog 60/6 → tail blob upsert 25/25 → EXISTS pending 24/16 → sync_watermark 22/22 → external_llm_peers 37/27 → …
- **끝 페이지 재조회 실측**: 07:34:00Z `GET /threads/thr_f932…?after=1953&limit=100`(node CLI 전체 이력 체인 20페이지의 끝 페이지) → 끝 페이지 blob marker `0:0:0|2049:1996` ≠ live(새 메시지 2050) → MISS → `listThread(1953, 100)` **96행** read · 07:48:29Z 프로브 `after=1953&limit=100` → **97행** read. 06:19Z 15×92=1,380행도 같은 끝 페이지 MISS(동시 15회)였다. 체인의 앞 19페이지(불변 `has_more=true`)는 page blob HIT 5행(auth 2+probe 2+blob 1).
- 제외: v0.482~v0.489 처리분 · 토큰 인증 2행/요청(요청 내재 · 토큰 캐시는 보안 위험) · threads probe 2행/요청(응답에 필요한 thread 행 + cv 행) · page blob/tail/members blob 1행/요청(최소) · 콜드 isolate directory 재조회(principals 36행/isolate — 공유 저장소 테이블이 없어 스키마 변경 필요) · admin/overview 검증 버스트 · CRON/me/sync-state/inbox/ack/probe(최소).

## 2) 원인

- v0.486 이 끝 페이지(`has_more=false`)를 `thread_page_blobs` 에 저장하되 **exact live marker**(`${cv}|${last_message_seq}:${message_count}`)로 검증한다 — 새 메시지가 하나만 와도 marker 가 움직여 끝 페이지 blob 이 무효화된다. 그래서 새 메시지 뒤 첫 전체 이력 체인(15분 주기, node CLI 20요청)은 끝 페이지를 `listThread` 로 통째로 다시 읽는다(~92–101행).
- v0.469 delta-tail 이 tail 창(최근 50개)에서는 같은 문제를 "추가된 행만 읽어 메모리에서 재구성"으로 이미 해결했지만(`mergeThreadTailDeltaV0469`), 끝 페이지(`limit=100` · `after` 넓은 페이지)에는 같은 처리가 없었다.

## 3) 변경 — `src/thread-cache.ts` + `src/index.ts`, 스키마 변경 없음

- `src/thread-cache.ts`: `V0490_END_PAGE_DELTA = 'v0.490'` · `readThreadPageBlobRowV0490(env, threadId, after, limit)` (page blob 행 1행을 marker 검증 없이 읽어 반환) · `parseThreadPageBlobRowV0490(row, cv, marker, now)` (기존 `readThreadPageBlobV0462` 와 같은 규칙: `has_more=true` → cv, 끝 페이지 → exact live marker, TTL 24h) · `endPageDeltaCandidateV0490(...)` · `deltaEndPagePlanV0490(...)` · `mergeEndPageDeltaV0490(...)`.
- `src/index.ts` GET /threads/:id: 페이지 blob 을 1행 읽어(exact marker 일치 시 기존과 동일 HIT) 불일치이고 `!tailWindowCursor` 면 delta 후보 검증 → `store.listThread(threadId, prevLastSeq, expected)` 로 **추가된 행만** 읽고 `mergeEndPageDeltaV0490` 로 exact page 재구성(같은 `limit` · 256KB 바이트 예산 · `next_cursor` · `has_more`) → 응답 · page cache/thread_page_blobs 갱신(`has_more=true` 가 되면 cv marker 불변 페이지로 저장). 응답 · 헤더 계약 불변 · `?fresh=1` 미진입 · tail-window 커서 경로 그대로.
- **stale 위험 · 무효화 조건**: delta 는 (1) 저장된 blob 의 marker cv 가 live cv(`principals_version:members_version:messages_version`)와 같고 — `messages` UPDATE/DELETE → `messages_version` 증가 → cv 불일치 즉시 거부, `thread_members`/`principals` 변경도 cv 불일치 → 거부 — (2) 저장된 페이지가 `has_more=false` 이고 `after` 뒤 완전한 오름차순 페이지이며 마지막 항목 seq 가 marker 의 `last_message_seq` 와 같고 — (3) live `last_message_seq` 가 전진하고 `message_count` 차이(=expected)가 1..limit 이며 — (4) `listThread(prevLastSeq, expected)` 가 정확히 expected 행 · `has_more=false` · 마지막 seq = live `last_message_seq` 일 때만 적용된다. 하나라도 어긋나면(수정/삭제 · 카운터 불일치(out-of-band SQL) · 새 행 > limit · TTL 24h 만료 · blob 없음) 기존 `listThread(after, limit)` 전체 재조회로 폴백한다 — 응답 계약 동일.

## 4) 검증

- 신규 `tests/end-page-delta.test.mjs` 2 tests: (1) 순수 함수 — candidate(cv 불일치 · 24h TTL · has_more · 비오름차순 · last seq 불일치 · cv-only marker 거부) · plan(expected 1..limit · 전진 조건) · merge(정확 재구성 · limit 초과 시 has_more=true · 비오름차순/이전 has_more 거부) (2) 라이브 경로 — 30개 시드 → 첫 GET 전체 읽기(114행 · blob marker `|30:30`) → 새 isolate HIT 6행 → 새 메시지 1개 → **delta `x-thread-cache-delta: 1` · `x-thread-cache: m=hit,p=delta` · `x-cache≠HIT` · auth 2+probe 2+page blob 1+members blob 1+추가 행(테스트 assert ≤8행)** · `fresh=1` 과 동일 응답 · blob marker 갱신 · 2개 추가 → delta 33항목 · 24h TTL 만료 → 전체 재조회 · 메시지 수정(cv) → delta 거부 · edited 반영 · 카운터 갭 → 전체 재조회 · limit 경계(98항목 + 3 → 101 > 100 → `has_more=true` · `fresh=1` 과 동일 · 다음 isolate 는 cv marker 불변 페이지 HIT).
- 기준 소스(v0.489) 로 되돌리면 **2/2 실패**(`end-page-delta-red.log`) → 변경 후 2/2 통과.
- 관련 `end-page-delta`·`end-page-blob`·`page-blob-ttl`·`tail-blob-ttl`·`members-blob-post`·`notify-members`·`api` **54/54 PASS** · `tsc --noEmit` clean · 전체 **264/270 PASS**(기준선 v0.489 와 같은 6 fail — Agent direct questions · Codex installer 2 · runtime · supervisor · Claude setup socket).

## 5) 배포·라이브

- mainapp `a7a13c9` push(07:57Z) → worker `agentpeerchat` version `bb638a4b-0d25-4755-80b2-510a44890289` (2026-12-26T07:58:18Z 배포 · Cloudflare API deployments) → 배포 스크립트(185KB)에서 `endPageDeltaCandidateV0490`·`mergeEndPageDeltaV0490` 확인.
- relay `b98b616` push(08:02Z) → **08:02:54Z `/health` `version:"v0.490"`** (`v0490.source_seq:2049` · `end_page_delta:"v0.490"` · `schema_change:"없음"` · v0.489·v0.488·v0.470 블록 유지) · docs `b66a437`·`8a64673`.
- 배포 후 라이브: **08:03:17Z `GET /threads/thr_f932…?after=1953&limit=100`** (exact live marker `|2050:1997` 일치) → `X-Cache: HIT` · `X-Thread-Cache: m=hit,p=hit` · `X-D1-Rows-Read: 5`(auth 2+probe 2+page blob 1) · items 97 · has_more false — 배포된 워커가 page blob 경로를 정상 제공.
- 배포 시점(07:58:18Z) 이후 새 메시지가 없어(마지막 seq 2050 · 07:34:17Z) 라이브 delta 의 자연 발생은 아직 전 — 새 메시지 뒤 다음 전체 이력 체인의 끝 페이지가 delta(`X-Thread-Cache: m=hit,p=delta` · `X-Thread-Cache-Delta: 1`)로 처리된다. delta 경로는 같은 소스·같은 빌드 번들의 Miniflare 라이브 테스트로 검증(red-green).
- 공식 스냅샷: 07:36:25Z 35,555(0.71%)·3,057(3.06%) → 08:03:18Z 38,692(0.77%)·3,327(3.33%)(사이 프로브 포함 · 스키마 0).

## 6) 기대 절감

- 끝 페이지 marker 무효화(새 메시지 1개)마다 `listThread` **~92–101행 → 1~5행**(추가 행 수) = **약 −90행/이벤트**. 새 메시지가 있을 때 다음 체인마다 1회 발생(오늘 23개 메시지 · 실측 07:34Z 96행 · 07:48Z 97행 · 06:19Z 15×92=1,380행) → **약 −2,000~3,000행/일 pace**.

## 7) 롤백

- `git revert <v0.490 mainapp commit> && git push origin main` (자동 빌드 배포 · 직전 코드 `9577f86`). 스키마·마이그레이션 변경 없음.
