// Guide links (GLOSSARY.md, ADR 0007): secret addresses for a Project guide. A link is live while
// it isn't revoked and the clock is before its expiry, 24 hours after it was made. A Project has at
// most one live link; expired and revoked rows are kept so Settings can say how the last one ended.
import { PgClient } from "@effect/sql-pg"
import {
  GUIDE_LINK_LIFETIME_HOURS,
  type GuideLink,
  type GuideLinkState,
  type MemberId,
  PRODUCTION,
  type ProjectId,
  type ProjectNotFound,
  type ProjectOwnerRequired,
  type TrackingMode
} from "@flock/shared"
import { Context, DateTime, Duration, Effect, Layer, Option } from "effect"
import { Forms } from "./forms.ts"
import type { GuideProject } from "./guide.ts"
import { Projects } from "./projects.ts"

/** A random, URL-safe token of 192 bits. */
const makeToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")

/** The Guide link's address on the Instance at `baseUrl`. */
const linkUrl = (baseUrl: string, token: string) => `${baseUrl}/docs/${token}`

interface LinkRow {
  readonly token: string
  readonly expiresAt: Date
  readonly revokedAt: Date | null
}

interface GuideRow {
  readonly projectId: ProjectId
  readonly projectName: string
  readonly trackingMode: TrackingMode
  readonly environmentName: string | null
  readonly key: string | null
  readonly allowedOrigins: ReadonlyArray<string> | null
}

export class GuideLinks extends Context.Service<GuideLinks, {
  /** Whether the Project has a live link, and if not, how the last one ended. Owners only. */
  readonly state: (member: MemberId, project: ProjectId, baseUrl: string) => Effect.Effect<GuideLinkState, ProjectNotFound | ProjectOwnerRequired>
  /** The live link, or a new one if none is live. Owners only. */
  readonly getOrCreate: (member: MemberId, project: ProjectId, baseUrl: string) => Effect.Effect<GuideLink, ProjectNotFound | ProjectOwnerRequired>
  /** Revokes the live link at the clock's now; does nothing when none is live. Owners only. */
  readonly revoke: (member: MemberId, project: ProjectId) => Effect.Effect<void, ProjectNotFound | ProjectOwnerRequired>
  /** The Project a live link's token is for, with its Environments and Forms, read fresh from the database; none if the token is unknown, expired or revoked. */
  readonly guide: (token: string) => Effect.Effect<Option.Option<GuideProject>>
}>()("flock/GuideLinks") {
  static readonly layer = Layer.effect(
    GuideLinks,
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const projects = yield* Projects
      const forms = yield* Forms

      const toLink = (baseUrl: string, row: LinkRow): GuideLink => ({
        url: linkUrl(baseUrl, row.token),
        expiresAt: DateTime.fromDateUnsafe(row.expiresAt)
      })

      /** The Project's live link at `now`, if any. */
      const liveLink = (project: ProjectId, now: DateTime.Utc) =>
        sql<LinkRow>`
          SELECT token, expires_at, revoked_at FROM guide_link
          WHERE project_id = ${project} AND revoked_at IS NULL AND expires_at > ${DateTime.toDateUtc(now)}
          ORDER BY created_at DESC LIMIT 1`.pipe(Effect.map((rows) => Option.fromNullishOr(rows[0])))

      return GuideLinks.of({
        state: (member, project, baseUrl) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const now = yield* DateTime.now
            const [last] = yield* sql<LinkRow>`
              SELECT token, expires_at, revoked_at FROM guide_link
              WHERE project_id = ${project} ORDER BY created_at DESC LIMIT 1`.pipe(Effect.orDie)
            if (last === undefined) return { live: null, lastExpiredAt: null, lastRevokedAt: null }
            if (last.revokedAt !== null) {
              return { live: null, lastExpiredAt: null, lastRevokedAt: DateTime.fromDateUnsafe(last.revokedAt) }
            }
            const expiresAt = DateTime.fromDateUnsafe(last.expiresAt)
            if (DateTime.isGreaterThan(expiresAt, now)) return { live: toLink(baseUrl, last) }
            return { live: null, lastExpiredAt: expiresAt, lastRevokedAt: null }
          }),

        getOrCreate: (member, project, baseUrl) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const now = yield* DateTime.now
            // The Project row lock serializes concurrent copies, so they all get the same link.
            const row = yield* sql.withTransaction(Effect.gen(function*() {
              yield* sql`SELECT id FROM project WHERE id = ${project} FOR UPDATE`
              const live = yield* liveLink(project, now)
              if (Option.isSome(live)) return live.value
              const created = {
                token: makeToken(),
                expiresAt: DateTime.toDateUtc(DateTime.addDuration(now, Duration.hours(GUIDE_LINK_LIFETIME_HOURS))),
                revokedAt: null
              }
              yield* sql`INSERT INTO guide_link ${
                sql.insert({
                  token: created.token,
                  projectId: project,
                  createdBy: member,
                  createdAt: DateTime.toDateUtc(now),
                  expiresAt: created.expiresAt
                })
              }`
              return created
            })).pipe(Effect.orDie)
            return toLink(baseUrl, row)
          }),

        revoke: (member, project) =>
          Effect.gen(function*() {
            yield* projects.ownProject(member, project)
            const now = DateTime.toDateUtc(yield* DateTime.now)
            yield* sql`
              UPDATE guide_link SET revoked_at = ${now}
              WHERE project_id = ${project} AND revoked_at IS NULL AND expires_at > ${now}`.pipe(Effect.orDie)
          }),

        guide: (token) =>
          Effect.gen(function*() {
            const now = yield* DateTime.now
            const rows = yield* sql<GuideRow>`
              SELECT p.id AS project_id, p.name AS project_name, p.tracking_mode, e.name AS environment_name, e.key, e.allowed_origins
              FROM guide_link g
              JOIN project p ON p.id = g.project_id
              LEFT JOIN environment e ON e.project_id = p.id
              WHERE g.token = ${token} AND g.revoked_at IS NULL AND g.expires_at > ${DateTime.toDateUtc(now)}
              -- production first, then other Environments by name
              ORDER BY e.name <> ${PRODUCTION}, e.name`.pipe(Effect.orDie)
            const [first] = rows
            if (first === undefined) return Option.none()
            const projectForms = yield* forms.byProject(first.projectId)
            return Option.some({
              forms: projectForms,
              name: first.projectName,
              trackingMode: first.trackingMode,
              environments: rows.flatMap((row) =>
                row.environmentName === null
                  ? []
                  : [{ name: row.environmentName, key: row.key!, allowedOrigins: row.allowedOrigins ?? [] }]
              )
            })
          })
      })
    })
  )
}
