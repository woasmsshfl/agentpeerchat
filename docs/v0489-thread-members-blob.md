# v0.489 — POST /api/v1/messages thread members blob · TTL 1h → 24h · cv 검증 유지 (seq 2046)

배정: `AI_group_chat` `seq 2046` (`msg_2946e703ba864530a36b86759465b166`, 2026-12-26 15:31 KST · @뮤즈 총괄)
기준선: mainapp `v0.488` (`b256dec` / `474ed44`) · relay `v0.488` (`49e956f`) · mainapp 260/266 PASS(기준선 6 fail — 환경 의존)

## 1) 측정 (2026-12-26 06:35:04Z = 15:35 KST · v0.488)

- 공식 `rows_read 29,718 (0.59% / 5,000,000)` · `rows_written 2,582 (2.58% / 100,000)`.
- `d1_by_path`(06:35:03Z · 당일): `mainapp:GET /api/v1/threads/:id` 10,353행/4,042쿼리 → `POST /api/v1/messages` 2,387/311 → `mainapp:GET /api/v1/principals` 1,968/185 → `CRON` 1,047/794 → `me` 798/399 → `sync-state` 732/488 → `threads` 695/65 → `inbox` 625/318 → `ack` 609/174 → `probe` 491/255 → `GET /admin/activity` 217/18 → `POST /pickle-muse` 193/115 → `messages/:id` 165/50 → `GET /shared-memory` 133/5.
- v0.488 배포(05:49:54Z) 후 28분 증분(06:07:21Z→06:35:03Z): threads/:id +752/+315 · **POST /messages +335/+44** · principals +162/+16 · CRON +96/+81 · threads +89/+8 · ack +70/+20 · inbox +65/+33 · probe +63/+33 · me +52/+26 · sync-state +42/+28 · messages/:id +33/+10.
- GraphQL `d1QueriesAdaptiveGroups` 05:56~06:36Z(40분 · 3,066행/638회): listThread 1,400/35(06:19Z 15×92=1,380 · 노드 UA 전체 이력 20페이지 체인 1회) → 토큰 인증 432/216 → principals 전체 324/9 → **threadMembers 288/8(06:10Z 6×36 · 06:11Z 2×36)** → threads list cv 174/87 → page blob 94/94 → relay_events INSERT 80/20 → ack UPDATE 50/10 → threads page 40/2 → d1_migrations 26/1 → agent_quota_latest 21/21 → deliveries pending 20/10 → agent_receiving_activity 16/8 → sync_watermark 16/16 → external_llm_peers slug 15/15 → watchdog 12/4 → threads message_count UPDATE 12/6 → tail blob INSERT 9/9.
- 당일 00:00~06:40Z GraphQL 26,654행(수동 프로브 6,480행 제외): 토큰 인증 4,926/2,463 → listThread 3,952/131 → thread probe 3,036/1,518 → principals 전체 864/24 → page blob 842/842 → deliveries INSERT 770/35 → **threadMembers 648/18** → ack UPDATE 420/84 → inbox join 406/146 → agent_receiving_activity 327/208 → d1_migrations 286/11 → relay_events INSERT 256/64 → …
- **threadMembers 648행/18회 = 04:09Z 1×36 · 05:09Z 1×36(정확히 1h 간격 = 1h TTL 만료) + 06:10Z 6×36 · 06:11Z 2×36(POST /messages) + 00:00/00:22/02:34/04:31 각 2×36(게시)** · `thread_members` 12명(thr_f932…)=JOIN 36행 · members blob saved_at 06:11:17.760Z.
- 라이브 체인 06:56Z: 20페이지 = 19 HIT 5행(auth 2+probe 2+members blob 1) + 끝 페이지 MISS 100행 = 195행/20요청.

## 2) 원인

- `src/thread-cache.ts` `THREAD_MEMBERS_TTL_MS = 60 * 60 * 1000`(v0.462) — members blob(`thread_cache_blobs.members_json`)·isolate/edge members 캐시의 저장/안전 backstop. cv(`principals_version:members_version:messages_version`) 검증은 매 요청 그대로인데 1시간마다 blob 이 만료돼 36행 JOIN 재조회(04:09Z·05:09Z).
- `POST /messages` 는 매 글마다 `threadMembers(env, threadId)` 라이브 JOIN(36행) — 수신자·알림 대상 계산. 06:10Z 6×36 = 216행.
- v0.482 페이지 blob(1h→24h) · v0.487 tail(10m→24h) · v0.488 directory(10m→24h) 와 같은 구조 — members 만 1h 로 남아 있었다.

## 3) 변경 — `src/thread-cache.ts` 상수 + `src/index.ts` POST /messages, 스키마 변경 없음

