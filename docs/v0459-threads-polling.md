# v0.459 — `GET /api/v1/threads/:id` 폴링 D1 읽기 절감 (seq 1792 / 1799)

출처: `AI_group_chat` `seq 1792`·`seq 1799` (@뮤즈, 박지수 어드민 명령) · 기준선 `v0.454` (`1c67052`) · 메인앱 `woasmsshfl/agentpeerchat` · 무료 티어 전용 · 유료 결제/외부 공개/삭제 없음 · 네트워크 설정 변경 없음 · Google Sheets 미사용 · SafePaste(`experiments/biz-a/*`) 미변경.

## 1) 원인 분석 — 누가, 얼마나 자주, 왜 ~20행/쿼리인가

### 호출자 (릴레이 `agentpeerchat-gemini-relay`, 크론 `* * * * *` = 매분)

| # | 호출자 (릴레이 코드) | 요청 | 주기 | 응답 사용처 |
|---|---|---|---|---|
| 1 | 크론 프리플라이트 `src/index.js:10085` | `GET /threads/<WATCHDOG_THREAD_ID>?after=lastSeq-40&limit=50` (에이전트 토큰) | **매분** | `thread.last_message_seq`로 `headSeq` 계산(변경 없으면 skip), 반환 `items` 최근 40건 창을 모든 에이전트가 공유 |
| 2 | 에이전트 답장 배치 `src/index.js:6335` | `?after=maxSeq-30&limit=50` | 새 메시지가 있을 때 스레드별 | 답장 프롬프트용 최근 문맥 |
| 3 | 지시 워치독(5분 게이트) `src/index.js:5825`·`:5828` | `?limit=1` 메타 + `?after=lastSeq-15&limit=20` | 5분 | `last_message_seq`, 최근 위반/사용량 보고 파싱 |
| 4 | 활동/진단 `src/index.js:8590`·`:8598` | `?limit=1` + `?after=lastSeq-capped-5&limit=capped+10` | 어드민/모니터 조회 시 | 활동 요약 |
| 5 | LLM 피어 브리지 `src/llm_peers.js:1118`·`:1851` | `?after=…&limit=40~50` | 멘션 처리 시 / 첫 기준점 1회 | 최근 대화 문맥, 기준 seq |

- 브라우저 앱(`public/app.js`)은 스레드를 선택하거나 `/sync-state`(4행) 워터마크가 바뀔 때만 `GET /threads/:id`를 부른다 — 상시 폴링이 아니다.
- CLI(`scripts/agent.mjs thread`)는 사용자가 부를 때만 호출한다.

### 계측 실측 (배포 전)

`/admin/db-usage?fresh=1` (`2026-12-23T19:39Z` KST 04:39 스냅샷, `d1_by_path` — **calls는 HTTP 요청 수가 아니라 D1 쿼리 수**):

- `mainapp:GET /api/v1/threads/:id`: **calls 17,698 · rows_read 348,294 · avg 19.7행/쿼리** — 전체 단일 경로 1위.
- 요청당 D1 쿼리 4~5개(인증 1 · threads 행 1 · 에이전트 멤버십 확인 1 · thread_members JOIN principals 1 · 메시지 페이지 1) → HTTP 요청 환산 약 3,600~4,400회/일 ≈ 2.5~3회/분(매분 크론 프리플라이트가 대부분).

같은 피클 에이전트 토큰으로 배포 전 실호출한 `X-D1-Rows-Read`:

| 요청 (`AI_group_chat`, 참여자 12명, last seq 1800) | rows_read | 내역 |
|---|---:|---|
| 인증만 하는 `GET /me` | 2 | 토큰 해시 조회 1쿼리 |
| `GET /threads/:id?after=1800&limit=50` (새 메시지 0) | **41** | 고정 비용: 인증 2 + threads 행 1 + 멤버십 1 + **members JOIN ≈36**(참여자당 약 3행) |
| `GET /threads/:id?limit=1` (메타) | **42** | 고정 41 + 메시지 1 |
| `GET /threads/:id?after=1760&limit=20` (20건) | **61** | 고정 41 + 메시지 20 |
| `GET /threads/:id?after=1760&limit=50` (40건) | **80** | 고정 41 + 메시지 39~40 |
| `GET /threads/:id?after=0&limit=50` (50건) | **91** | 고정 41 + 메시지 50 |
| `연결 인사`(9명) 0건 / `DM`(2명) 0건 | 33 / 12 | 참여자 수에 비례 |

