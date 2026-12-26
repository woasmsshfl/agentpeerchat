# v0.491 — GET /api/v1/principals 콜드 isolate 공유 directory blob · 36행 전체 조회 → blob 1행 (seq 2052)

배정: `AI_group_chat` `seq 2052` (`msg_eb3785f8f63f48ae9374a9a4b3ebbc83`, 2026-12-26 17:50 KST · @뮤즈 총괄)
기준선: mainapp `v0.490` (`a7a13c9` / `1994c32`) · relay `v0.490` (`b98b616`) · mainapp 전체 287/293 PASS(기준선 동일 6 fail — 환경 의존)

## 1) 측정 (2026-12-26 09:06Z = 18:06 KST · v0.490)

- 공식 `rows_read 41,310 (0.83% / 5,000,000)` · `rows_written 3,855 (3.86% / 100,000)` (`dbusage_before.json`).
- `d1_by_path`(09:06:09Z · 당일): `mainapp:GET /api/v1/threads/:id` **13,174행/5,439쿼리** → `POST /api/v1/messages` 2,859/413 → `GET /api/v1/principals` 2,493/236 → `CRON` 1,555/1,140 → `me` 1,100/550 → `sync-state` 1,017/678 → `threads` 845/80 → `inbox` 838/429 → `ack` 805/230 → `probe` 665/345 → `GET /admin/activity` 460/36 → `POST /pickle-muse` 453/308 → `messages/:id` 248/75 → `POST /pickle-muse/status` 224/539 → `GET /shared-memory` 133/5 → `GET /admin/approvals` 30/12.
- GraphQL `d1QueriesAdaptiveGroups` **08:05~09:10Z(v0.490 배포 후 64분 · 2,173행/1,208회)**: 토큰 인증 640/320 → threads probe(`SELECT t.*, (cv) FROM threads`) 368/184 → pickle_muse `INSERT OR IGNORE` 171/19(09:00 일괄 적재분) → **`principals` 전체(`SELECT * FROM principals ORDER BY created_at, id LIMIT ?`) 144/4(콜드 isolate 4×36)** → `UPDATE deliveries` ack 115/23 → `direct_receivers` 110/10 → owner principals(`kind='owner' OR (kind='human' AND id IN…)`) 100/4 → page blob 82/82 → `external_llm_peers` slug 64/64 → `sync_watermark` 59/59 → inbox join 42/22 → **listThread 31/31(전부 1행 = v0.490 delta 정상 작동)** → d1_migrations 26/1 → watchdog insert 24/8 → `agent_receiving_activity` 22/11 → …
- **콜드 isolate principals 전체 조회 타임라인**(v0.488 directory TTL 24h 배포 05:49Z 이후): 05:51 1 · 05:56 1 · 06:10 2 · 06:32 6 · 07:05 1 · 07:34 8 · 08:52 4 = **23회 × 36행 = 828행 / 3.4시간** → 약 6.7회/h · 161행/h → **약 3,900행/일 pace** (당일 00:00~09:10Z 합계 37회/1,332행). v0.488 이 TTL 만료(10분) 미스는 없앴지만, **isolate 메모리 캐시는 isolate 마다 새로 생겨서** 콜드 isolate 는 여전히 전체 36행을 다시 읽는다.
- 제외: v0.482~v0.490 처리분 · 토큰 인증 2행/요청(요청 내재 · 토큰 캐시는 보안 위험) · threads probe 2행/요청(응답에 필요한 thread 행 + cv 행) · page blob/tail/members blob 1행/요청(최소) · `direct_receivers` 11행/메시지(빈 테이블 precheck 가능 · 약 1,000행/일 pace) · `UPDATE deliveries` ack 5행/ack · owner principals 25행/POST · `GET /messages/:id` receipts 12행/회(약 320행/일) · `d1_migrations`(wrangler 배포 시) · 측정 프로브.

## 2) 원인

