// Submissions: values a site sends to a Form, kept in the Environment whose key they came with.
// They are not Events (ADR 0006): they never pass through ingest, reports or retention.
// Pipeline: key -> Environment, Origin rule, rate limit, bot filter, honeypot, Form, validation (submission-rules.ts), country,
// Visitor and Session (persistent Tracking mode only), insert. No Event is created.
// No IP address or user agent is stored: the IP is only used for the GeoIP lookup and the rate
// limit, the user agent only for the bot filter.
import { PgClient } from "@effect/sql-pg"
import {
  type EnvironmentId,
  type EnvironmentNotFound,
  type FormNotFound,
  HONEYPOT_FIELD,
  type MemberId,
  type Submission,
  SubmissionId,
  type SubmissionInvalid,
  type SubmissionList,
  type SubmitPayload,
  OriginNotAllowed,
  SUBMIT_RATE_LIMIT,
  TooManySubmissions,
  UnknownKey
} from "@flock/shared"
import { Clock, Context, DateTime, Effect, Layer, Result } from "effect"
import type { RequestContext } from "./enrichment.ts"
import { Forms } from "./forms.ts"
import { GeoIp } from "./geoip.ts"
import { isBot, originAllowed } from "./ingest-rules.ts"
import { makeId } from "./keys.ts"
import { validateSubmission } from "./submission-rules.ts"
import { Projects } from "./projects.ts"
import { makeRateLimit } from "./rate-limit.ts"
import { SESSION_TIMEOUT_MINUTES } from "./sessions.ts"
import { Visitors } from "./visitors.ts"

const PAGE_SIZE = 50

interface Row {
  readonly id: string
  readonly values: Record<string, unknown>
  readonly pageUrl: string | null
  readonly country: string | null
  readonly receivedAt: Date
  readonly visitorId: string | null
  readonly sessionId: string | null
}

const toSubmission = (row: Row): Submission => ({
  id: SubmissionId.make(row.id),
  receivedAt: DateTime.makeUnsafe(row.receivedAt),
  values: row.values,
  pageUrl: row.pageUrl,
  country: row.country,
  visitorId: row.visitorId,
  sessionId: row.sessionId
})

/** A page boundary: the last Submission's time and id. */
const encodeCursor = (row: Row) => Buffer.from(`${row.receivedAt.toISOString()}|${row.id}`).toString("base64url")
const decodeCursor = (cursor: string | undefined) => {
  if (cursor === undefined) return undefined
  const [at, id] = Buffer.from(cursor, "base64url").toString().split("|")
  const date = new Date(at ?? "")
  return id === undefined || Number.isNaN(date.getTime()) ? undefined : { at: date, id }
}

