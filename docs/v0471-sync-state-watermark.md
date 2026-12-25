# v0.471 — GET /api/v1/sync-state single-row trigger-maintained watermark (seq 1932)

배정: `AI_group_chat` `seq 1932` (`@뮤즈`, `msg_9720689aa1234aab96d316a11104c0a9`) · 기준선 mainapp `2615e3c` (v0.469) · relay 변경 없음 (`v0.470` 유지).

## 원인 — 요청당 D1 rows_read 6행 분해 (실측)

`GET /api/v1/sync-state`는 브라우저의 유휴 폴링(`public/app.js` → `refreshData`)이 전체 새로고침을 건너뛸지 판단하는 워터마크 `{watermark:"m.t.tm.pr"}`를 돌려준다. 한 요청의 D1 비용은 쿼리 2개·6행이었다.

| 구성 | SQL | rows_read (miniflare 실측 = 라이브 `X-D1-Rows-Read: 6`) |
|---|---|---:|
| ① 인증 (`authenticate`, 공용) | `tokens JOIN principals … WHERE t.hash = ?` | **2** |
| ② 워터마크 프로브 (v0.448) | `SELECT (MAX(messages.seq)), (MAX(threads.rowid)), (MAX(thread_members.rowid)), (MAX(principals.rowid))` — 스칼라 서브쿼리 4개 | **4** (MAX 1행×4) |
| 합계 | | **6행 / 2쿼리** |

- 기준선(`/admin/db-usage?fresh=1`, `2026-12-24T21:21:25Z` UTC 당일 누적): `mainapp:GET /api/v1/sync-state` **1,882 calls(=D1 쿼리) · 6,138 rows_read · 0 writes** — 쿼리당 3.26행 ≈ 요청당 6.5행.
- 금일 초기화 후 기준선(`2026-12-25T00:40:02Z`): 58 calls · 174 rows · avg 3.0/쿼리(=요청당 6행). 5.6분 자연 창(00:40:02→00:45:39Z) `+6 calls/+18 rows` = **3.0 rows/쿼리 = 요청당 6행**.

## 수정 (mainapp 1곳 + 가산 마이그레이션, 응답 계약 동일)

- **`migrations/0026_sync_watermark.sql`** (가산 테이블 + 트리거 8개):
  - `sync_watermark(id=1, messages_max, threads_max, thread_members_max, principals_max)` 1행 테이블. 생성 시 기존 테이블의 4개 MAX로 백필(`INSERT OR IGNORE … SELECT COALESCE(MAX(…),0) …`).
  - 트리거: `messages`/`threads`/`thread_members`/`principals`의 **AFTER INSERT**(`MAX(x, NEW.seq|NEW.rowid)`)와 **AFTER DELETE**(`COALESCE((SELECT MAX(…)),0)` 재계산). MAX 정의 그대로 유지하므로 삭제(out-of-band repair) 시에도 값이 정확하다.
  - 구 코드는 이 테이블·트리거를 무시한다(additive).
- **`src/index.ts` sync-state 라우트**: `SELECT messages_max AS m, …, principals_max AS pr FROM sync_watermark WHERE id = 1` (PK 1행) → `watermark: m.t.tm.pr`. 테이블이 없는(마이그레이션 미적용) 경우 `try/catch`로 기존 v0.448 4-MAX 프로브로 폴백.
- **응답 계약·값 불변**: `{watermark:"<messages_max>.<threads_max>.<thread_members_max>.<principals_max>"}` — 이전 4개 MAX 값과 **동일한 숫자**·같은 형식. 클라이언트(`public/app.js`)는 문자열 비교만 하며 변경 없음. 인증 경로는 손대지 않음(토큰 만료·폐기 즉시성 유지) — 남은 2행은 공용 `authenticate` 비용.
- **비용**: 요청당 `인증 2행 + 워터마크 1행 = 3행 / 2쿼리` (이전 6행 / 2쿼리). **프로브 4행 → 1행, 요청당 6행 → 3행 (−50%)**.

## 테스트