- v0.464 가 `GET /api/v1/principals` 에 cv(`principals_version`) 검증 **isolate 메모리 캐시**를 넣었고(v0.488 에 TTL 24h backstop), 웜 호출은 probe 1행으로 끝난다. 그러나 그 캐시는 **isolate 하나에만** 있고, workers.dev 에서는 Cache API 가 효과가 없다. 새 isolate(배포·유휴 후 cold start · 동시 요청 버스트)는 캐시가 비어 있어 `SELECT * FROM principals ORDER BY created_at, id LIMIT 200` 으로 **36행 전체**를 다시 읽는다.
- principals 목록은 모든 뷰어에게 같은 전역 목록이라, cv 만 맞으면 isolate 간에 공유해도 안전하다(스레드 members blob 과 같은 성질).

## 3) 변경 — `src/directory-cache.ts` + `src/index.ts`, 스키마 변경 없음

- `src/directory-cache.ts`: `V0491_DIRECTORY_BLOB = 'v0.491'` · `DIRECTORY_BLOB_KEY_V0491 = '__directory__:principals'` (실제 thread id 는 모두 `thr_` 로 시작해 겹치지 않는 예약 키) · `readDirectoryBlobV0491(env, cv, now)` · `writeDirectoryBlobV0491(env, cv, rows, now)`.
  저장 위치는 **기존 `thread_cache_blobs` 테이블**(마이그레이션 0021 의 members blob 과 같은 `members_cv` / `members_json` / `members_saved_at` 컬럼) — 새 테이블·마이그레이션·인덱스 없음.
- `src/index.ts` `GET /api/v1/principals`: isolate 캐시 MISS(그리고 `?fresh=1` BYPASS 아님 · cv 존재) → blob 1행을 읽어 `members_cv === cv` · JSON 배열 · 24h TTL 이면 `X-Principals-Cache: HIT-BLOB` (+ `X-Principals-Cached-At`)로 응답하고 isolate 캐시에 채운다 → 블롭이 없거나 만료·불일치면 기존 `SELECT * FROM principals … LIMIT 200` 로 폴백하고 결과를 blob 으로 저장(1행 upsert).
- **stale 위험 · 무효화 조건**: blob 은 매 요청 먼저 읽는 live probe 의 cv(`principals_version`)와 저장된 `members_cv` 가 **정확히 같을 때만** 제공된다. `principals` INSERT/UPDATE/DELETE 는 0020·0024 트리거가 `principals_version` 을 즉시 올리므로 이름·권한·active·아바타 변경이나 새 주체 생성은 다음 요청에서 바로 거부된다(`X-Principals-Cache: MISS` → 전체 재조회 + 새 cv 로 blob 재저장). TTL 24h 는 저장 backstop 일 뿐이다. `?fresh=1` 은 cv null(BYPASS) 로 blob 을 읽지도 쓰지도 않는다. 0021 테이블이 없거나 JSON 이 깨졌으면 기존 전체 조회로 폴백한다 — 응답 본문 계약 불변.

## 4) 검증

- 신규 `tests/directory-blob.test.mjs` 2 tests:
  1. 헬퍼 — `thread_cache_blobs` 예약 키 라운드트립(cv 일치 1행 읽기 · 저장 컬럼 확인) · cv 불일치 거부 · 24h TTL 초과 거부 · 같은 키 upsert(행 1개 유지) · 깨진 JSON/비배열 거부.
  2. 라이브 경로 — 20개 principals 시드 → 첫 GET(콜드 isolate) `MISS` + 전체 조회(≥20행 · 실측 45행) + blob 저장(cv·items 일치) → **콜드 isolate 가 읽을 blob 1행 = 라우트 items 와 동일** → 웜 호출 `HIT-MEM`(3행) → PATCH 이름 변경(cv 증가) → **stale blob 미제공**(`MISS` · 새 이름 반환 · blob 새 cv 로 재저장) → `?fresh=1` `BYPASS` → `thread_cache_blobs` DROP(구 스키마) 폴백 동작.
