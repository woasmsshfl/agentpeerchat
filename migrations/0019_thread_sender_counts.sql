/* v0.454: per-thread sender tallies for GET /api/v1/threads.
   The previous CTE aggregated COUNT(*) FROM messages WHERE thread_id IN (page) GROUP BY
   thread_id, sender_id, which scanned every message in the page (index entry + row lookup;
   ~1,800 rows_read per call, 2/3 of main-app D1 reads). This maintained counter table is
   read by primary key instead. Backfill once, then keep in step via triggers on messages. */
CREATE TABLE thread_sender_counts (
  thread_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sent_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, sender_id)
);

INSERT INTO thread_sender_counts(thread_id, sender_id, sent_count)
  SELECT thread_id, sender_id, COUNT(*) FROM messages GROUP BY thread_id, sender_id;

CREATE TRIGGER messages_sender_count_insert
AFTER INSERT ON messages
BEGIN
  INSERT INTO thread_sender_counts(thread_id, sender_id, sent_count)
  VALUES (NEW.thread_id, NEW.sender_id, 1)
  ON CONFLICT(thread_id, sender_id) DO UPDATE SET sent_count = sent_count + 1;
END;

CREATE TRIGGER messages_sender_count_delete
AFTER DELETE ON messages
BEGIN
  UPDATE thread_sender_counts SET sent_count = sent_count - 1
  WHERE thread_id = OLD.thread_id AND sender_id = OLD.sender_id;
END;
