// Forms and their Submissions (spec #51, ADR 0006). Expand only: new tables, so the previous release keeps working.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // A Form's definition is shared by every Environment of its Project. `fields` is the declared
  // fields in order: [{ name, type, required, maxLength }].
  yield* sql`
    CREATE TABLE form (
      id text PRIMARY KEY,
      project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
      name text NOT NULL,
      label text NOT NULL,
      fields jsonb NOT NULL,
      created_at timestamptz NOT NULL,
      UNIQUE (project_id, name)
    )`
  // A Submission belongs to the Environment whose key it was sent with. No IP address or user
  // agent is ever stored.
  yield* sql`
    CREATE TABLE submission (
      id text PRIMARY KEY,
      form_id text NOT NULL REFERENCES form (id) ON DELETE CASCADE,
      environment_id text NOT NULL REFERENCES environment (id) ON DELETE CASCADE,
      "values" jsonb NOT NULL,
      page_url text,
      country text,
      received_at timestamptz NOT NULL
    )`
  yield* sql`CREATE INDEX submission_form_environment_received ON submission (form_id, environment_id, received_at DESC, id DESC)`
})
