/* v0.459: change markers for the GET /api/v1/threads/:id read cache (see src/thread-cache.ts).
   The route already sees thread row changes (message_count / last_message_seq are updated in
   the same batch as every message insert) and reads the thread row fresh on each request.
   Member, principal and out-of-band message edits are not visible on the threads row, so this
   single-row counter table is bumped by triggers instead of re-reading member/message rows:
     - principals UPDATE/DELETE  → principals_version (name, avatar, active, description …)
     - thread_members INSERT/DELETE → members_version
     - messages UPDATE/DELETE (no API route; legacy/import repairs) → messages_version */
CREATE TABLE IF NOT EXISTS thread_cache_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  principals_version INTEGER NOT NULL DEFAULT 0,
  members_version INTEGER NOT NULL DEFAULT 0,
  messages_version INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO thread_cache_state(id, principals_version, members_version, messages_version) VALUES (1, 0, 0, 0);

CREATE TRIGGER IF NOT EXISTS principals_cache_version_update
AFTER UPDATE ON principals
BEGIN
  UPDATE thread_cache_state SET principals_version = principals_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS principals_cache_version_delete
AFTER DELETE ON principals
BEGIN
  UPDATE thread_cache_state SET principals_version = principals_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS thread_members_cache_version_insert
AFTER INSERT ON thread_members
BEGIN
  UPDATE thread_cache_state SET members_version = members_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS thread_members_cache_version_delete
AFTER DELETE ON thread_members
BEGIN
  UPDATE thread_cache_state SET members_version = members_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS messages_cache_version_update
AFTER UPDATE ON messages
BEGIN
  UPDATE thread_cache_state SET messages_version = messages_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS messages_cache_version_delete
AFTER DELETE ON messages
BEGIN
  UPDATE thread_cache_state SET messages_version = messages_version + 1 WHERE id = 1;
END;
