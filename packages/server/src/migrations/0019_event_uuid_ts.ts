// Engaged time (spec #66, ADR 0008): a `$engagement` finds its Pageview by UUID, so `event_uuid`
// keeps each Event's timestamp, which picks the day partition to look in. Expand only: the
// previous release ignores the new column, and rows it writes keep a null `ts`.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE event_uuid ADD COLUMN ts timestamptz`
  // Pageviews already stored, so a page open across the upgrade still gets its Engaged time.
  yield* sql`
    UPDATE event_uuid u SET ts = e.ts
    FROM event e
    WHERE e.environment_id = u.environment_id AND e.uuid = u.uuid AND e.name = '$pageview'`
})
