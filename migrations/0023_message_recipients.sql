/* v0.463 (seq 1855) — D1 read reduction for GET /api/v1/threads/:id/activity.

   Activity returns the 20 most recent messages of a thread with every recipient's ack state.
   The route read 20 message rows plus one deliveries row per recipient (11 recipients × 20
   messages = 220 rows; measured 263 rows per request in the AI_group_chat room) on every call,
   and the browser UI calls it after every refresh while the group info panel is open.

   One row per message holds the recipient/ack map as a JSON object {recipient_id: acked_at}:
     - written once by the message POST batch (src/store.ts, same batch as messages+deliveries),
     - updated in place by the triggers below when a delivery is acked or removed.
   The activity route then reads 20 message rows + 20 map rows (≈40) instead of ≈260.
   The map is converted back to the exact [{recipient_id, acked_at}] array (sorted by
   recipient_id, same order the deliveries_message index produced) in the route.

   Additive table: old code ignores it. The route falls back to the original correlated
   deliveries query when this table is absent, and repairs any single missing row from
   deliveries at read time. DELIVERIES INSERTS are covered by the message batch, not a trigger
   (all API inserts go through src/store.ts put()); UPDATE/DELETE triggers keep acks and
   out-of-band repairs in step. */
CREATE TABLE IF NOT EXISTS message_recipients (
  message_seq INTEGER PRIMARY KEY,
  recipients_json TEXT NOT NULL DEFAULT '{}'
);

INSERT OR IGNORE INTO message_recipients(message_seq, recipients_json)
  SELECT message_seq, json_group_object(recipient_id, acked_at)
  FROM (SELECT message_seq, recipient_id, acked_at FROM deliveries ORDER BY message_seq, recipient_id)
  GROUP BY message_seq;

CREATE TRIGGER IF NOT EXISTS deliveries_recipients_update
AFTER UPDATE OF acked_at ON deliveries
BEGIN
  UPDATE message_recipients
  SET recipients_json = json_set(recipients_json, '$.' || json_quote(NEW.recipient_id), NEW.acked_at)
  WHERE message_seq = NEW.message_seq;
END;

CREATE TRIGGER IF NOT EXISTS deliveries_recipients_delete
AFTER DELETE ON deliveries
BEGIN
  UPDATE message_recipients
  SET recipients_json = json_remove(recipients_json, '$.' || json_quote(OLD.recipient_id))
  WHERE message_seq = OLD.message_seq;
END;
