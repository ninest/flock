// Submissions: values a site sends to a Form, kept in the Environment whose key they came with.
// They are not Events (ADR 0006): they never pass through ingest, reports or retention.
// Pipeline: key -> Environment, Origin rule, Form, validation (submission-rules.ts), country, insert.
// No IP address or user agent is stored; the IP is only used for the GeoIP lookup.
import { PgClient } from "@effect/sql-pg"
import {
  type EnvironmentId,
  type EnvironmentNotFound,
  type FormNotFound,
  type MemberId,
  type Submission,
  SubmissionId,
  type SubmissionInvalid,
  type SubmissionList,
  type SubmitPayload,
  OriginNotAllowed,
  UnknownKey
} from "@flock/shared"
import { Context, DateTime, Effect, Layer, Result } from "effect"
import type { RequestContext } from "./enrichment.ts"
import { Forms } from "./forms.ts"
import { GeoIp } from "./geoip.ts"
import { originAllowed } from "./ingest-rules.ts"
import { makeId } from "./keys.ts"
import { validateSubmission } from "./submission-rules.ts"
import { Projects } from "./projects.ts"

const PAGE_SIZE = 50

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
        const id = SubmissionId.make(makeId("sub"))
        yield* sql`INSERT INTO submission ${
          sql.insert({
            id,
            formId: form.id,
            environmentId: environment.id,
            values: sql.json(values.success),
            pageUrl: payload.pageUrl ?? null,
            country: location.country,
            receivedAt: DateTime.toDateUtc(receivedAt)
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

      return Submissions.of({ send, list })
    })
  )
}
