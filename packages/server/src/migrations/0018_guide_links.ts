// Guide links (spec #61). Expand only: a new table, so the previous release keeps working.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // One row per link, kept after it expires or is revoked so Settings can say when the last one
  // ended. The token is stored as is, since a live link is handed out again on every copy.
  yield* sql`
    CREATE TABLE guide_link (
      token text PRIMARY KEY,
      project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
      created_by text REFERENCES member (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz
    )`
  yield* sql`CREATE INDEX guide_link_project_created ON guide_link (project_id, created_at)`
})
