# v0.462 — `GET /api/v1/threads/:id` D1 공유 캐시 blob (`thread_cache_blobs`, seq 1823)

## 1) 문제 — v0.459b 이후에도 라이브 평균이 21.8행/쿼리로 남은 이유

- v0.459/v0.459b는 멤버 목록과 최근 50 seq tail 창을 **isolate 메모리(`Map`) + Cache API(`caches.default`)** 에 캐시했다.
- 이 Worker는 `agentpeerchat.woasmsshfl.workers.dev` 로 서비스된다. Cloudflare 문서대로 **`*.workers.dev` 배포에서는 Cache API 가 동작하지 않는다**(zone 캐시가 없음). 따라서 실제 캐시는 isolate 메모리뿐이다.
- 새 메시지가 들어올 때마다 `threads.last_message_seq/message_count` 기반 마커가 바뀌어 **모든 isolate** 의 members/tail 캐시가 한꺼번에 무효화된다. 메시지 버스트 동안 Cloudflare가 새 isolate를 띄우고, 각 isolate가 다시 멤버 JOIN(≈36행) + tail 50행을 D1에서 읽는다.
- 실측: 새 메시지 1건당 약 1,400행(요청 약 26회×54행)이 D1에서 읽혔다 → 2시간 평균 21.8행/쿼리.

## 2) 수정 — D1 공유 blob 1행 (`thread_cache_blobs`)

- `migrations/0021_thread_state_blobs.sql`: `thread_cache_blobs(thread_id PK, members_cv, members_json, members_saved_at, tail_marker, tail_json, tail_saved_at)`.
- `src/thread-cache.ts`
  - `readThreadBlobsV0462(env, threadId)` — thread_id PK 조회 **1행**. isolate 메모리 캐시가 미스일 때만 호출(메모리 히트는 추가 쿼리 0).
  - `parseThreadMembersBlobV0462(blob, cv, now)` — `members_cv === probe.cv` + `members_saved_at` TTL(1시간) 검증.
  - `parseThreadTailBlobV0462(blob, marker, now)` — `tail_marker === probe.marker` + TTL(10분) 검증, `has_more` 면 미사용.
  - `writeThreadMembersBlobV0462` / `writeThreadTailBlobV0462` — D1 미스 후 1행 upsert(`ON CONFLICT(thread_id) DO UPDATE`). 256KB 초과 시 skip.
  - 마이그레이션 0021 미적용 DB: 조회/쓰기 모두 try/catch 로 무시 → v0.459 동작 그대로(격리 캐시만).
- `src/index.ts` `GET /threads/:id`
  - 멤버: isolate 캐시 → D1 blob(cv 일치 시 hit) → D1 JOIN 후 양쪽 저장.
  - tail: isolate page 캐시 → isolate tail 캐시 → D1 blob(marker 일치 시 hit, isolate에도 기록) → D1 tail 1회 읽고 양쪽 저장.
  - 응답·헤더(`X-Cache`, `X-Thread-Cache`, `X-Thread-Cache-Tail`, `ETag`)·권한 검사·`?fresh=1` 우회·ETag 304 의미는 그대로.
  - 정합성: cv(멤버·프로필·메시지 수정 트리거)와 마커(`last_message_seq:message_count`, 메시지 insert 와 같은 배치)로 즉시 무효화. `members_saved_at`/`tail_saved_at` 은 API 밖 직접 INSERT 를 위한 TTL 백스톱.

## 3) 비용

| 경로 | D1 rows_read |
|---|---:|
| isolate 메모리 히트 | 4 (auth 2 + probe 2) |
| **다른 isolate, blob 히트** (v0.462) | **5** (auth 2 + probe 2 + blob 1) |
| 새 메시지 직후 첫 요청 (blob 재적재) | 5 + tail ≤50 → 이후 모든 isolate 5 |
| v0.459b 다른 isolate (blob 없음) | 4 + 멤버 ≈36 + tail 50 (isolate마다) |

## 4) 테스트

- `tests/api.test.mjs` — `v0.462 thread_cache_blobs shares marker-validated members/tail across isolates without D1 page reads`
  - 0021 테이블 생성 · 첫 isolate가 blob 기록 → 다른 origin(새 isolate 모사)에서 `X-Cache: HIT`, `X-Thread-Cache-Tail: 1`, `X-D1-Rows-Read ≤ 6`
  - 새 메시지 후 낡은 blob 무시·1회 재적재 → 다음 isolate는 새 메시지 포함 blob 히트
  - 멤버 추가(cv 변경) 즉시 반영 · `?fresh=1` BYPASS · 0021 테이블 없을 때 D1 폴백
- `tests/api.test.mjs` 34/34 PASS · `tsc --noEmit` PASS · 전체 스위트 신규 회귀 0(기존 환경성 실패 이름 집합 동일).

## 5) 롤백

- `THREAD_CACHE_V0459=off` → 즉시 v0.454 레거시 경로.
- `git revert <v0.462 커밋>` 후 push/`wrangler deploy`. 0021은 가산적 테이블이라 남아도 무해(새 코드만 무시).

## 2b) 추가 원인 — 브라우저 전체 이력 재적재(`after=0&limit=100`)와 `thread_page_blobs` (migrations/0022)

라이브 실측에서 새 메시지 마커와 무관하게 반복되는 큰 읽기(1회 ≈1,900행)가 확인됐다.
브라우저 UI(`public/app.js` `selectThread` → `loadMessages`)는 쓰레드를 선택/페이지 로드할 때 `state.cursor='0'`부터
`allPages('/threads/:id', '0')`로 **100건 페이지(limit=100)** 를 끝까지 순회한다(1,838건 → 19페이지 × ≈101행 ≈ 1,900행).
이 페이지들은 tail-50 창 밖이고, 새 메시지 마커마다 기존 페이지 캐시가 무효화되어 매 번 다시 읽혔다.

- `migrations/0022_thread_page_blobs.sql`: `thread_page_blobs(thread_id, cache_key, marker, page_json, saved_at, PK(thread_id, cache_key))`.
- `src/thread-cache.ts`: `readThreadPageBlobV0462` / `writeThreadPageBlobV0462`.
  - **`has_more=true` 인 완전한 페이지**만 저장(append 는 더 큰 seq 만 추가하므로 내용 불변; 메시지 UPDATE/DELETE 는 `messages_version` 트리거로 `cv` 가 바뀌어 즉시 무효화). 종단 페이지(`has_more=false`)는 저장하지 않는다.
  - 검증: `has_more=true` 페이지는 `cv`, 종단 페이지는 정확한 페이지 마커. `saved_at` TTL 1시간 백스톱(API 밖 직접 INSERT 대비).
- `src/index.ts`: 페이지 미스 경로에서 `after + limit < last_message_seq`(초기 페이지)일 때만 D1 페이지 blob 조회(1행) → 히트 시 `X-Cache: HIT`, isolate 페이지 캐시에도 기록. D1 미스면 기존 `store.listThread` 후 blob 저장.
- 효과: 첫 재적재에서 페이지 blob을 채운 뒤 같은 스레드 전체 이력 재적재는 페이지당 1행(≈19행/전체 로드), 새 메시지가 와도 초기 페이지는 그대로 히트. 마지막 페이지(≤100행)만 새로 읽는다.
- 테스트: `tests/api.test.mjs` — `v0.462 thread_page_blobs serves immutable full-history pages across isolates ...` (다른 origin에서 페이지 blob 히트 ≤6행 · append 후에도 초기 페이지 불변 · 메시지 수정 시 cv 변경으로 즉시 재읽기).
