/* v0.464 (seq 1877) — D1 read reduction for GET /api/v1/principals and GET /api/v1/agents/presence.

   Both routes re-read every principal row on each poll (principals ≈20 rows, presence ≈25 rows).
   The routes now keep the rows in isolate memory and validate them against a one-row change
   marker from thread_cache_state (0020), so a warm repeat costs 1 probe row instead of ~20-25:

     - principals_version   ← bumped by 0020 triggers on principals UPDATE/DELETE, and now also
                              by the INSERT trigger below (creating an Agent / redeeming an invite).
     - receiving_version    ← bumped by triggers on agent_receiving_activity (recordInboxCheck
                              writes the latest last_checked_at for an Agent's inbox check).

   Additive column + additive triggers: old code ignores them. Routes fall back to the original
   full query when this migration (receiving_version) or 0020 (thread_cache_state) is absent. */
CREATE TRIGGER IF NOT EXISTS principals_cache_version_insert
AFTER INSERT ON principals
BEGIN
  UPDATE thread_cache_state SET principals_version = principals_version + 1 WHERE id = 1;
END;

ALTER TABLE thread_cache_state ADD COLUMN receiving_version INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER IF NOT EXISTS receiving_activity_cache_version_insert
AFTER INSERT ON agent_receiving_activity
BEGIN
  UPDATE thread_cache_state SET receiving_version = receiving_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS receiving_activity_cache_version_update
AFTER UPDATE ON agent_receiving_activity
BEGIN
  UPDATE thread_cache_state SET receiving_version = receiving_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS receiving_activity_cache_version_delete
AFTER DELETE ON agent_receiving_activity
BEGIN
  UPDATE thread_cache_state SET receiving_version = receiving_version + 1 WHERE id = 1;
END;