export class Submissions extends Context.Service<Submissions, {
  readonly send: (
    key: string,
    formName: string,
    payload: SubmitPayload,
    request: RequestContext
  ) => Effect.Effect<
    { readonly id: SubmissionId },
    UnknownKey | OriginNotAllowed | TooManySubmissions | FormNotFound | SubmissionInvalid
  >
  /** A Form's Submissions in one Environment, newest first. Any Member of the Project may look. */
  readonly list: (
    member: MemberId,
    environment: EnvironmentId,
    formName: string,
    cursor: string | undefined
  ) => Effect.Effect<SubmissionList, EnvironmentNotFound | FormNotFound>
}>()("flock/Submissions") {
  static readonly layer = Layer.effect(
    Submissions,
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const forms = yield* Forms
      const projects = yield* Projects
      const geoIp = yield* GeoIp
      const visitors = yield* Visitors
      // Per client IP and Environment. Requests without a known IP share one bucket.
      const rateLimit = makeRateLimit({ limit: SUBMIT_RATE_LIMIT, windowMs: 60_000 })

      const environmentByKey = (key: string) =>
        sql<{ id: string; projectId: string; allowedOrigins: ReadonlyArray<string>; trackingMode: string }>`
          SELECT e.id, e.project_id, e.allowed_origins, p.tracking_mode
          FROM environment e JOIN project p ON p.id = e.project_id
          WHERE e.key = ${key}`.pipe(
          Effect.orDie,
          Effect.flatMap(([environment]) =>
            environment ? Effect.succeed(environment) : Effect.fail(new UnknownKey({ message: "No Environment has this key" }))
          )
        )

      /**
       * The Visitor a persistent Visitor ID stands for, and their Session with activity in the last
       * 30 minutes, if any. Linked only: the Submission never starts or extends a Session.
       */
      const linkSender = (environmentId: string, projectId: string, distinctId: string, at: DateTime.Utc) =>
        Effect.gen(function*() {
          const visitorId = yield* visitors.persistent({ projectId, distinctId })
          const [session] = yield* sql<{ id: string }>`
            SELECT id FROM session
            WHERE environment_id = ${environmentId} AND visitor_id = ${visitorId}
              AND last_seen_at >= ${DateTime.toDateUtc(at)}::timestamptz - make_interval(mins => ${SESSION_TIMEOUT_MINUTES})
            ORDER BY last_seen_at DESC, id
            LIMIT 1`
          return { visitorId, sessionId: session?.id ?? null }
        }).pipe(Effect.orDie)

      /** The answer to a Submission that is dropped silently: a success with an ID nothing is stored under. */
      const dropped = () => ({ id: SubmissionId.make(makeId("sub")) })

      const filled = (honeypot: string | undefined) => honeypot !== undefined && honeypot.trim() !== ""

      const send = Effect.fn("Submissions.send")(function*(
        key: string,
        formName: string,
        payload: SubmitPayload,
        request: RequestContext
      ) {
        const environment = yield* environmentByKey(key)
        // Unlike Events, a missing Origin or an empty allowlist accepts nothing (ADR 0006).
        if (environment.allowedOrigins.length === 0) {
          return yield* new OriginNotAllowed({
            message: "This Environment has no allowed origins, so its Forms accept no Submissions. Add your site's origin to it."
          })
        }
        if (request.origin === null) {
          return yield* new OriginNotAllowed({ message: "A Submission must come from a web page: the request has no Origin." })
        }
        if (!originAllowed(request.origin, environment.allowedOrigins)) {
          return yield* new OriginNotAllowed({
            message: `This Environment doesn't accept Submissions from ${request.origin}. Add it to the Environment's allowed origins.`
          })
        }
        if (!rateLimit.take(`${environment.id} ${request.ip ?? ""}`, yield* Clock.currentTimeMillis)) {
          return yield* new TooManySubmissions({ message: "Too many Submissions from this address. Try again in a minute." })
        }
        // Bots are dropped silently, as with Events: they get what looks like a success.
        if (isBot(request.userAgent ?? undefined)) return dropped()
        if (filled(payload[HONEYPOT_FIELD])) return dropped()
        const form = yield* forms.byName(environment.projectId, formName)
        const values = validateSubmission(form.fields, payload.values)
        if (Result.isFailure(values)) return yield* values.failure
        const location = request.ip ? yield* geoIp.lookup(request.ip) : { country: null }
        const receivedAt = yield* DateTime.now
        const sender = payload.distinctId !== undefined && environment.trackingMode === "persistent"
          ? yield* linkSender(environment.id, environment.projectId, payload.distinctId, receivedAt)
          : { visitorId: null, sessionId: null }
        const id = SubmissionId.make(makeId("sub"))
        yield* sql`INSERT INTO submission ${
          sql.insert({
            id,
            formId: form.id,
            environmentId: environment.id,
            values: sql.json(values.success),
            pageUrl: payload.pageUrl ?? null,
            country: location.country,
            receivedAt: DateTime.toDateUtc(receivedAt),
            ...sender
          })
        }`.pipe(Effect.orDie)
        return { id }
      })

      const list = (member: MemberId, environmentId: EnvironmentId, formName: string, cursor: string | undefined) =>
        Effect.gen(function*() {
          const environment = yield* projects.environment(member, environmentId)
          const form = yield* forms.byName(environment.projectId, formName)
          const after = decodeCursor(cursor)
          const rows = yield* sql<Row>`
            SELECT id, "values", page_url, country, received_at, visitor_id, session_id FROM submission
            WHERE form_id = ${form.id} AND environment_id = ${environmentId}
              ${after === undefined ? sql`` : sql`AND (received_at, id) < (${after.at}, ${after.id})`}
            ORDER BY received_at DESC, id DESC
            LIMIT ${PAGE_SIZE + 1}`.pipe(Effect.orDie)
          const page = rows.slice(0, PAGE_SIZE)
          return {
            submissions: page.map(toSubmission),
            nextCursor: rows.length > PAGE_SIZE ? encodeCursor(page[page.length - 1]!) : null
          }
        })

      return Submissions.of({ send, list })
    })
  )
}