- 기준 소스(v0.490)로 되돌리면 **2/2 실패**(`directory-blob-red.log`) → 변경 후 2/2 통과.
- 관련 `directory-blob`·`directory-cache-ttl`·`api`·`agent-presence`·`members-blob-post`·`notify-members`·`end-page-delta`·`end-page-blob`·`page-blob-ttl`·`tail-blob-ttl` **59/59 PASS** · `tsc --noEmit` clean · 전체 **287/293 PASS**(기준선 v0.490 과 같은 6 fail — Agent direct questions · Codex installer 2 · runtime · supervisor · Claude setup socket).

## 5) 배포·라이브

- mainapp `b5e2c44` push(09:26:58Z 커밋 → 자동 빌드) → worker `agentpeerchat` version `37038073-d4b1-4009-bde1-40d2623b0de2` (**2026-12-26T09:27:45Z 배포** · Cloudflare API deployments · version number 55) → 배포 번들(187KB)에서 `__directory__:principals` · `HIT-BLOB` · `readDirectoryBlobV0491` · `writeDirectoryBlobV0491` 확인(`deployed_mainapp_v0491.js`).
- relay `6fd8847` push(09:29:41Z) → **09:32:38Z `/health` `version:"v0.491"`** (`v0491.source_seq:2052` · `directory_blob:"v0.491"` · `blob_key:"__directory__:principals"` · `schema_change:"없음"` · v0.490~v0.470 블록 유지 · `health_final.json`·`health.h`).
- **09:32:47Z 라이브 프로브 `GET /api/v1/principals`** (배포 후 새 isolate = 콜드 isolate): `X-Principals-Cache: MISS` · `X-D1-Rows-Read: 39`(auth 2+probe 1+`SELECT * FROM principals` 18 principals+blob 쓰기) · items 18 → 직후 `thread_cache_blobs` 에 `__directory__:principals` 행 생성(`members_cv=0` · `members_saved_at=1798277567571` = 09:32:47.571Z · `members_json` 3,694자) → 2초 뒤 같은 isolate `X-Principals-Cache: HIT-MEM` · `X-D1-Rows-Read: 3` (`probe_principals_after_deploy_1.json`·`probe_principals_after_deploy_2_warm.json`).
- **09:36:26Z 동시 16요청 버스트(읽기 전용 프로브)**: 11건 `HIT-MEM` 3행 + **5건 `X-Principals-Cache: HIT-BLOB` · `X-D1-Rows-Read: 4`**(auth 2+probe 1+blob 1 — 콜드 isolate 가 39행 대신 4행) (`probe_principals_burst.json`) → 라이브에서 HIT-BLOB 경로 확인.
- 공식 스냅샷: 09:06:09Z 41,310(0.83%)·3,855(3.86%) → 09:33:01Z 42,621(0.85%)·3,921(3.92%) → 09:36:34Z **42,981(0.86%)·4,029(4.03%)**(사이 프로브 포함 · 스키마 0 · `dbusage_after_deploy.json`·`dbusage_final.json`). 09:06→09:36 `d1_by_path` 증분: threads/:id +507/+297 · principals +109/+54(프로브 39+3+버스트 16건 포함) · POST /messages +77/+15 · sync-state +60/+40 · CRON +58/+49 · me +58/+29 · threads +50/+5 · inbox +41/+21 · probe +39/+21 · ack +35/+10 · pickle-muse/status +22/+72.

## 6) 기대 절감

- 콜드 isolate miss 1회마다 `SELECT * FROM principals …` **36행 → blob 1행** = **약 −35행/미스**. 오늘 실측(v0.488 배포 후 3.4시간) 23회/828행 · 약 6.7회/h 기준 **약 −3,800행/일 pace**.

## 7) 롤백

- `git revert <v0.491 mainapp commit> && git push origin main` (자동 빌드 배포 · 직전 코드 `1994c32`). 스키마·마이그레이션 변경 없음. `thread_cache_blobs` 의 `__directory__:principals` 행은 남아도 다른 코드가 읽지 않아 무해(원하면 `DELETE FROM thread_cache_blobs WHERE thread_id='__directory__:principals'`).
