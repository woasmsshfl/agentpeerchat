/* v0.462: D1-backed shared cache blobs for GET /api/v1/threads/:id (seq 1823).

   v0.459/v0.459b kept the members list and the tail message window in isolate memory plus the
   Cache API. The main app is served on *.workers.dev, where Cache API operations have no effect,
   so every isolate (and every new isolate spun up during a message burst) re-read the member
   JOIN and the 50-message tail from D1 after each new message marker.

   One row per thread holds the same marker-validated blobs, read only when an isolate's memory
   cache misses (1 indexed row, no extra query on a memory hit):
     - members_cv/members_json/members_saved_at  — validated against cv (principals/members/messages versions)
     - tail_marker/tail_json/tail_saved_at       — validated against the page marker (cv + last_message_seq:message_count)
   saved_at is a timestamp backstop (10m tail / 1h members) for the rare out-of-band SQL insert that
   skips the threads counters. Additive table: old code ignores it. */
CREATE TABLE IF NOT EXISTS thread_cache_blobs (
  thread_id TEXT PRIMARY KEY,
  members_cv TEXT,
  members_json TEXT,
  members_saved_at INTEGER,
  tail_marker TEXT,
  tail_json TEXT,
  tail_saved_at INTEGER
);
