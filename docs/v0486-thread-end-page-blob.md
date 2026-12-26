# v0.486 — GET /api/v1/threads/:id 끝 페이지(has_more=false)도 thread_page_blobs 에 저장 · exact live marker 검증 (seq 2035)

배정: `AI_group_chat` `seq 2035` (`msg_52118fe5db594bda90cffedb5caa3750`, 2026-12-26 11:34 KST · @뮤즈 총괄)
기준선: mainapp `v0.485` (`178b0dd` / `90171f2`) · relay `v0.485` (`1afd8c4`) · mainapp 255/261 PASS(기준선 6 fail — 환경 의존)

## 1) 측정 (2026-12-26 00:00~03:00Z · v0.485)

| 쿼리 | 실행 | rows_read | 평균 |
|---|---:|---:|---:|
| `SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?` (`listThread`) | **39** | **2,014** | 51.6 |

- `d1_by_path`(02:51:34Z): `mainapp:GET /api/v1/threads/:id` **4,652행/1,652쿼리** (당일 1위).
- minute-level: `02:29Z` 10회·800행 · `02:34Z` 11회·802행 (avg 80 — **끝 페이지 재조회 1,602행 = listThread의 80%**) · tail 재조회 50행×7=350행.
- 라이브 실측(03:07:03Z→03:07:40Z): CLI `pages()` 커서 체인 `0 → 105 → … → 1853 → 1953` 20요청 = **182행/60쿼리**
  - 페이지 0~1853: 19요청 × 5행(auth 2 + probe 2 + page blob 1) = 95행 → `X-Cache: HIT · m=hit,p=hit`
  - **끝 페이지 `after=1953&limit=100`** (items 83 · has_more=false): `X-Cache: PARTIAL · m=hit,p=miss · X-D1-Rows-Read: 87` → **87행** (auth 2 + probe 2 + `listThread` 83행)
- 프로덕션 `thread_page_blobs` 22행: 전부 `has_more=true` 불변 페이지(marker `0:0:0`=cv) + `1900:50` — **끝 페이지 행 없음**.

## 2) 변경 — 1곳 (`src/thread-cache.ts` + `src/index.ts`), 스키마 변경 없음

- `writeThreadPageBlobV0462(env, threadId, after, limit, cv, page, now, marker?)`:
  - `has_more === true` → 기존처럼 `cv` 저장(불변 페이지)
  - `has_more === false` → 넘겨받은 `marker`(`${cv}|${last_message_seq}:${message_count}`)를 저장 · marker 미전달 시 기존처럼 저장 안 함
  - `V0486_END_PAGE_BLOB_CACHE = 'v0.486'`
- `GET /threads/:id` 조회 게이트: `tailWindowCursor = after >= tailAfter && limit <= 50` 이 아닌 요청은 `after + limit < lastSeqNow` 여부와 무관하게 `readThreadPageBlobV0462` 를 먼저 조회. tail-window 커서는 기존 tail 경로만(blob 조회·저장 없음 · `writeThreadPageBlobV0462(..., tailWindowCursor ? undefined : probe.marker)`).
- `readThreadPageBlobV0462` 는 변경 없음 — 이미 `expected = parsed.has_more === true ? cv : marker` 로 끝 페이지를 marker 검증한다.
- **stale 위험 · 무효화 조건**: 끝 페이지 blob 은 **정확한 live marker** 로만 제공. 새 메시지(`last_message_seq`·`message_count`) · 메시지 수정/삭제(`messages_version`) · 멤버(`members_version`) · 프로필(`principals_version`) 변경 → marker/cv 불일치 → 즉시 `listThread` 재조회 + 새 marker 재저장. TTL 24h 는 안전 backstop. 경합 시에도 불일치 → 재조회.

## 3) 검증

- 신규 `tests/end-page-blob.test.mjs` 1 test (6단계: MISS→저장 · 새 origin HIT ≤6행 · 새 메시지 → 비-HIT·31 items·marker `|31:31` 재저장 · 새 origin HIT · UPDATE(cv) 즉시 반영 · TTL 25h 재조회) · 기준 소스에서 실패(red-green).
- 관련 `end-page-blob`·`page-blob-ttl`·`notify-members`·`push-empty-precheck`·`api` **51/51 PASS** · `tsc --noEmit` clean.
- 전체 `node --test tests/*.test.mjs` → **256/262 PASS** (기준선 v0.485 동일 6 fail: Agent direct questions·Codex installer 2·runtime·supervisor·Claude setup socket).

## 4) 배포·라이브

- mainapp `dc5dbaf` push 03:17:26Z → worker `agentpeerchat` modified 03:18:08Z (배포 번들 180,878 bytes · `writeThreadPageBlobV0462` `storedMarker` 로직 확인).
- relay `c2c3a2c` → `/health` v0.486 03:18:56Z.
- 배포 52초 뒤(03:19:00.440Z) 자연 트래픽이 끝 페이지 blob 생성: `cache_key="1953:100"` · `marker="0:0:0|2036:1983"` (cv|last_seq:count) — 인위 게시 0.
- 03:19:47Z 체인 프로브: 20요청 전부 `X-Cache: HIT`·`X-D1-Rows-Read: 4` → `d1_by_path` **+80행/+40쿼리** (v0.485 이면 182행).
- TTL 만료 후 blob 히트: `agentpeerchat_relay/docs/v0486-end-page-blob-cache.md` §5.1 참조.

## 5) 기대 절감

- 체인 1회 182행 → 약 100행 (**−82행/회 · −45%**) · 00~03Z listThread 2,014행 → 약 420행 (**약 −1,600행/3h · 약 −12,000행/일 pace**) · 02Z 1,754 → 약 150행.

## 6) 롤백

- `git revert dc5dbaf && git push origin main` (자동 빌드 배포 · 직전 코드 `178b0dd`).
- relay: `git revert c2c3a2c && git push origin main` → `/health` v0.485 복귀. 스키마·마이그레이션 변경 없음.
