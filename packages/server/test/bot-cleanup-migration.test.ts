// Migration 0021 on a database that already holds Bot Events (#71): the schema as of 0020, Events
// from web pages with no user agent (a `$url` but no `$browser` and no `$os`) and `$device` values
// of "undefined" in it, then 0021.
import { PgClient } from "@effect/sql-pg"
import { assert, layer } from "@effect/vitest"
import { Effect, Redacted } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient } from "effect/sql"
import { TestDatabase } from "./test-database.ts"

const before = [
  "0001_init",
  "0002_members",
  "0003_invites",
  "0004_project_members",
  "0005_visitors_sessions",
  "0006_ingest_rules",
  "0007_tracking_mode",
  "0008_event_session_index",
  "0009_annotations",
  "0010_annotation_environments",
  "0011_identified_visitors",
  "0012_display_names",
  "0013_forms",
  "0014_submission_visitor",
  "0015_form_visibility",
  "0016_form_redirect_url",
  "0017_moderation",
  "0018_guide_links",
  "0019_event_uuid_ts",
  "0020_bot_tally"
]

const chrome = { $browser: "Chrome", $os: "Windows", $device: "desktop", $country: "SG" }
const noUserAgent = { $device: "undefined", $country: "US" }

interface Row {
  readonly session: string
  readonly name: string
  readonly at: string
  readonly properties: Record<string, unknown>
}

/** Every Event, as `session name time properties`, in a fixed order. */
const events = (sql: SqlClient.SqlClient) =>
  sql<{ sessionId: string | null; name: string; ts: Date; properties: Record<string, unknown> }>`
    SELECT session_id, name, ts, properties FROM event ORDER BY environment_id, session_id, ts`.pipe(
    Effect.map((rows) => rows.map((row) => ({ session: row.sessionId ?? "-", name: row.name, at: row.ts.toISOString().slice(11, 16), properties: row.properties })))
  )