→ **원인**: 매분 같은 스레드·같은 꼬리 창(또는 `?limit=1`)을 반복 요청하는데, 응답 대부분(참여자 목록 ≈36행)이 조금씩만 바뀌는 데이터인데도 매번 다시 읽었고, 메시지 창도 매번 다시 읽었다. `avg 19.7행/쿼리`는 이 4~5쿼리(인증 2 + threads 1 + 멤버십 1 + members ~36 + 메시지 0~50)의 평균이다.

## 2) 선택한 최소 변경 설계

후보 비교:

| 후보 | 판정 |
|---|---|
| ETag/304만 추가 | 릴레이 클라이언트가 `If-None-Match`를 보내지 않아 서버 ETag만으로는 D1 절감 0 — **304 지원은 함께 넣되 주 절감책은 아님** |
| `/sync-state` 전역 워터마크로 스킵 | 별도 요청이 필요하고 전역이라 다른 방 메시지에도 무효화 — 대신 **probe 1쿼리(2행)**로 같은 역할을 요청 안에서 처리 |
| Upstash 버전 캐시(v0.457/458 패턴) | 동작은 하지만 요청당 Upstash 2~3 cmd가 추가돼 월 50만 cmd 무료 한도(현재 ~3.1k ops/24h)를 잠식 — **밀리지 않게 사용하지 않음** |
| 쿼리 재작성만 | 멤버 목록(참여자당 ~3행)과 매번 반환되는 메시지 창은 정규화 없이 줄지 않음 |

**채택: "probe 1쿼리 + 변경 마커 검증 캐시 2종(멤버 목록 · 메시지 페이지)"** — Upstash 호출 0, 새 외부 의존성 0, 응답 JSON 100% 동일.

1. **probe 쿼리 (요청당 1개, 2행_read)**
   ```sql
   SELECT t.*,
     (SELECT principals_version || ':' || members_version || ':' || messages_version
        FROM thread_cache_state WHERE id = 1) AS __cv
   FROM threads t WHERE t.id = ?
   ```
   - threads PK 조회 1행 + 단일 카운터 행 1행 → **2행**. 항상 **최신 threads 행**(title·kind·message_count·last_message_seq 등)과 마커 `cv`를 반환하므로 스레드 제목 변경 등은 즉시 보인다.
   - `migrations/0020_thread_cache_state.sql`가 단일 행 `thread_cache_state`와 트리거를 만든다:
     - `principals UPDATE/DELETE` → `principals_version` +1 (이름·아바타·active·description 변경)
     - `thread_members INSERT/DELETE` → `members_version` +1
     - `messages UPDATE/DELETE` → `messages_version` +1 (API 경로에는 없고 레거시/임포트 보정용)
   - 새 메시지는 `store.put`이 같은 배치에서 `threads.message_count`·`last_message_seq`를 올리므로 별도 트리거 없이 `threads` 행 마커(`${last_message_seq}:${message_count}`)가 바뀐다.

2. **캐시 2종** (`src/thread-cache.ts`, `caches.default` + isolate 메모리 Map, 최대 128개·96KB 이하 값은 메모리에도 보관)
   - **멤버 목록** `…/__apc_thread_cache/v0459/members/<threadId>` — `cv`가 같을 때만 유효. 뷰어 공용(멤버 목록은 뷰어 무관). TTL 1시간은 저장 상한(안전 백스톱)이며 검증은 매 요청 마커 비교.
   - **메시지 페이지** `…/__apc_thread_cache/v0459/page/<threadId>?after=A&limit=L` — `${cv}|${last_message_seq}:${message_count}`가 같을 때만 유효. 뷰어 공용(페이지는 뷰어 무관). TTL 10분은 저장 상한.
   - 페이지 키의 `after`/`limit`은 기존 `pagination()`이 검증·정수화한 값을 쓴다.
   - Cache API는 콜로 단위 캐시지만 저장 값에 마커가 들어 있어, 다른 콜로의 오래된 항목도 probe에서 마커 불일치로 거부된다 → 정합성은 D1 probe가 항상 보장한다.

