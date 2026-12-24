/* v0.462: D1-backed page blobs for GET /api/v1/threads/:id full-history pagination (seq 1823).

   The browser UI loads a thread from cursor 0 in 100-message pages (limit=100, after=0, after=<seq>...).
   Those early pages are outside the last-50 tail window and were re-read from D1 after every new message
   marker (~1,900 rows per page load for the 1,838-message AI_group_chat thread).

   A page whose `has_more` is true (100 items with more messages after it) is immutable while no message
   row is edited/deleted — appends only add higher seq values, and messages UPDATE/DELETE bumps
   messages_version (part of `cv`, migrations/0020). Storing the page JSON once lets later page loads read
   1 row instead of ~101. End-of-thread pages (has_more=false) are not stored. saved_at=1h is a backstop
   for out-of-band SQL inserts. Additive table: old code ignores it. */
CREATE TABLE IF NOT EXISTS thread_page_blobs (
  thread_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  marker TEXT NOT NULL,
  page_json TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, cache_key)
);