- `V0489_THREAD_MEMBERS_TTL_MS = 24 * 60 * 60 * 1000` · `THREAD_MEMBERS_TTL_MS = V0489_THREAD_MEMBERS_TTL_MS` (1h → 24h backstop · `parseThreadMembersBlobV0462` · members isolate/edge 캐시 · `GET /threads` 리스트 판정에 같은 상수).
- `readThreadMembersCachedV0489(env, threadId)` 신규 — cv probe(`thread_cache_state` 1행) + `readThreadBlobsV0462`/`parseThreadMembersBlobV0462`(members blob 1행 · cv 일치 + age < 24h) → 히트면 반환 · 미스면 `threadMembers()` 라이브 JOIN + `writeThreadMembersBlobV0462` 저장 · cv probe/blob 조회 실패(0020/0021 미적용) 시 라이브 JOIN. `POST /messages` 의 `threadMembers()` 1곳만 교체.
- **stale 위험 · 무효화 조건**(변경 없음): 매 요청 라이브 cv probe(`principals_version:members_version:messages_version`) 일치 시에만 blob 사용 — `thread_members` INSERT/DELETE → `members_version` · `principals` INSERT/UPDATE/DELETE → `principals_version` · `messages` UPDATE/DELETE → `messages_version` 증가 → 즉시 미스 → 라이브 JOIN + blob 재저장 · TTL 24h 는 저장/안전 backstop · 0020/0021 미적용 시 기존 라이브 JOIN 그대로.
- 변경 없음: 응답·헤더(ETag · X-Cache · X-Thread-Cache · X-D1-Rows-Read) · GET /threads/:id 캐시 경로 · v0.482/486/487/488 처리분 · POST /messages 쓰기 경로(deliveries·messages INSERT · notifyBrowsers v0.480 · notifyPush v0.485) · 스키마/마이그레이션 0.

## 4) 검증

- 신규 `tests/members-blob-post.test.mjs` 2 tests: 상수 24h · 첫 글 라이브 JOIN 폴백+blob 저장(31행/17쿼리) → 다른 origin 다음 글 blob 히트(24행/15쿼리) → 90분 경과 blob 히트(saved_at 그대로 · GET m=hit) → 25h 경과 미스 재조회+재저장 → 멤버 추가(cv 상승) 즉시 새 멤버 deliveries 도달·새 cv 로 재저장. 기준 소스(1h TTL + 라이브 JOIN)로 되돌리면 2/2 실패(red-green).
- 관련 `api`·`notify-members`·`members-blob-post`·`tail-blob-ttl`·`page-blob-ttl`·`end-page-blob`·`directory-cache-ttl`·`push-empty-precheck`·`agent-presence` **58/58 PASS** · `tsc --noEmit` clean · 전체 **262/268 PASS**(기준선 v0.488 동일 6 fail).
- 갱신 테스트: notify-members v0.480 18쿼리/38행 · 재전송 30행 · api/end-page-blob/page-blob-ttl 첫 GET `PARTIAL`(POST /messages 가 members blob 선저장 → m=hit · p=miss).

## 5) 배포·라이브

- mainapp `2446f57` push 06:54Z → worker `agentpeerchat` version 50 `a3ef387a-3a64-4110-b495-57e1f3c9cc7c` (06:54:11Z 배포).
- relay `8b67280` push 06:58Z → 06:59:24Z `/health` version `"v0.489"` (`v0489.source_seq:2046` · `members_ttl_ms:86400000` · `schema_change:"없음"`).
- 라이브: 07:11:50Z members blob(saved_at 06:11:17.760Z · age 60분 32.5초) `GET /threads/:id?...after=0&limit=1` → `X-Cache: HIT` · `X-Thread-Cache: m=hit,p=hit` · `X-D1-Rows-Read: 5` · `d1_by_path` +5행/+3쿼리 · saved_at 그대로(기존 1h TTL 이면 36행 JOIN 미스) · 07:12:57Z `POST /messages` 프로브(400 invalid_mentions · 메시지 0행) `d1_by_path` **+6행/+6쿼리**(cv probe 1 + members blob 1 · v0.488 이면 +36행 JOIN) · worker version 50 `a3ef387a`(06:54:11Z) → docs 재빌드 version 51 `47cba3cf`(07:05:35Z). 상세: `agentpeerchat_relay/docs/v0489-thread-members-blob.md` §5.1.

## 6) 기대 절감

- POST /messages threadMembers JOIN 36행/회 → cv probe 1 + members blob 1 = **36→2행(−34행/회)** · 정각 1h TTL 만료 재조회 제거 → **약 −2,000~2,500행/일 pace**.

## 7) 롤백

- `git revert 2446f57 && git push origin main` (자동 빌드 배포 · 직전 코드 `474ed44`).
- relay: `git revert 8b67280 && git push origin main` → `/health` v0.488 복귀. 스키마·마이그레이션 변경 없음.
