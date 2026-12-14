// Stored Bot Events (spec #67, ADR 0009, #71): Ingest now drops a web page with no user agent, so the
// ones already stored go too, and `$device` is no longer stored as "undefined". Data only, so the
// previous release keeps working. It can't be undone. Datacenter Bots can't be found after the
// fact (IPs are never stored), so they stay.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // One transaction (and so one connection) for the temporary table, even when run on its own.
  yield* sql.withTransaction(cleanUp(sql))
})

const cleanUp = (sql: SqlClient.SqlClient) => Effect.gen(function*() {
  // A browser Event (its `$url` is a string) with neither a browser nor an OS came with no user
  // agent. Server-sent Events have no `$url` (or a null one) and stay.
  const fromBot = sql`jsonb_typeof(properties -> '$url') = 'string' AND NOT properties ? '$browser' AND NOT properties ? '$os'`
  // The Sessions they belong to, to delete or recompute once they are gone.
  yield* sql`
    CREATE TEMPORARY TABLE bot_session ON COMMIT DROP AS
    SELECT DISTINCT environment_id, session_id FROM event WHERE ${fromBot} AND session_id IS NOT NULL`
  yield* sql`DELETE FROM event WHERE ${fromBot}`
  // A Session with no Events left goes (a Submission linked to it is unlinked). One with Events
  // left spans them again, as `Sessions.assign` would have set it from its Events.
  yield* sql`
    DELETE FROM session s USING bot_session b
    WHERE s.id = b.session_id AND s.environment_id = b.environment_id
      AND NOT EXISTS (SELECT 1 FROM event e WHERE e.environment_id = b.environment_id AND e.session_id = b.session_id)`
  yield* sql`
    UPDATE session s SET started_at = t.started_at, last_seen_at = t.last_seen_at
    FROM (
      SELECT e.environment_id, e.session_id, min(e.ts) AS started_at, max(e.ts) AS last_seen_at
      FROM event e JOIN bot_session b USING (environment_id, session_id)
      GROUP BY e.environment_id, e.session_id
    ) t
    WHERE s.id = t.session_id AND s.environment_id = t.environment_id`
  // Bowser's name for a device it couldn't work out; the Devices report shows it as Unknown.
  yield* sql`UPDATE event SET properties = properties - '$device' WHERE properties @> '{"$device": "undefined"}'`
})
