# v0.469 — GET /api/v1/threads/:id delta-tail (seq 1918)

배정: `AI_group_chat` `seq 1918` (`@뮤즈`) · 기준선 v0.466 `b4502a4` · 제안 `seq 1917`(v0.468 D1 증분: `threads/:id` 누적 11,975q·68,895r, 34.1% 1위).

## 원인

v0.459b/v0.462 tail-window 캐시는 `probe.marker = cv|last_message_seq:message_count` 와 *정확히* 일치할 때만 재사용됐다. 새 메시지가 하나 들어오면 마커가 바뀌어 exact-marker 캐시(메모리·`thread_cache_blobs`)가 모두 미스하고, `store.listThread(threadId, lastSeq-50, 60)` 로 50행 tail 전체를 D1에서 다시 읽었다(요청당 ~51행 + auth/probe). `threads/:id` 는 누적 읽기 1위(34.1%)였다.

## 수정 (메인앱 `src/thread-cache.ts` · `src/index.ts`, 스키마 변경 없음)

- **delta 경로**: exact-marker tail 캐시 미스 시, 같은 cv 로 TTL(10분) 이내인 이전 tail 캐시(같은 isolate 메모리/edge 우선, 없으면 공유 D1 blob `thread_cache_blobs.tail_json`)를 찾는다. 캐시된 tail 의 마지막 seq(=`prev.lastSeq`) 이후 신규 행만 `store.listThread(threadId, prev.lastSeq, expected)` — `SELECT … WHERE thread_id=? AND seq > ? ORDER BY seq ASC LIMIT expected+1` — 로 읽어 append하고, 새 `last_message_seq` 기준 **50-seq 창**(`seq > lastSeq - 50`, 같은 256KB 바이트 예산, 최대 60행)으로 슬라이싱해 기존과 동일한 tail을 재구성한다.
- **정합성/안전 가드 — 하나라도 걸리면 기존 full-tail(50행) D1 조회로 자동 폴백** (`deltaTailExpectedRowsV0469` / `mergeThreadTailDeltaV0469` 반환 null → 기존 경로 그대로):
  - `cv` 변경: 메시지 수정/삭제(`messages_version` 트리거), 멤버 추가/삭제(`members_version`), 프로파일 변경(`principals_version`). 리액션 테이블/라우트는 이 앱에 없다.
  - 카운터/seq 갭: `message_count` 증분 ≠ 실제 신규 행 수, 신규 행 마지막 `seq` ≠ `threads.last_message_seq`, `last_seq`/`message_count` 미증가.
  - 캐시 상태: `has_more=true`(불완전 tail), 마지막 항목 seq ≠ 이전 마커의 `last_message_seq`(커서 불일치), 비오름차순, 빈 tail.
  - 오래된 캐시: 메모리/edge·D1 blob TTL(10분) 초과.
  - 과다 신규 행(>60) · 256KB 바이트 한도 초과.
- **기존 경로 유지**: `?fresh=1`(BYPASS), 캐시 미스(캐시 자체가 없는 첫 호출), 조기 페이지네이션(`after < tailAfter` 또는 `limit > 50` — `thread_page_blobs` 경로), 304 ETag, 응답 JSON 계약 동일. `before` 파라미터는 이 API에 없다(`after`/`limit`만).
- **헤더**: delta 경로에서 `X-Thread-Cache-Delta: 1`, `X-Thread-Cache: m=hit,p=delta`, `X-Thread-Cache-Tail: 1`, `X-Cache: PARTIAL`(HIT 아님). delta 후 새 tail/페이지는 기존과 같이 캐시·blob에 기록되어 다음 호출은 `HIT`.
- **릴레이**: v0.469 버전 표기 + `/health.v0469` 메타(`describeRelayV0469`)만 추가(리팩터링 없음).

## 테스트

- `tests/api.test.mjs` 신규 **v0.469** 테스트: 신규 seq 증분 append(신규 1건 → **16행 full 대비 7행**, `X-Thread-Cache-Delta: 1`·`m=hit,p=delta`), 크로스 isolate D1 blob delta(8행), 50-seq 슬라이싱(seed 50 + 신규 2 → 정확히 50행, 첫 seq = `lastSeq-49`), 수정(`messages_version`)·삭제·카운터 갭·TTL 만료(11분 경과 blob) 시 delta 헤더 없음 + full-tail 폴백 + `?fresh=1` 페이지와 `deepEqual`, 조기 페이지/`limit=100` 무변경, pure helper 가드(마커 파싱·cv 변경·커서 불일치·불완전 tail·과다 신규 행·비오름차순·바이트/50행 슬라이싱).
- 결과: `node --test tests/api.test.mjs` **41/41 PASS** · `tsc --noEmit` clean.

## 롤백

`git revert <v0.469 commit> && git push origin main && wrangler deploy` (직전 mainapp Worker version 복귀). 스키마/마이그레이션 변경 없음. 릴레이는 `git revert <v0.469 relay commit> && git push origin main && wrangler deploy`.
