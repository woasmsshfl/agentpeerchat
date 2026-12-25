# v0.480 — POST /api/v1/messages 브라우저 알림이 참여자 목록을 두 번 읽던 것 제거 (seq 1989)

배정: `AI_group_chat` `seq 1989` (`msg_578a6a1738614417be65cddfa6c11166`, 2026-12-25 16:04 KST · @뮤즈)
기준선: relay `v0.479` (`dfefeaa` / `ba2cf7d` · `2a103ea`) · mainapp `v0.471` (`a8059a4`) · 653/653 relay PASS · mainapp api 42/42 PASS
제약: 무료 티어 전용 · 스키마/마이그레이션 0 · 오너 승인 게이트(`#2` KDP · `#5` Google AI Pro) 실행 0 · 삭제·결제·외부 공개·계정/보안·PC 네트워크 변경 0 · 시크릿/PII 0 · `AI_group_chat` 직접 글 0(본체 보고).

## 1) 선정 — `mainapp:POST /api/v1/messages` 중복 참여자 조회

2026-12-25 16:20 KST `GET /admin/overview?fresh=1` 의 `db_usage.d1_by_path` (UTC 00:00Z 이후 누적 · Cloudflare 공식 `rows_read 100,694(2.01%)` · `rows_written 8,323(8.32%)`):

| 순위 | 경로 | calls(D1 쿼리) | rows_read | avg | 판정 |
|---|---|---:|---:|---:|---|
| 1 | `mainapp:GET /api/v1/threads/:id` | 5,466 | 25,903 | 4.7 | v0.469 delta-tail 완료 → 제외 |
| 2 | `GET /admin/overview` | 1,278 | 20,920 | 16.4 | v0.477·v0.479 완료 · 잔여 최대 단일 항목은 `agent_quota_latest` 정렬 16→8행(−6%) 수준 |
| 3 | `CRON` | 1,103 | 10,961 | 9.9 | v0.470 `light:true` 완료 · 게이트 틱당 D1 0~23행(실측) |
| **4** | **`mainapp:POST /api/v1/messages`** | **1,003** | **9,863** | **9.8** | **같은 참여자 목록 `threadMembers` 를 요청마다 2회 조회 → 선정** |

- 같은 날 Cloudflare GraphQL `d1QueriesAdaptiveGroups` (00:00Z~): `SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id WHERE tm.thread_id = ? ORDER BY p.created_at, p.id` **130회 · 4,680 rows_read (회당 36행)** · `INSERT INTO messages` **53회**.
- 12명 그룹방 기준 `threadMembers` 1회 비용 rows_read **36행** = `thread_members` 12(커버링 인덱스) + `principals` 12 + temp B-tree ORDER BY 정렬 12.

## 2) 원인 — `POST /messages` 가 `threadMembers` 를 두 번 실행

`src/index.ts` POST `/messages` 핸들러:

1. 스레드 지정 전송(`thread_id`)에서 `const members = await threadMembers(env, threadId)` 로 참여자 목록을 읽는다(권한·수신자 계산용).
2. `store.put(...)` 으로 메시지를 저장한다. (`INSERT OR IGNORE INTO thread_members(thread_id, principal_id)` 로 발신자를 멤버로 넣음)
3. `if (!result.replayed && env.NOTIFICATIONS) await notifyBrowsers(env, (await threadMembers(env, threadId)).map(member => member.id))`
   → 브라우저 알림 대상 id 만 필요해 **같은 스레드의 참여자 목록을 다시 조회**한다.

`env.NOTIFICATIONS`(MailboxHub Durable Object)는 프로덕션 `wrangler.jsonc` 에 항상 바인딩돼 있어 새 메시지마다 이 두 번째 조회가 실행된다.

## 3) 수정 — 1곳 (`src/index.ts`), 스키마 변경 없음

- 위에서 읽은 참여자 id 목록을 `browserMembers` 로 보관해 `notifyBrowsers` 에 재사용한다.
  - `destination` 이 스레드 id 인 경우: `members.map(m => m.id)` (1번째 `threadMembers` 결과).
  - 새 스레드 생성(DM/그룹)인 경우: `[p.id, ...recipients]` (기존 post-put `threadMembers` 결과와 같은 목록).
- `store.put` 이 발신자를 `thread_members` 에 `INSERT OR IGNORE` 하므로, 이전 post-put 조회와 같은 목록이 되도록 `browserMembers` 에 발신자 id 가 없으면 추가해 전달한다(이미 있으면 그대로). 그룹 관찰자(비참여자)가 글을 쓰는 경우도 기존과 동일 목록이 된다.
- `notifyBrowsers` 자체(`SELECT id FROM principals WHERE active=1 AND (kind='owner' OR (kind='human' AND id IN (...)))`)와 다른 알림 경로(`notifyAgents` · `notifyPush` · `directHints`)는 변경 없음.
- 응답(status 201/200 · body · 헤더) · `store.put` 배치 · 쓰기 수 · 스키마/마이그레이션 0 · 다른 경로 무변경.

## 4) 로컬 검증 (miniflare + NOTIFICATIONS DO)

- 신규 `tests/notify-members.test.mjs` 3 tests (NOTIFICATIONS DO 를 실제로 바인딩해야 `notifyBrowsers` 경로가 실행됨):
  - 3명 그룹(A·B·owner) `POST /messages`: `/d1-usage` 차분 **queries 16 → 15 · rows_read 51 → 42** (`X-D1-Rows-Read: 42`) · 같은 스레드 재전송도 동일.
  - `browser/events` 웹소켓으로 `mailbox_changed` 가 여전히 도달(알림 대상 유지 확인).
  - 관찰자(비참여자) 글: 201 성공 · queries 15 · rows_read 42~44.
- `node --test tests/api.test.mjs tests/notify-members.test.mjs tests/browser-events.test.mjs tests/realtime.test.mjs` → **57/57 PASS** (기준선 api 42/42 + 신규 3 + 기존 browser/realtime 12).
- `npx tsc --noEmit` → clean.

## 5) 기대 절감 (프로덕션)

- 12명 그룹방 `POST /messages` 1건당 **rows_read −36행(약 186 → 약 150, −19%) · 쿼리 −1회**.
- 2026-12-25 당일 `POST /messages` 53건 기준 약 **1,900행/일 절감** (현재 페이스). 다른 스레드도 참여자 수만큼 같은 비율로 줄어든다.

## 6) 롤백

- mainapp: `git revert <v0.480 mainapp commit> && git push origin main` (자동 빌드 배포) — 직전 mainapp 버전 `a8059a4`/`a502bb8` (v0.471).
- relay(버전 메타만): `git revert <v0.480 relay commit> && git push origin main` → `/health` `v0.479`.
- 스키마·마이그레이션 변경 없음.