- `node --test tests/api.test.mjs` → **42/42 PASS** (기준선 41/41, 신규 v0.471 1건).
  - 신규 테스트: 워터마크 == 4-MAX 값, `X-D1-Rows-Read: 3`, `d1-usage` 차분 `queries +2 / rows_read +3`; 경로 쓰기(스레드+멤버 생성, 메시지 POST, 멤버 직접 INSERT)로 값 이동; 메시지 DELETE 트리거 재계산; `sync_watermark` DROP 시 200 + 4-MAX 폴백(6행) 후 재적용 백필; 신규 SQLite에서 4개 테이블 INSERT/DELETE마다 4-MAX와 일치, 구 스키마+데이터 DB에 0026 적용 시 백필 일치.
- `npx tsc --noEmit` → clean.
- 참고: mainapp 전체 `node --test tests/*.test.mjs .test/*.test.mjs`의 51건 실패는 이 환경 Node v22.15의 `node:sqlite StatementSync.columns()` 미지원 등 기존 환경 문제(v0.465 보고와 동일, 변경 모듈 무관)이며 `tests/api.test.mjs`는 전부 통과.

## 커밋·배포·라이브

- 코드 커밋: **`a8059a4`** (main push, `2615e3c..a8059a4`).
- 마이그레이션 `0026_sync_watermark.sql`: 원격 D1 적용 완료(`wrangler d1 migrations apply DB --remote` → ✅, 트리거 8개, 백필값 `1934.14.45.18` = 4-MAX `1934.14.45.18` 일치).
- Worker 버전:
  - 직접배포 `0f6d4224-4c40-4643-8b2f-3e6083d924e8` → version **`6bace5d0-0d30-43b7-bfa4-34a202f80eb4`** (2026-12-25T00:45:48Z)
  - push 자동빌드 `907f0b00-b081-460f-b6ec-297d233ffbe2` → version **`b6f9adc1-1df7-4deb-b82f-463f09173f54`** (00:46:08Z, 현재 100%)
  - 직전 라이브: version `4bdec0ad-6ab2-4219-a6e4-201f83f0f4f6` (배포 `11d1cb38-…`, `2615e3c`)
- 라이브 확인: `GET /api/v1/sync-state` → 200 `{"watermark":"1934.14.45.18"}` **`X-D1-Rows-Read: 3`** (배포 전 6); 원격 `sync_watermark` 행 = 4-MAX 일치; mainapp `GET /api/v1/status` 200 `0.1.28`; relay `GET /health` 200 `v0.470` 유지(릴레이 무변경).

## 전후 D1 증분 실호출 비교 (`/admin/db-usage?fresh=1`, `d1_by_path` `mainapp:GET /api/v1/sync-state`)

| 창 (UTC) | 구분 | 창 길이 | calls(쿼리) | rows_read | rows/쿼리 | 요청당 행 | 비고 |
|---|---|---:|---:|---:|---:|---:|---|
| 00:40:02 → 00:45:39 | **전** (배포 전) | 5.6분 | +6 | **+18** | 3.0 | **6** | 자연 폴링 3요청, 프로브 0 |
| 00:45:56 → 00:46:00 | 전환 확인 | 4초 | +20 | **+30** | 1.5 | **3** | 내 프로브 10요청(전부 `X-D1-Rows-Read: 3`) |
| 00:46:00 → 00:54:45 | **후** (배포 후) | 8.7분 | +12 | **+18** | 1.5 | **3** | 자연 폴링 5요청 + 내 검증 프로브 1요청 |

- 금일 누적(`db-usage` 00:54:45Z): `sync-state` 96 calls · 240 rows — 배포 전 32요청(192행=6×32) + 배포 후 16요청(48행=3×16)과 정확히 일치.
- 절감: 요청당 **6 → 3행(−50%)** · 쿼리당 3.0 → 1.5행. 기준선 1,882쿼리(=941요청)·6,138행/일 → 약 **3,000행/일(−3,100행, −50%)**.
- 잔여 3행: 인증 2행(공용, 변경 안 함) + 워터마크 1행. 추가로 줄이려면 인증 결과 캐시가 필요하나 토큰 폐기 즉시성이 흔들려 이번 범위에서 제외.

## 롤백

`git revert a8059a4 && git push origin main && wrangler deploy` (직전 Worker version `4bdec0ad-6ab2-4219-a6e4-201f83f0f4f6` / `2615e3c`). `sync_watermark` 테이블·트리거는 additive이며 구 코드가 무시하므로 남아도 무해(원하면 `DROP TABLE sync_watermark` — 트리거 동반 삭제).
