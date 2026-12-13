// Sessions: a run of one Visitor's Events with no gap over 30 minutes, assigned on the
// server as Events arrive.
import { PgClient } from "@effect/sql-pg"
import { Array as Arr, Context, DateTime, Effect, Layer } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { makeId } from "./keys.ts"
import type { VisitorId } from "./visitors.ts"

export const SESSION_TIMEOUT_MINUTES = 30

export interface SessionInput {
  readonly environmentId: string
  readonly visitorId: VisitorId
  /** The Event's timestamp. */
  readonly at: DateTime.Utc
  /**
   * A Session the Event belongs to whatever its time, as a `$engagement` belongs to its Pageview's
   * (ADR 0008): it is joined with the Sessions within 30 minutes of `at`, and no Session is started.
   */
  readonly within?: string | undefined
}

/** Where a stored Pageview is: its Visitor and Session. */
export interface PageviewPlace {
  readonly visitorId: VisitorId
  readonly sessionId: string
}

export interface SessionAssignment {
  readonly sessionId: string
  /** Sessions this Event joined into `sessionId`; they no longer exist. */
  readonly absorbed: ReadonlyArray<string>
}

export class Sessions extends Context.Service<Sessions, {
  /**
   * The Session an Event at `at` belongs to: the Visitor's Session with activity within
   * 30 minutes of `at` (either side, so a late Event still joins it), or a new one. A late
   * Event within 30 minutes of several Sessions joins them into the earliest, which then
   * spans them all; the others are deleted and returned as `absorbed`, for Ingest to move
   * their Events (stored, or assigned earlier in the same batch) to `sessionId`.
   */
  readonly assign: (input: SessionInput) => Effect.Effect<SessionAssignment, SqlError>
  /**
   * The Visitor and Session of the stored Pageview with this UUID, found through the day `event_uuid`
   * records for it; undefined if Flock never received it (or it predates that record).
   */
  readonly ofPageview: (input: { readonly environmentId: string; readonly pageviewId: string }) => Effect.Effect<PageviewPlace | undefined, SqlError>
  /** Deletes every Session in these Environments (with their Events, by Ingest). */
  readonly deleteAll: (environmentIds: ReadonlyArray<string>) => Effect.Effect<void, SqlError>
}>()("flock/Sessions") {
  static readonly layer = Layer.effect(
    Sessions,
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient

      const assign = Effect.fn("Sessions.assign")(function*(input: SessionInput) {
        const at = DateTime.toDateUtc(input.at)
        // One Visitor's Events are assigned one at a time, even across servers.
        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.environmentId}:${input.visitorId}`}, 0))`
        const [open, ...bridged] = yield* sql<{ id: string }>`
          SELECT id FROM session
          WHERE environment_id = ${input.environmentId} AND visitor_id = ${input.visitorId}
            AND ((last_seen_at >= ${at}::timestamptz - make_interval(mins => ${SESSION_TIMEOUT_MINUTES})
              AND started_at <= ${at}::timestamptz + make_interval(mins => ${SESSION_TIMEOUT_MINUTES}))
              ${input.within === undefined ? sql`` : sql`OR id = ${input.within}`})
          ORDER BY started_at, id`
        if (open) {
          const absorbed = bridged.map((session) => session.id)
          // The Sessions on either side of `at` are disjoint, so the earliest keeps its start.
          // Submissions linked to an absorbed Session move with it (deleting it would unlink them).
          if (Arr.isArrayNonEmpty(absorbed)) {
            yield* sql`UPDATE submission SET session_id = ${open.id} WHERE session_id IN ${sql.in(absorbed)}`
          }
          const [end] = Arr.isArrayNonEmpty(absorbed)
            ? yield* sql<{ lastSeenAt: Date }>`
              WITH gone AS (DELETE FROM session WHERE id IN ${sql.in(absorbed)} RETURNING last_seen_at)
              SELECT max(last_seen_at) AS last_seen_at FROM gone`
            : []
          yield* sql`
            UPDATE session
            SET started_at = least(started_at, ${at}), last_seen_at = greatest(last_seen_at, ${at}, ${end?.lastSeenAt ?? at})
            WHERE id = ${open.id}`
          return { sessionId: open.id, absorbed }
        }
        const id = makeId("ses")
        yield* sql`INSERT INTO session ${sql.insert({ id, environmentId: input.environmentId, visitorId: input.visitorId, startedAt: at, lastSeenAt: at })}`
        return { sessionId: id, absorbed: [] }
      }, (effect) => sql.withTransaction(effect))

      const ofPageview = Effect.fn("Sessions.ofPageview")(function*(input: { readonly environmentId: string; readonly pageviewId: string }) {
        const { environmentId, pageviewId } = input
        const [known] = yield* sql<{ ts: Date | null }>`
          SELECT ts FROM event_uuid WHERE environment_id = ${environmentId} AND uuid = ${pageviewId}`
        if (!known?.ts) return undefined
        // The Pageview's own timestamp picks its day partition.
        const [stored] = yield* sql<{ visitorId: VisitorId | null; sessionId: string | null }>`
          SELECT visitor_id, session_id FROM event
          WHERE environment_id = ${environmentId} AND ts = ${known.ts} AND uuid = ${pageviewId} AND name = '$pageview'`
        return stored?.visitorId && stored.sessionId ? { visitorId: stored.visitorId, sessionId: stored.sessionId } : undefined
      })

      const deleteAll = (environmentIds: ReadonlyArray<string>) =>
        environmentIds.length === 0
          ? Effect.void
          : sql`DELETE FROM session WHERE environment_id IN ${sql.in(environmentIds)}`.pipe(Effect.asVoid)

      return Sessions.of({ assign, ofPageview, deleteAll })
    })
  )
}
