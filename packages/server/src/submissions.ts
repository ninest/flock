// Submissions: values a site sends to a Form, kept in the Environment whose key they came with.
// They are not Events (ADR 0006): they never pass through ingest, reports or retention.
// Pipeline: key -> Environment, Origin rule, Form, validation (submission-rules.ts), country,
// Visitor and Session (persistent Tracking mode only), insert. No Event is created.
// No IP address or user agent is stored; the IP is only used for the GeoIP lookup.
import { PgClient } from "@effect/sql-pg"
import {
  type EnvironmentId,
  type EnvironmentNotFound,
  type Form,
  FormNotFound,
  type MemberId,
  PUBLIC_PAGE_SIZE,
  type PublicSubmissionList,
  type Submission,
  SubmissionId,
  type SubmissionInvalid,
  type SubmissionList,
  SubmissionFilterInvalid,
  type SubmitPayload,
  OriginNotAllowed,
  UnknownKey
} from "@flock/shared"
import { Context, DateTime, Effect, Layer, Result } from "effect"
import type { Fragment } from "effect/sql/Statement"
import type { RequestContext } from "./enrichment.ts"
import { Forms } from "./forms.ts"
import { GeoIp } from "./geoip.ts"
import { originAllowed } from "./ingest-rules.ts"
import { makeId } from "./keys.ts"
import { validateSubmission } from "./submission-rules.ts"
import { Projects } from "./projects.ts"
import { SESSION_TIMEOUT_MINUTES } from "./sessions.ts"
import { Visitors } from "./visitors.ts"

const PAGE_SIZE = 50

interface Row {
  readonly id: string
  /** JSON text: read as jsonb, the client would camel-case field names such as `post_id`. */
  readonly values: string
  readonly pageUrl: string | null
  readonly country: string | null
  readonly receivedAt: Date
  readonly visitorId: string | null
  readonly sessionId: string | null
}

const toSubmission = (row: Row): Submission => ({
  id: SubmissionId.make(row.id),
  receivedAt: DateTime.makeUnsafe(row.receivedAt),
  values: JSON.parse(row.values),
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

/** What a site asks the read API for. `filters` is every query parameter not starting with `_`. */
export interface PublicQuery {
  readonly cursor: string | undefined
  readonly limit: number | undefined
  readonly filters: Readonly<Record<string, string | ReadonlyArray<string>>>
}

/** The fields anyone may read on a public Form. */
const publicFields = (form: Form) => form.fields.filter((field) => !field.private)

/** Keeps only the values of `fields`. */
const pick = (values: Record<string, unknown>, fields: ReadonlyArray<{ readonly name: string }>) =>
  Object.fromEntries(fields.filter((field) => field.name in values).map((field) => [field.name, values[field.name]]))

export class Submissions extends Context.Service<Submissions, {
  readonly send: (
    key: string,
    formName: string,
    payload: SubmitPayload,
    request: RequestContext
  ) => Effect.Effect<{ readonly id: SubmissionId }, UnknownKey | OriginNotAllowed | FormNotFound | SubmissionInvalid>
  /**
   * A public Form's visible Submissions in the key's Environment, newest first, without Private
   * fields. Anyone may look. A private Form is FormNotFound, like a missing one.
   */
  readonly read: (
    key: string,
    formName: string,
    query: PublicQuery
  ) => Effect.Effect<PublicSubmissionList, UnknownKey | FormNotFound | SubmissionFilterInvalid>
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
            SELECT id, "values"::text AS "values", page_url, country, received_at, visitor_id, session_id FROM submission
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

      /** One `field = value` condition per filter, on public non-JSON fields only. */
      const filterConditions = (form: Form, filters: PublicQuery["filters"]) =>
        Effect.gen(function*() {
          const fields = new Map(publicFields(form).map((field) => [field.name, field]))
          const conditions: Array<Fragment> = []
          for (const [name, given] of Object.entries(filters)) {
            const invalid = (message: string) => new SubmissionFilterInvalid({ field: name, message })
            const field = fields.get(name)
            if (field === undefined) return yield* invalid(`The Form has no public field "${name}" to filter on`)
            if (field.type === "json") return yield* invalid(`"${name}" is a JSON field, which can't be filtered on`)
            if (typeof given !== "string") return yield* invalid(`"${name}" is given more than once`)
            let value: unknown = given
            if (field.type === "number") {
              value = given.trim() === "" ? Number.NaN : Number(given)
              if (!Number.isFinite(value)) return yield* invalid(`"${name}" is a number field`)
            } else if (field.type === "checkbox") {
              if (given !== "true" && given !== "false") return yield* invalid(`"${name}" is a checkbox field: filter on true or false`)
              value = given === "true"
            }
            // An unchecked checkbox may be stored as false or left out.
            const stored = field.type === "checkbox" ? sql`COALESCE("values" -> ${name}, 'false'::jsonb)` : sql`"values" -> ${name}`
            conditions.push(sql`${stored} = ${JSON.stringify(value)}::jsonb`)
          }
          return conditions
        })

      const read = Effect.fn("Submissions.read")(function*(key: string, formName: string, query: PublicQuery) {
        const environment = yield* environmentByKey(key)
        const form = yield* forms.byName(environment.projectId, formName)
        if (form.visibility !== "public") return yield* new FormNotFound({ name: formName })
        const filters = yield* filterConditions(form, query.filters)
        const after = decodeCursor(query.cursor)
        const limit = query.limit ?? PUBLIC_PAGE_SIZE.default
        const rows = yield* sql<Row>`
          SELECT id, "values"::text AS "values", page_url, country, received_at FROM submission
          WHERE form_id = ${form.id} AND environment_id = ${environment.id}
            ${after === undefined ? sql`` : sql`AND (received_at, id) < (${after.at}, ${after.id})`}
            ${filters.length === 0 ? sql`` : sql`AND ${sql.and(filters)}`}
          ORDER BY received_at DESC, id DESC
          LIMIT ${limit + 1}`.pipe(Effect.orDie)
        const page = rows.slice(0, limit)
        const fields = publicFields(form)
        return {
          submissions: page.map((row) => ({
            id: SubmissionId.make(row.id),
            receivedAt: DateTime.makeUnsafe(row.receivedAt),
            values: pick(JSON.parse(row.values), fields)
          })),
          nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null
        }
      })

      return Submissions.of({ send, read, list })
    })
  )
}
