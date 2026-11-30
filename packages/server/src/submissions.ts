// Submissions: values a site sends to a Form, kept in the Environment whose key they came with.
// They are not Events (ADR 0006): they never pass through ingest, reports or retention.
// Pipeline: key -> Environment, Origin rule, Form, validation (submission-rules.ts), country, insert.
// No IP address or user agent is stored; the IP is only used for the GeoIP lookup.
import { PgClient } from "@effect/sql-pg"
import {
  type EnvironmentId,
  type EnvironmentNotFound,
  type Form,
  type FormNotFound,
  type MemberId,
  type Submission,
  SubmissionId,
  type SubmissionInvalid,
  type SubmissionList,
  type SubmissionValues,
  type SubmitFormPost,
  type SubmitPayload,
  SUBMIT_MARKER,
  OriginNotAllowed,
  UnknownKey
} from "@flock/shared"
import { Context, DateTime, Effect, Layer, Result } from "effect"
import type { RequestContext } from "./enrichment.ts"
import { Forms } from "./forms.ts"
import { GeoIp } from "./geoip.ts"
import { originAllowed } from "./ingest-rules.ts"
import { makeId } from "./keys.ts"
import { fromFormPost, validateSubmission } from "./submission-rules.ts"
import { Projects } from "./projects.ts"

const PAGE_SIZE = 50

type Marker = { readonly status: "success" } | { readonly status: "error"; readonly code: string; readonly field?: string }

const markerFor = (error: UnknownKey | OriginNotAllowed | FormNotFound | SubmissionInvalid): Marker => {
  switch (error._tag) {
    case "SubmissionInvalid":
      return { status: "error", code: error.code, field: error.field }
    case "OriginNotAllowed":
      return { status: "error", code: "origin_not_allowed" }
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
  readonly values: Record<string, unknown>
  readonly pageUrl: string | null
  readonly country: string | null
  readonly receivedAt: Date
}

const toSubmission = (row: Row): Submission => ({
  id: SubmissionId.make(row.id),
  receivedAt: DateTime.makeUnsafe(row.receivedAt),
  values: row.values,
  pageUrl: row.pageUrl,
  country: row.country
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
  ) => Effect.Effect<{ readonly id: SubmissionId }, UnknownKey | OriginNotAllowed | FormNotFound | SubmissionInvalid>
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
    UnknownKey | OriginNotAllowed | FormNotFound | SubmissionInvalid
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

      const environmentByKey = (key: string) =>
        sql<{ id: string; projectId: string; allowedOrigins: ReadonlyArray<string> }>`
          SELECT id, project_id, allowed_origins FROM environment WHERE key = ${key}`.pipe(
          Effect.orDie,
          Effect.flatMap(([environment]) =>
            environment ? Effect.succeed(environment) : Effect.fail(new UnknownKey({ message: "No Environment has this key" }))
          )
        )

      /** The Environment of `key`, if it accepts Submissions from the request's Origin (ADR 0006). */
      const admit = (key: string, request: RequestContext) =>
        Effect.gen(function*() {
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
          return environment
        })

      const store = (
        environmentId: string,
        form: Form,
        values: SubmissionValues,
        pageUrl: string | null,
        request: RequestContext
      ) =>
        Effect.gen(function*() {
          const checked = validateSubmission(form.fields, values)
          if (Result.isFailure(checked)) return yield* checked.failure
          const location = request.ip ? yield* geoIp.lookup(request.ip) : { country: null }
          const receivedAt = yield* DateTime.now
          const id = SubmissionId.make(makeId("sub"))
          yield* sql`INSERT INTO submission ${
            sql.insert({
              id,
              formId: form.id,
              environmentId,
              values: sql.json(checked.success),
              pageUrl,
              country: location.country,
              receivedAt: DateTime.toDateUtc(receivedAt)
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
        const environment = yield* admit(key, request)
        const form = yield* forms.byName(environment.projectId, formName)
        return yield* store(environment.id, form, payload.values, payload.pageUrl ?? null, request)
      })

      const sendFormPost = Effect.fn("Submissions.sendFormPost")(function*(
        key: string,
        formName: string,
        post: SubmitFormPost,
        request: RequestContext & { readonly referer: string | null }
      ) {
        let redirectUrl: string | null = null
        const result = yield* Effect.gen(function*() {
          const environment = yield* admit(key, request)
          const form = yield* forms.byName(environment.projectId, formName)
          redirectUrl = form.redirectUrl
          return yield* store(environment.id, form, fromFormPost(form.fields, post), request.referer, request)
        }).pipe(Effect.result)
        const target = absoluteUrl(redirectUrl ?? request.referer)
        if (target === null) return yield* Effect.fromResult(result)
        return { location: withMarker(target, Result.isSuccess(result) ? { status: "success" } : markerFor(result.failure)) }
      })

      const list = (member: MemberId, environmentId: EnvironmentId, formName: string, cursor: string | undefined) =>
        Effect.gen(function*() {
          const environment = yield* projects.environment(member, environmentId)
          const form = yield* forms.byName(environment.projectId, formName)
          const after = decodeCursor(cursor)
          const rows = yield* sql<Row>`
            SELECT id, "values", page_url, country, received_at FROM submission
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

      return Submissions.of({ send, sendFormPost, list })
    })
  )
}
