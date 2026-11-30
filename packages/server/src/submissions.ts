// Submissions: values a site sends to a Form, kept in the Environment whose key they came with.
// They are not Events (ADR 0006): they never pass through ingest, reports or retention.
// Moderation: a Submission starts held or visible by its Form's Moderation; only visible ones are
// read through the public read API.
// Pipeline: key -> Environment, Origin rule, rate limit (admit), bot filter and honeypot (unwanted), Form,
// validation (submission-rules.ts; plain HTML posts converted by fromFormPost first), country,
// Visitor and Session (persistent Tracking mode only), insert. No Event is created.
// No IP address or user agent is stored: the IP is only used for the GeoIP lookup and the rate
// limit, the user agent only for the bot filter.
import { PgClient } from "@effect/sql-pg"
import {
  currentFields,
  type EnvironmentId,
  type EnvironmentNotFound,
  type Form,
  FormNotFound,
  type FormVisibility,
  HONEYPOT_FIELD,
  type MemberId,
  type Moderate,
  type PendingCounts,
  type ProjectId,
  ProjectOwnerRequired,
  PUBLIC_PAGE_SIZE,
  type PublicSubmissionList,
  type Submission,
  SubmissionId,
  type SubmissionInvalid,
  type SubmissionCounts,
  type SubmissionList,
  type SubmissionStatus,
  type SubmissionValues,
  type SubmitFormPost,
  SubmissionFilterInvalid,
  type SubmitPayload,
  SUBMIT_MARKER,
  OriginNotAllowed,
  SUBMIT_RATE_LIMIT,
  TooManySubmissions,
  UnknownKey
} from "@flock/shared"
import { Clock, Context, DateTime, Effect, Layer, Result } from "effect"
import type { Fragment } from "effect/sql/Statement"
import { toCsv } from "./csv.ts"
import type { RequestContext } from "./enrichment.ts"
import { Forms } from "./forms.ts"
import { GeoIp } from "./geoip.ts"
import { isBot, originAllowed } from "./ingest-rules.ts"
import { makeId } from "./keys.ts"
import { fromFormPost, validateSubmission } from "./submission-rules.ts"
import { Projects } from "./projects.ts"
import { makeRateLimit } from "./rate-limit.ts"
import { SESSION_TIMEOUT_MINUTES } from "./sessions.ts"
import { Visitors } from "./visitors.ts"

const PAGE_SIZE = 50

const PUBLIC: FormVisibility = "public"
const VISIBLE: SubmissionStatus = "visible"

/** The Environment a key belongs to, as Submissions need it. */
interface Environment {
  readonly id: string
  readonly projectId: ProjectId
  readonly allowedOrigins: ReadonlyArray<string>
  readonly trackingMode: string
}

type Marker = { readonly status: "success" } | { readonly status: "error"; readonly code: string; readonly field?: string }

const markerFor = (error: UnknownKey | OriginNotAllowed | TooManySubmissions | FormNotFound | SubmissionInvalid): Marker => {
  switch (error._tag) {
    case "SubmissionInvalid":
      return { status: "error", code: error.code, field: error.field }
    case "OriginNotAllowed":
      return { status: "error", code: "origin_not_allowed" }
    case "TooManySubmissions":
      return { status: "error", code: "too_many_submissions" }
    case "UnknownKey":
      return { status: "error", code: "unknown_key" }
    case "FormNotFound":
      return { status: "error", code: "form_not_found" }
  }
}

const absoluteUrl = (url: string | null) => {
  if (url === null) return null
  try {
    return new URL(url)
  } catch {
    return null
  }
}

/** `url` with SUBMIT_MARKER's query parameters set from `marker`, replacing any already there. */
const withMarker = (target: URL, marker: Marker) => {
  for (const name of Object.values(SUBMIT_MARKER)) target.searchParams.delete(name)
  target.searchParams.set(SUBMIT_MARKER.status, marker.status)
  if (marker.status === "error") {
    target.searchParams.set(SUBMIT_MARKER.code, marker.code)
    if (marker.field !== undefined) target.searchParams.set(SUBMIT_MARKER.field, marker.field)
  }
  return target.toString()
}

