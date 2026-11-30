// Form visibility (spec #51, #56). Expand only: existing Forms stay private. Private fields live in
// `form.fields` (`private` on each field; a field stored without it is not private).
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE form ADD COLUMN visibility text NOT NULL DEFAULT 'private'`
})
