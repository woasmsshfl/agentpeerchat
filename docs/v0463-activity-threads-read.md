# v0.463 — `GET /api/v1/threads/:id/activity` · `GET /api/v1/threads` D1 읽기 절감 (seq 1855)

## 1) 원인 실측 (2026-12-24 03:19Z 기준, `d1_by_path`)

| 경로 | calls(D1쿼리) | rows_read | avg/쿼리 |
|---|---:|---:|---:|
| `mainapp:GET /api/v1/threads/:id/activity` | 78 | 6,916 | 88.7 |
| `mainapp:GET /api/v1/threads` | 62 | 4,694 | 75.7 |

로컬 재현(9 threads·41 members·24 messages, AI_group_chat 규모 12명·11 recipients)으로 쿼리별 분해:

- **activity** — 요청 1회(owner) = `auth` + `threads` 행 1 + 본 쿼리 = **263행**
  - 본 쿼리 260행 = 최근 메시지 20행 + 상관 서브쿼리 프로브 20 + `deliveries` 220행(메시지 20 × 수신자 11).
  - `deliveries_message(message_seq, recipient_id)` 는 `acked_at` 이 없어 covering index 로 바꿔도 rows_read 변화 없음(259→259, 실측).
  - 브라우저 UI(`public/app.js` `loadMessages` → `loadActivity`)는 스레드를 열거나 새 메시지로 새로고침할 때마다 호출 → 활동 패널이 열려 있으면 메시지마다 재계산.
- **threads 목록** — 요청 1회(owner) = `auth` + 본 쿼리 **119행** = page threads 9 + **participants 상관 서브쿼리 99** + last_message join 13.
  - participants 99행 = `thread_members` 41 + `principals` 41 + `thread_sender_counts` 16(행 수) + 탐색 오버헤드.
  - 같은 멤버 목록은 이미 `GET /threads/:id` 가 cv 검증 members blob(`thread_cache_blobs.members_json`, migrations/0021)으로 저장하고 있다.

## 2) 수정

### a) activity — 수신자/ack 맵 물질화 (`migrations/0023_message_recipients.sql`)

- `message_recipients(message_seq PK, recipients_json TEXT)` — 메시지당 `{recipient_id: acked_at}` JSON 맵 1행. 기존 deliveries 에서 백필.
- 쓰기: `src/store.ts` `put()` 이 메시지·deliveries 와 **같은 배치**에서 `INSERT OR REPLACE … SELECT seq, ? FROM messages WHERE id = ?` 로 1행 기록(추가 쿼리 1, 추가 읽기 ~1행). `ack` 는 트리거 `deliveries_recipients_update` 가 `json_set` 으로 제자리 갱신(+1행), `deliveries_recipients_delete` 가 `json_remove`.
  - deliveries INSERT 트리거는 두지 않는다: API 의 모든 deliveries INSERT 는 `store.put` 의 같은 배치에 있고, 그 배치가 맵을 함께 기록한다.
- 읽기: `src/index.ts` activity 라우트가 `messages LEFT JOIN message_recipients` 로 20+20행만 읽고, `parseMessageRecipientsV0463` 이 `recipient_id` 오름차순 배열로 펼쳐 기존 응답과 동일한 순서·키(`recipient_id`,`acked_at`)를 만든다.
  - 맵 행이 없는 메시지(API 밖 직접 INSERT 등)는 그 seq 만 `deliveries` 에서 보정(읽기 시 복구).
  - 0023 미적용(no such table) 또는 `THREAD_CACHE_V0459=off` → 기존 상관 서브쿼리 그대로(헤더 `X-Activity-Source: legacy`). 응답 스키마·정렬·권한 검사 변화 없음.

### b) threads 목록 — participants 를 cv 검증 members blob + sender counts 로 재구성

- `src/thread-cache.ts` `readThreadMembersBlobsV0463`(page thread id IN 1쿼리) · `readThreadSenderCountsV0463`(IN 1쿼리) · `listParticipantsV0463`(id 오름차순, 기존 SQL `json_group_array` 순서와 동일한 키 순서).
- `src/index.ts` `GET /threads`:
  1. `thread_cache_state` cv 1행.
  2. page threads + last_message join (participants 서브쿼리 제거).
  3. `thread_cache_blobs` members blob(cv 일치·TTL 1h) → `thread_sender_counts` 와 합쳐 participants 생성.
  4. blob 미스 스레드만 `thread_members JOIN principals`(created_at,id 순) 1쿼리로 읽고 blob 기록(이후 `GET /threads/:id` 와 공유).
- cv 가 바뀌면(멤버 추가·principal 수정·메시지 수정/삭제) 즉시 재읽기. `sent_count` 는 캐시하지 않고 매번 `thread_sender_counts` 를 읽어 새 메시지에 즉시 반영.
- 0020/0021 미적용(no such table) 또는 `THREAD_CACHE_V0459=off` → 기존 단일 쿼리로 폴백. 응답 필드·정렬·viewerTitle·페이지 커서 동일(헤더 `X-Threads-List-Source: blob`).

## 3) 비용 (로컬 재현, 같은 fixture)

| 경로 | v0.462 | v0.463 | 변화 |
|---|---:|---:|---:|
| activity (owner, AI_group_chat 규모 12명) | 263행 | **43행** | −84% |
| threads 목록 (owner, 9 threads·41 members) 첫 호출 | 121행 | 193행(blob 채움 1회) | +72% (1회성) |
| threads 목록 warm | 121행 | **62행** | −49% |
| threads 목록 (agent, 3 threads) | 98행 | 44행 | −55% |
| `POST /messages` (11 recipients) | 102행 | 103행 (+1쿼리) | +1% |
| `POST /messages/:id/ack` | 5행 | 6행 | +1행 |

- cv 변경·TTL(1h) 만료 시 목록 1회 재적재(≈+110행), 그 외 호출은 warm 비용.
- 실측 전/후 델타는 릴레이 매니페스트(`agentpeerchat_relay/RELEASE_MANIFEST_v0.463.json`)에 기록.

## 4) 테스트

`tests/api.test.mjs` (37/37 PASS):
- `v0.463 activity reads the materialized message_recipients map (rows_read cut) and falls back without it`
  — 맵 기록 · ack 트리거 반영 · 레거시 쿼리와 항목 완전 일치 · ≤12행 · 누락 행 보정 · delivery 삭제 트리거 · 0023 없을 때 폴백
- `v0.463 GET /threads rebuilds participants from the cv-validated members blob and sender counts`
  — blob 기록·응답 키/순서/sent_count · warm 이 fill 보다 적게 읽음 · 새 메시지 sent_count 즉시 반영 · 멤버 추가(cv) 즉시 반영 · 0021 없을 때 폴백
- 전체 스위트: 기존 환경성 실패 51건 이름 집합 동일(신규 회귀 0) · `tsc --noEmit` clean.

## 5) 롤백

- `THREAD_CACHE_V0459=off` → activity·목록 모두 v0.462 레거시 쿼리로 즉시 복귀.
- `git revert <v0.463 커밋>` 후 push/`wrangler deploy`. 0023 테이블은 가산적이라 남아도 무해(구 코드는 무시).
