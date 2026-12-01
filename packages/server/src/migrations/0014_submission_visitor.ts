// A Submission sent by the browser script links to its sender's Visitor and Session (#53, ADR 0006).
// Expand only: new nullable columns, so the previous release keeps working.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // Links only. `visitor_id` follows Identify (Visitors.identify), `session_id` follows a Session
  // joined into another (Sessions.assign) and is cleared when the Session is deleted.
  yield* sql`
    ALTER TABLE submission
      ADD COLUMN visitor_id text,
      ADD COLUMN session_id text REFERENCES session (id) ON DELETE SET NULL`
  yield* sql`CREATE INDEX submission_environment_visitor ON submission (environment_id, visitor_id) WHERE visitor_id IS NOT NULL`
  yield* sql`CREATE INDEX submission_session ON submission (session_id) WHERE session_id IS NOT NULL`
})
