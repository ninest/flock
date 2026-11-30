// A Form's redirect URL for plain HTML posts (#54). Expand only: a nullable column.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // Where a plain HTML <form> post lands afterwards; null sends it back to the Referer.
  yield* sql`ALTER TABLE form ADD COLUMN redirect_url text`
})
