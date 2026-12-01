// Guide links (GLOSSARY.md): secret addresses for a Project guide, made by a Project owner when
// they copy the setup prompt. One expires 24 hours after it was made, or when revoked; a Project
// has at most one live link (ADR 0007).
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ProjectId, ProjectNotFound, ProjectOwnerRequired } from "./domain.ts"
import { MemberAuth } from "./members.ts"

/** How long a Guide link lives after it was made. Fetching it doesn't extend it. */
export const GUIDE_LINK_LIFETIME_HOURS = 24

/** A live Guide link: anyone with `url` can read the Project guide until `expiresAt`. */
export const GuideLink = Schema.Struct({
  url: Schema.String,
  expiresAt: Schema.DateTimeUtcFromString
})
export type GuideLink = typeof GuideLink.Type

/** How the most recent Guide link ended, and when: it expired, or an owner revoked it. */
export const GuideLinkEnded = Schema.Struct({
  reason: Schema.Literals(["expired", "revoked"]),
  at: Schema.DateTimeUtcFromString
})
export type GuideLinkEnded = typeof GuideLinkEnded.Type

/**
 * Whether the Project has a live Guide link. With none live, `ended` says how the most recent link
 * ended, and is null when the Project never had one.
 */
export const GuideLinkState = Schema.Union([
  Schema.Struct({ live: GuideLink }),
  Schema.Struct({ live: Schema.Null, ended: Schema.NullOr(GuideLinkEnded) })
])
export type GuideLinkState = typeof GuideLinkState.Type

const params = { projectId: ProjectId }

/** A Project's Guide link. Owners only: viewers get ProjectOwnerRequired. */
export class GuideLinksGroup extends HttpApiGroup.make("guideLinks")
  .add(
    HttpApiEndpoint.get("state", "/:projectId/guide-link", {
      params,
      success: GuideLinkState,
      error: [ProjectNotFound, ProjectOwnerRequired]
    }),
    /** The live link if there is one, otherwise a new one that lasts 24 hours. Two owners asking at once get the same link. */
    HttpApiEndpoint.post("getOrCreate", "/:projectId/guide-link", {
      params,
      success: GuideLink,
      error: [ProjectNotFound, ProjectOwnerRequired]
    }),
    /** Kills the live link right away, for example after the setup prompt was pasted somewhere public. Does nothing when none is live. */
    HttpApiEndpoint.delete("revoke", "/:projectId/guide-link", {
      params,
      error: [ProjectNotFound, ProjectOwnerRequired]
    })
  )
  .middleware(MemberAuth)
  .prefix("/api/projects")
  .annotateMerge(OpenApi.annotations({ title: "Guide links" })) {}