layer(TestDatabase.layer)("Bot cleanup migration", (it) => {
  it.effect("deletes Events from web pages with no user agent and their empty Sessions, recomputes the Sessions they leave, and removes \"undefined\" devices", () =>
    Effect.gen(function*() {
      // Columns are camelCase in TypeScript, as in the app's client.
      const sql = yield* PgClient.makeClient({
        url: Redacted.make(yield* TestDatabase),
        transformResultNames: (s) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
        transformQueryNames: (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
      })
      const migrate = (name: string) =>
        Effect.promise(() => import(`../src/migrations/${name}.ts`)).pipe(
          Effect.flatMap((module) => module.default as Effect.Effect<void, unknown, SqlClient.SqlClient>),
          Effect.provideService(SqlClient.SqlClient, sql)
        )
      for (const name of before) yield* migrate(name)
      yield* sql.unsafe(`CREATE TABLE event_p20261201 PARTITION OF event FOR VALUES FROM ('2026-12-01') TO ('2026-12-02')`)
      yield* sql.unsafe(`INSERT INTO project (id, name, time_zone) VALUES ('p1', 'One', 'UTC'), ('p2', 'Two', 'UTC')`)
      yield* sql.unsafe(`INSERT INTO environment (id, project_id, name, key) VALUES ('e1', 'p1', 'production', 'k1'), ('e2', 'p2', 'production', 'k2')`)
      yield* sql.unsafe(`INSERT INTO session (id, environment_id, visitor_id, started_at, last_seen_at) VALUES
        ('bot', 'e1', 'v1', '2026-12-01T09:00Z', '2026-12-01T09:01Z'),
        ('mixed', 'e1', 'v2', '2026-12-01T09:50Z', '2026-12-01T10:20Z'),
        ('server', 'e1', 'v3', '2026-12-01T11:00Z', '2026-12-01T11:00Z'),
        ('partial', 'e1', 'v4', '2026-12-01T12:00Z', '2026-12-01T12:05Z'),
        ('person', 'e2', 'v5', '2026-12-01T13:00Z', '2026-12-01T13:10Z')`)
      const insert = (environment: string, session: string, name: string, at: string, properties: Record<string, unknown>) =>
        sql`INSERT INTO event ${
          sql.insert({
            environmentId: environment,
            uuid: crypto.randomUUID(),
            name,
            ts: new Date(`2026-12-01T${at}Z`),
            receivedAt: new Date(`2026-12-01T${at}Z`),
            properties: sql.json(properties),
            visitorId: session === "bot" ? "v1" : "v",
            sessionId: session
          })
        }`
      // A Bot's Session: a Pageview and its Engaged time, both with no user agent.
      yield* insert("e1", "bot", "$pageview", "09:00", { $url: "https://a.test/", ...noUserAgent })
      yield* insert("e1", "bot", "$engagement", "09:01", { $url: "https://a.test/", $engaged_ms: 1000, ...noUserAgent })
      // A person's Pageview between two with no user agent: their first and last Pageviews go.
      yield* insert("e1", "mixed", "$pageview", "09:50", { $url: "https://a.test/bot-entry", ...noUserAgent })
      yield* insert("e1", "mixed", "$pageview", "10:00", { $url: "https://a.test/home", ...chrome })
      yield* insert("e1", "mixed", "$pageview", "10:20", { $url: "https://a.test/bot-exit", ...noUserAgent })
      // A server's Custom event: no `$url`, no user agent.
      yield* insert("e1", "server", "signup", "11:00", { plan: "pro" })
      // A server's Custom event whose `$url` is null isn't from a web page either.
      yield* insert("e1", "server", "invoiced", "11:00", { $url: null, plan: "pro" })
      // A browser or OS alone is enough to stay; "undefined" devices go, nothing else does.
      yield* insert("e1", "partial", "$pageview", "12:00", { $url: "https://a.test/os", $os: "Linux", $device: "undefined", $country: "US" })
      yield* insert("e1", "partial", "$pageview", "12:05", { $url: "https://a.test/browser", $browser: "curl", $device: "undefined" })
      // Another Project's person, with an "undefined" device.
      yield* insert("e2", "person", "$pageview", "13:00", { $url: "https://b.test/", $browser: "Firefox", $os: "Linux", $device: "undefined", $referrer: "https://x.test/" })
      yield* insert("e2", "person", "clicked", "13:10", { $url: "https://b.test/", button: "buy", $browser: "Firefox", $os: "Linux", $device: "desktop" })

      yield* migrate("0021_bot_cleanup")

      assert.deepStrictEqual<ReadonlyArray<Row>>(yield* events(sql), [
        { session: "mixed", name: "$pageview", at: "10:00", properties: { $url: "https://a.test/home", ...chrome } },
        { session: "partial", name: "$pageview", at: "12:00", properties: { $url: "https://a.test/os", $os: "Linux", $country: "US" } },
        { session: "partial", name: "$pageview", at: "12:05", properties: { $url: "https://a.test/browser", $browser: "curl" } },
        { session: "server", name: "signup", at: "11:00", properties: { plan: "pro" } },
        { session: "server", name: "invoiced", at: "11:00", properties: { $url: null, plan: "pro" } },
        { session: "person", name: "$pageview", at: "13:00", properties: { $url: "https://b.test/", $browser: "Firefox", $os: "Linux", $referrer: "https://x.test/" } },
        { session: "person", name: "clicked", at: "13:10", properties: { $url: "https://b.test/", button: "buy", $browser: "Firefox", $os: "Linux", $device: "desktop" } }
      ])

      // The Bot's Session is gone; the mixed one now spans only its person's Pageview.
      const sessions = yield* sql<{ id: string; startedAt: Date; lastSeenAt: Date }>`
        SELECT id, started_at, last_seen_at FROM session ORDER BY id`
      assert.deepStrictEqual(
        sessions.map((row) => `${row.id} ${row.startedAt.toISOString().slice(11, 16)}-${row.lastSeenAt.toISOString().slice(11, 16)}`),
        ["mixed 10:00-10:00", "partial 12:00-12:05", "person 13:00-13:10", "server 11:00-11:00"]
      )

      // Session-level numbers, as reports read them from a Session's Events: the mixed Session is
      // now a Bounce that enters and exits on its person's page.
      const summaries = yield* sql<{ sessionId: string; bounce: boolean; entry: string | null; exit: string | null }>`
        SELECT session_id,
               count(*) FILTER (WHERE name = '$pageview') = 1 AND count(*) FILTER (WHERE name NOT LIKE '$%') = 0 AS bounce,
               (array_agg(properties ->> '$url' ORDER BY ts) FILTER (WHERE name = '$pageview'))[1] AS entry,
               (array_agg(properties ->> '$url' ORDER BY ts DESC) FILTER (WHERE name = '$pageview'))[1] AS exit
        FROM event GROUP BY session_id ORDER BY session_id`
      assert.deepStrictEqual(summaries.map((row) => `${row.sessionId} ${row.bounce ? "bounce" : "-"} ${row.entry} ${row.exit}`), [
        "mixed bounce https://a.test/home https://a.test/home",
        "partial - https://a.test/os https://a.test/browser",
        "person - https://b.test/ https://b.test/",
        "server - null null"
      ])
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)))
})