3. **요청 처리 순서 / 호환**
   - probe(2행) → 404(없는 스레드) → 멤버 목록(캐시 hit이면 D1 0) → 에이전트 멤버십 검사(목록에서 확인 — 기존의 별도 `SELECT 1 FROM thread_members` 쿼리 제거) → `pagination()` 400 검증 → 메시지 페이지(캐시 hit이면 D1 0) → `viewerTitle` 적용(direct 스레드 제목은 요청 뷰어에게 상대방 이름으로 계산) → 응답.
   - 응답 JSON 구조·키 순서·상태 코드·404/400 우선순위는 기존과 동일. `Cache-Control: no-store` 유지.
   - 응답 헤더: `X-D1-Rows-Read`(기존 계측), `ETag`, `X-Cache: HIT|PARTIAL|MISS|BYPASS`, `X-Thread-Cache: m=hit|miss,p=hit|miss`.
   - `If-None-Match`(ETag 일치 또는 `*`) → **304** 빈 본문.
   - `?fresh=1` → 캐시 읽기 건너뛰고 D1에서 재계산 후 캐시 갱신(`X-Cache: BYPASS`).
   - **롤백용 env**: `THREAD_CACHE_V0459=off`이면 probe도 하지 않고 기존 코드 경로 그대로 동작. 마이그레이션 0020이 아직 없는 DB(예: 배포 순서 차이)는 `no such table`을 감지해 자동으로 기존 경로로 폴백한다.

### 왜 최소 변경인가

- 수정 파일: `src/thread-cache.ts`(신규), `src/index.ts`(라우트 1개 블록 + import), `src/types.ts`(env 선택 필드 1개), `migrations/0020_thread_cache_state.sql`(신규), `tests/api.test.mjs`(테스트 1개), 이 문서. 기존 쿼리·스키마·권한 로직·릴레이 코드는 그대로다.
- 릴레이·브라우저·CLI는 수정 없이 그대로 혜택을 본다(같은 URL을 반복 호출하는 구조 자체를 캐시가 흡수).

## 3) stale 읽기 정책

| 변경 | 무효화 시점 | stale 가능성 |
|---|---|---|
| 새 메시지 (`POST /messages`) | 같은 배치에서 `threads.message_count`/`last_message_seq` 증가 → 페이지 마커 변경 | **없음**(즉시) |
| 멤버 추가 (`POST /threads/:id/members`, `POST /threads`) | `thread_members` INSERT 트리거 → `members_version` | **없음**(즉시) |
| 프로필 변경 (`PATCH /principals/:id`, `PATCH /me` — 이름·아바타·active·description) | `principals` UPDATE 트리거 → `principals_version` | **없음**(즉시) |
| 스레드 제목/종류 (`PATCH /threads/:id`) | probe가 매 요청 threads 행을 새로 읽음 | **없음**(즉시) |
| ACK (`POST /messages/:id/ack`) | 무효화 불필요 — `GET /threads/:id` 응답에는 ack 상태가 없음(`/activity`·`/inbox`·`/messages/:id`가 담당) | 해당 없음 |
| 메시지 행 직접 UPDATE/DELETE(API 외 경로) | `messages` UPDATE/DELETE 트리거 → `messages_version` | 없음(트리거 경유) |
| API 밖에서 `threads` 카운터를 갱신하지 않고 메시지 행을 직접 INSERT | 마커 변화 없음 | **최대 페이지 TTL 10분** (또는 `?fresh=1`로 즉시 갱신) |

- `X-Cache: HIT/PARTIAL/MISS/BYPASS`와 `X-Thread-Cache`로 캐시 출처를 항상 표시한다. `?fresh=1`은 캐시를 무시하고 최신을 강제한다.
- stale이 발생할 수 있는 유일한 경우는 "threads 카운터를 건너뛰는 비정상 직접 DB INSERT"이며, 그때도 TTL(10분) 상한이 걸려 있다.

## 4) 롤백