interface Row {
  readonly id: string
  /** JSON text: read as jsonb, the client would camel-case field names such as `post_id`. */
  readonly values: string
  readonly status: SubmissionStatus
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
  status: row.status,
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

/** Which of a Form's Submissions Members list: a page, optionally in one status or matching a search. */
export interface SubmissionQuery {
  readonly cursor?: string | undefined
  readonly status?: SubmissionStatus | undefined
  /** Part of any field value, removed fields included, ignoring case. */
  readonly search?: string | undefined
}

/** What a site asks the read API for. `filters` is every query parameter not starting with `_`. */
export interface PublicQuery {
  readonly cursor: string | undefined
  readonly limit: number | undefined
  readonly filters: Readonly<Record<string, string | ReadonlyArray<string>>>
}

/** The fields anyone may read on a public Form. */
const publicFields = (form: Form) => currentFields(form.fields).filter((field) => !field.private)

/** Keeps only the values of `fields`. */
const pick = (values: Record<string, unknown>, fields: ReadonlyArray<{ readonly name: string }>) =>
  Object.fromEntries(fields.filter((field) => field.name in values).map((field) => [field.name, values[field.name]]))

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
  /**
   * A plain HTML `<form>` post: its strings converted to the fields' types, the Referer as its
   * page. Gives the URL to redirect to, with SUBMIT_MARKER added: the Form's redirect URL, or
   * else the Referer. With neither to send the visitor back to, it answers as `send` does.
   */
  readonly sendFormPost: (
    key: string,
    formName: string,
    post: SubmitFormPost,
    request: RequestContext & { readonly referer: string | null }
  ) => Effect.Effect<
    { readonly location: string } | { readonly id: SubmissionId },
    UnknownKey | OriginNotAllowed | TooManySubmissions | FormNotFound | SubmissionInvalid
  >
  /**
   * A public Form's visible Submissions in the key's Environment, newest first, without Private
   * fields. Anyone may look. A private Form is FormNotFound, like a missing one.
   */
  readonly read: (
    key: string,
    formName: string,
    query: PublicQuery
  ) => Effect.Effect<PublicSubmissionList, UnknownKey | FormNotFound | SubmissionFilterInvalid>
  /**
   * A Form's Submissions in one Environment, newest first, optionally only those in one status
   * or with a field value containing `search`.
   * Any Member of the Project may look.
   */
  readonly list: (
    member: MemberId,
    environment: EnvironmentId,
    formName: string,
    query: SubmissionQuery
  ) => Effect.Effect<SubmissionList, EnvironmentNotFound | FormNotFound>
  /**
   * Every Submission of a Form in one Environment as CSV, oldest first, with every field (removed
   * ones too). Any Member of the Project may export. `filename` names the download.
   */
  readonly exportCsv: (
    member: MemberId,
    environment: EnvironmentId,
    formName: string
  ) => Effect.Effect<{ readonly filename: string; readonly csv: string }, EnvironmentNotFound | FormNotFound>
  /** Approves, hides, unhides or deletes Submissions of a Form in one Environment. Owners only. */
  readonly moderate: (
    member: MemberId,
    environment: EnvironmentId,
    formName: string,
    moderate: Moderate
  ) => Effect.Effect<{ readonly changed: number }, EnvironmentNotFound | ProjectOwnerRequired | FormNotFound>
  /** Submissions per Form in one Environment, whatever their status. Any Member of the Project may look. */
  readonly counts: (member: MemberId, environment: EnvironmentId) => Effect.Effect<SubmissionCounts, EnvironmentNotFound>
  /** Held Submissions per public Form in one Environment. Any Member of the Project may look. */
  readonly pending: (member: MemberId, environment: EnvironmentId) => Effect.Effect<PendingCounts, EnvironmentNotFound>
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
        sql<Environment>`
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
      const pretendAccepted = () => ({ id: SubmissionId.make(makeId("sub")) })

      /**
       * A Submission to drop silently: from a bot user agent (as with Events), or with the honeypot
       * field filled in. The sender gets what looks like a success.
       */
      const unwanted = (request: RequestContext, honeypot: string | undefined) =>
        isBot(request.userAgent ?? undefined) || (honeypot !== undefined && honeypot.trim() !== "")

      /**
       * Succeeds if `environment` accepts Submissions from the request's Origin (ADR 0006) and the
       * request's IP hasn't sent it more than SUBMIT_RATE_LIMIT this minute.
       */
      const admit = (environment: Environment, request: RequestContext) =>
        Effect.gen(function*() {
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
        })

      /** Validates `values` and keeps them, linked to the sender when the script sent a persistent Visitor ID. */
      const store = (
        environment: Environment,
        form: Form,
        values: SubmissionValues,
        pageUrl: string | null,
        distinctId: string | undefined,
        request: RequestContext
      ) =>
        Effect.gen(function*() {
          const checked = validateSubmission(currentFields(form.fields), values)
          if (Result.isFailure(checked)) return yield* checked.failure
          const location = request.ip ? yield* geoIp.lookup(request.ip) : { country: null }
          const receivedAt = yield* DateTime.now
          const sender = distinctId !== undefined && environment.trackingMode === "persistent"
            ? yield* linkSender(environment.id, environment.projectId, distinctId, receivedAt)
            : { visitorId: null, sessionId: null }
          const id = SubmissionId.make(makeId("sub"))
          // Held or shown by the Form's Moderation, whatever its visibility: a private Form made
          // public later doesn't publish what was sent to it while it held Submissions.
          const status: SubmissionStatus = form.moderation === "show" ? "visible" : "held"
          yield* sql`INSERT INTO submission ${
            sql.insert({
              id,
              formId: form.id,
              environmentId: environment.id,
              values: sql.json(checked.success),
              status,
              pageUrl,
              country: location.country,
              receivedAt: DateTime.toDateUtc(receivedAt),
              ...sender
            })
          }`.pipe(Effect.orDie)
          return { id }
        })

      const send = Effect.fn("Submissions.send")(function*(
        key: string,
        formName: string,
        payload: SubmitPayload,
        request: RequestContext
      ) {
        const environment = yield* environmentByKey(key)
        yield* admit(environment, request)
        if (unwanted(request, payload[HONEYPOT_FIELD])) return pretendAccepted()
        const form = yield* forms.byName(environment.projectId, formName)
        return yield* store(environment, form, payload.values, payload.pageUrl ?? null, payload.distinctId, request)
      })

      const sendFormPost = Effect.fn("Submissions.sendFormPost")(function*(
        key: string,
        formName: string,
        post: SubmitFormPost,
        request: RequestContext & { readonly referer: string | null }
      ) {
        let redirectUrl: string | null = null
        const result = yield* Effect.gen(function*() {
          const environment = yield* environmentByKey(key)
          // Looked up before admitting, so a refused post also goes to the Form's redirect URL;
          // an unknown Form is still reported after the Origin and rate limit, as `send` does.
          const found = yield* forms.byName(environment.projectId, formName).pipe(Effect.result)
          if (Result.isSuccess(found)) redirectUrl = found.success.redirectUrl
          yield* admit(environment, request)
          const form = yield* Effect.fromResult(found)
          if (unwanted(request, post[HONEYPOT_FIELD])) return pretendAccepted()
          return yield* store(environment, form, fromFormPost(currentFields(form.fields), post), request.referer, undefined, request)
        }).pipe(Effect.result)
        const target = absoluteUrl(redirectUrl ?? request.referer)
        if (target === null) return yield* Effect.fromResult(result)
        return { location: withMarker(target, Result.isSuccess(result) ? { status: "success" } : markerFor(result.failure)) }
      })

      /** Every column of a Submission, as `Row` reads it. */
      const columns = sql`id, "values"::text AS "values", status, page_url, country, received_at, visitor_id, session_id`

      /**
       * A page of `limit` Submissions matching `where`, newest first, after `cursor`, and the cursor
       * of the page after it, if any.
       */
      const newestFirst = (where: Fragment, cursor: string | undefined, limit: number) =>
        Effect.gen(function*() {
          const after = decodeCursor(cursor)
          const rows = yield* sql<Row>`
            SELECT ${columns} FROM submission
            WHERE ${where}
              ${after === undefined ? sql`` : sql`AND (received_at, id) < (${after.at}, ${after.id})`}
            ORDER BY received_at DESC, id DESC
            LIMIT ${limit + 1}`.pipe(Effect.orDie)
          const page = rows.slice(0, limit)
          return { rows: page, nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null }
        })

      /** Submissions with a field value containing `term`, ignoring case; LIKE wildcards are literal. */
      const matching = (term: string | undefined) => {
        if (term === undefined || term.trim() === "") return sql``
        const pattern = `%${term.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`
        return sql`AND EXISTS (SELECT 1 FROM jsonb_each_text("values") AS v WHERE v.value ILIKE ${pattern})`
      }

      const list = Effect.fn("Submissions.list")(function*(
        member: MemberId,
        environmentId: EnvironmentId,
        formName: string,
        query: SubmissionQuery
      ) {
        const environment = yield* projects.environment(member, environmentId)
        const form = yield* forms.byName(environment.projectId, formName)
        const { rows, nextCursor } = yield* newestFirst(
          sql`form_id = ${form.id} AND environment_id = ${environmentId}
            ${query.status === undefined ? sql`` : sql`AND status = ${query.status}`}
            ${matching(query.search)}`,
          query.cursor,
          PAGE_SIZE
        )
        return { submissions: rows.map(toSubmission), nextCursor }
      })

      const exportCsv = Effect.fn("Submissions.exportCsv")(function*(member: MemberId, environmentId: EnvironmentId, formName: string) {
        const environment = yield* projects.environment(member, environmentId)
        const form = yield* forms.byName(environment.projectId, formName)
        const rows = yield* sql<Row>`
          SELECT ${columns} FROM submission
          WHERE form_id = ${form.id} AND environment_id = ${environmentId}
          ORDER BY received_at, id`.pipe(Effect.orDie)
        const header = [...form.fields.map((field) => field.name), "_received_at", "_page_url", "_country", "_status"]
        const csv = toCsv(
          header,
          rows.map((row) => {
            const values = JSON.parse(row.values) as Record<string, unknown>
            return [...form.fields.map((field) => values[field.name]), row.receivedAt.toISOString(), row.pageUrl, row.country, row.status]
          })
        )
        return { filename: `${form.name}-${environment.name}.csv`, csv }
      })

      /** Which status each action moves Submissions from, and to. */
      const transitions = {
        approve: { from: ["held"], to: "visible" },
        hide: { from: ["held", "visible"], to: "hidden" },
        unhide: { from: ["hidden"], to: "visible" }
      } as const satisfies Record<
        Exclude<Moderate["action"], "delete">,
        { readonly from: ReadonlyArray<SubmissionStatus>; readonly to: SubmissionStatus }
      >

      const moderate = Effect.fn("Submissions.moderate")(function*(
        member: MemberId,
        environmentId: EnvironmentId,
        formName: string,
        { action, ids }: Moderate
      ) {
        const environment = yield* projects.environment(member, environmentId)
        if (environment.role !== "owner") {
          return yield* new ProjectOwnerRequired({ message: "Only a Project owner can moderate Submissions" })
        }
        const form = yield* forms.byName(environment.projectId, formName)
        const targets = sql`form_id = ${form.id} AND environment_id = ${environmentId} AND id IN ${sql.in(ids)}`
        const rows = action === "delete"
          ? yield* sql<{ id: string }>`DELETE FROM submission WHERE ${targets} RETURNING id`.pipe(Effect.orDie)
          : yield* sql<{ id: string }>`
              UPDATE submission SET status = ${transitions[action].to}
              WHERE ${targets} AND status IN ${sql.in(transitions[action].from)}
              RETURNING id`.pipe(Effect.orDie)
        return { changed: rows.length }
      })

      const pending = Effect.fn("Submissions.pending")(function*(member: MemberId, environmentId: EnvironmentId) {
        const environment = yield* projects.environment(member, environmentId)
        // 'held' stays a literal so the planner can use the partial index submission_held.
        const rows = yield* sql<{ name: string; held: number }>`
          SELECT f.name, (
            SELECT count(*)::int FROM submission s
            WHERE s.form_id = f.id AND s.environment_id = ${environmentId} AND s.status = 'held'
          ) AS held
          FROM form f
          WHERE f.project_id = ${environment.projectId} AND f.visibility = ${PUBLIC}
          ORDER BY f.name`.pipe(Effect.orDie)
        return Object.fromEntries(rows.map((row) => [row.name, row.held]))
      })

      const counts = Effect.fn("Submissions.counts")(function*(member: MemberId, environmentId: EnvironmentId) {
        const environment = yield* projects.environment(member, environmentId)
        const rows = yield* sql<{ name: string; submissions: number }>`
          SELECT f.name, (
            SELECT count(*)::int FROM submission s WHERE s.form_id = f.id AND s.environment_id = ${environmentId}
          ) AS submissions
          FROM form f
          WHERE f.project_id = ${environment.projectId}
          ORDER BY f.name`.pipe(Effect.orDie)
        return Object.fromEntries(rows.map((row) => [row.name, row.submissions]))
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
        if (form.visibility !== PUBLIC) return yield* new FormNotFound({ name: formName })
        const filters = yield* filterConditions(form, query.filters)
        const { rows, nextCursor } = yield* newestFirst(
          sql`form_id = ${form.id} AND environment_id = ${environment.id} AND status = ${VISIBLE}
            ${filters.length === 0 ? sql`` : sql`AND ${sql.and(filters)}`}`,
          query.cursor,
          query.limit ?? PUBLIC_PAGE_SIZE.default
        )
        const fields = publicFields(form)
        return {
          submissions: rows.map((row) => ({
            id: SubmissionId.make(row.id),
            receivedAt: DateTime.makeUnsafe(row.receivedAt),
            values: pick(JSON.parse(row.values), fields)
          })),
          nextCursor
        }
      })

      return Submissions.of({ send, sendFormPost, read, list, exportCsv, moderate, counts, pending })
    })
  )
}
