// Moderation on public Forms (spec #51, #57). Expand only: existing Forms hold new Submissions
// from now on, and existing Submissions stay visible, as the read API already showed them.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // 'hold' (the default) or 'show': the status a new Submission starts in.
  yield* sql`ALTER TABLE form ADD COLUMN moderation text NOT NULL DEFAULT 'hold'`
  // 'held', 'visible' or 'hidden'.
  yield* sql`ALTER TABLE submission ADD COLUMN status text NOT NULL DEFAULT 'visible'`
  // The pending badge counts held Submissions per Form and Environment.
  yield* sql`CREATE INDEX submission_held ON submission (form_id, environment_id) WHERE status = 'held'`
})
