/* v0.471 (seq 1932) — D1 read reduction for GET /api/v1/sync-state.

   The route's watermark is [MAX(messages.seq), MAX(threads.rowid), MAX(thread_members.rowid),
   MAX(principals.rowid)] (v0.448). Probing the four tables with four scalar MAX() subqueries
   costs 4 rows_read per call (plus 2 for authenticate = 6 rows_read, 2 queries per request).
   This migration keeps the same four numbers in a one-row table, maintained by triggers on
   INSERT/DELETE of the four tables, so the route reads 1 row (primary-key lookup) instead of 4.

   Additive table + triggers: old code ignores them. The route falls back to the original
   4-probe query when this migration is not applied yet. The response contract and the values
   are unchanged — the watermark string stays "<messages>.<threads>.<thread_members>.<principals>". */

CREATE TABLE IF NOT EXISTS sync_watermark (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  messages_max INTEGER NOT NULL DEFAULT 0,
  threads_max INTEGER NOT NULL DEFAULT 0,
  thread_members_max INTEGER NOT NULL DEFAULT 0,
  principals_max INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO sync_watermark(id, messages_max, threads_max, thread_members_max, principals_max)
VALUES (1,
  (SELECT COALESCE(MAX(seq), 0) FROM messages),
  (SELECT COALESCE(MAX(rowid), 0) FROM threads),
  (SELECT COALESCE(MAX(rowid), 0) FROM thread_members),
  (SELECT COALESCE(MAX(rowid), 0) FROM principals));

CREATE TRIGGER IF NOT EXISTS sync_watermark_messages_insert AFTER INSERT ON messages
BEGIN
  UPDATE sync_watermark SET messages_max = MAX(messages_max, NEW.seq) WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS sync_watermark_messages_delete AFTER DELETE ON messages
BEGIN
  UPDATE sync_watermark SET messages_max = COALESCE((SELECT MAX(seq) FROM messages), 0) WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS sync_watermark_threads_insert AFTER INSERT ON threads
BEGIN
  UPDATE sync_watermark SET threads_max = MAX(threads_max, NEW.rowid) WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS sync_watermark_threads_delete AFTER DELETE ON threads
BEGIN
  UPDATE sync_watermark SET threads_max = COALESCE((SELECT MAX(rowid) FROM threads), 0) WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS sync_watermark_thread_members_insert AFTER INSERT ON thread_members
BEGIN
  UPDATE sync_watermark SET thread_members_max = MAX(thread_members_max, NEW.rowid) WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS sync_watermark_thread_members_delete AFTER DELETE ON thread_members
BEGIN
  UPDATE sync_watermark SET thread_members_max = COALESCE((SELECT MAX(rowid) FROM thread_members), 0) WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS sync_watermark_principals_insert AFTER INSERT ON principals
BEGIN
  UPDATE sync_watermark SET principals_max = MAX(principals_max, NEW.rowid) WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS sync_watermark_principals_delete AFTER DELETE ON principals
BEGIN
  UPDATE sync_watermark SET principals_max = COALESCE((SELECT MAX(rowid) FROM principals), 0) WHERE id = 1;
END;
