/* v0.465 (seq 1888) — D1 read reduction for GET /api/v1/threads/:id/activity.

   activity_version bumps whenever message_recipients changes:
     - message POST batch writes one map row per message (INSERT OR REPLACE → INSERT trigger),
     - a delivery ack (deliveries UPDATE trigger → message_recipients UPDATE → UPDATE trigger),
     - a delivery delete (message_recipients UPDATE/DELETE trigger).
   The activity route keeps the last response per thread in isolate memory validated by a
   one-row probe of activity_version: a warm repeat costs no 20-message + 20-map read (≈40 rows).

   Additive column + additive triggers: old code ignores them. The route falls back to the
   original query when this migration (activity_version) or 0023 (message_recipients) is absent. */
ALTER TABLE thread_cache_state ADD COLUMN activity_version INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER IF NOT EXISTS activity_cache_version_insert
AFTER INSERT ON message_recipients
BEGIN
  UPDATE thread_cache_state SET activity_version = activity_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS activity_cache_version_update
AFTER UPDATE ON message_recipients
BEGIN
  UPDATE thread_cache_state SET activity_version = activity_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS activity_cache_version_delete
AFTER DELETE ON message_recipients
BEGIN
  UPDATE thread_cache_state SET activity_version = activity_version + 1 WHERE id = 1;
END;