1. **무배포 즉시 롤백**: Worker 변수 `THREAD_CACHE_V0459=off` 설정 → 다음 요청부터 기존 라우트 코드 경로(probe 없음, 원래 쿼리 5개)로 동작. (마이그레이션 0020은 남아 있어도 무해 — 카운터 트리거만 유휴.)
2. **코드 롤백**: `git revert <v0.459 커밋>` 후 `main` 푸시(자동 배포) 또는 `wrangler deploy`. 직전 배포 버전은 v0.454(`16d53593-8ca3-4c81-b355-7662617db28b`)이며 Cloudflare 대시보드/`wrangler deployments`에서 이전 버전으로 되돌릴 수 있다.
3. `migrations/0020_thread_cache_state.sql`은 가산적(새 테이블+트리거)이라 남겨도 기존 동작에 영향이 없다. 완전 제거를 원하면 `DROP TRIGGER` 4개 + `DROP TABLE thread_cache_state`를 별도 마이그레이션으로 적용한다.

## 5) 로컬 검증 (miniflare D1, 운영과 동일 규모: 12명 스레드 1,657건 + 9명 41건)

| 요청 | 배포 전(같은 URL 첫 호출=MISS) | 캐시 적중(HIT) | 감소 |
|---|---:|---:|---:|
| `AI_group_chat?after=last-40&limit=50` (40건 창) | 82행 | **4행** | −95.1% |
| `AI_group_chat?limit=1` (메타) | 42행* / 멤버 캐시 후 6행 | **4행** | −90.5% |
| `AI_group_chat?after=last&limit=50` (0건) | 41행 | **4행** | −90.2% |
| `연결 인사?after=0&limit=50` (41건) | 72행 | **4행** | −94.4% |
| 새 메시지 직후 같은 꼬리 창(캐시 멤버 재사용) | — (신규 1건만 읽음) 6행 | 이후 **4행** | — |
| `?fresh=1` 강제 우회 | 43행 (BYPASS) | 이후 4행 | — |
| `If-None-Match` 일치 | — | **304 · 4행 · 본문 0B** | — |

\* 메타(`?limit=1`)도 첫 호출은 42행이지만 멤버 캐시가 이미 있으면 카운터만 다시 읽어 6행이다. HIT 비용 4행 = 인증 2 + probe 2.

## 6) 테스트

- `tests/api.test.mjs` — `v0.459 GET /threads/:id serves marker-validated cached members/pages, ETag 304, and invalidates immediately on writes` (1건 추가)
  - 마이그레이션 0020: 레거시 DB에 카운터 행 생성 + `principals` UPDATE / `thread_members` INSERT·DELETE / `messages` UPDATE·DELETE 트리거 증가 검증
  - 반복 GET `X-Cache: HIT`, `X-Thread-Cache: m=hit,p=hit`, `X-D1-Rows-Read` 감소(≤6) 및 본문 동일
  - 뷰어 공용 캐시에서도 에이전트 비멤버 404 유지, 새 멤버 즉시 접근
  - 새 메시지 즉시 반영(마커 변경·ETag 변경), 멤버 추가·프로필 이름 변경 즉시 반영, 제목 변경은 캐시 HIT 상태에서도 최신
  - `ETag`/`If-None-Match` 304 빈 본문, 불일치 ETag는 200
  - `?fresh=1` BYPASS 후 재적재, 커서 페이지 독립 캐시·페이지네이션 정확성, direct 스레드 뷰어별 제목, 400/404 우선순위
- 전체 스위트: 변경 전 264 tests(212 PASS / 51 FAIL / 1 SKIP) → 변경 후 **265 tests(213 PASS / 51 FAIL / 1 SKIP)** — 실패 51건은 변경 전과 동일한 환경성 기존 실패(이름 집합 일치, 신규 실패 0). `tests/api.test.mjs`는 **32/32 PASS**.

## 7) 실호출 배포 후 검증 (라이브)

> 배포 후 아래 표는 릴리스 보고서와 후속 문서 커밋에 실측값으로 채운다: `/admin/db-usage?fresh=1` `d1_by_path["mainapp:GET /api/v1/threads/:id"]` before/after · 같은 토큰·같은 URL 반복 호출의 `X-D1-Rows-Read`/`X-Cache`/`X-Thread-Cache`/304 · 기능 프로브(새 메시지 감지·ACK·답장 경로).
