// The Bot tally (spec #67, ADR 0009). Expand only: a new table, so the previous release keeps working.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // A counter of Events dropped as Bots, never their content. `reason` is a BotReason; new reasons
  // need no migration.
  yield* sql`
    CREATE TABLE bot_tally (
      environment_id text NOT NULL REFERENCES environment (id) ON DELETE CASCADE,
      day date NOT NULL,
      reason text NOT NULL,
      events integer NOT NULL,
      PRIMARY KEY (environment_id, day, reason)
    )`
})
