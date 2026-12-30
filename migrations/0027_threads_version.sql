/* v0.529 (seq 2612) — list-cache marker for GET /api/v1/threads (thread metadata version).

   The v0.529 list response cache is validated by one probe query combining
   thread_cache_state (principals_version / members_version / messages_version) with the
   sync_watermark row (messages_max / threads_max / thread_members_max / principals_max).
   Those markers cover principal edits, membership changes, message inserts and message
   edits/deletes, but NOT a threads metadata UPDATE (PATCH /threads/:id title): a new message
   also UPDATEs threads (message_count / last_message_seq) and must stay delta-applicable, so
   this column/trigger is scoped to metadata columns only:
     - threads INSERT / DELETE            → threads_version + 1
     - threads UPDATE OF title, kind, created_by, created_at → threads_version + 1
       (store.put's message_count/last_message_seq UPDATE does not fire it)
   Additive column + additive triggers: old code ignores them. The list route falls back to its
   v0.463 path when this migration is not applied yet (probe error → cache OFF). */
ALTER TABLE thread_cache_state ADD COLUMN threads_version INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER IF NOT EXISTS threads_cache_version_insert
AFTER INSERT ON threads
BEGIN
  UPDATE thread_cache_state SET threads_version = threads_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS threads_cache_version_delete
AFTER DELETE ON threads
BEGIN
  UPDATE thread_cache_state SET threads_version = threads_version + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS threads_cache_version_update
AFTER UPDATE OF title, kind, created_by, created_at ON threads
BEGIN
  UPDATE thread_cache_state SET threads_version = threads_version + 1 WHERE id = 1;
END;
