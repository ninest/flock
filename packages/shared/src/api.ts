import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, OpenApi } from "effect/http-api"
import {
  AllowedOrigins,
  AlreadyProjectMember,
  Environment,
  EnvironmentId,
  EnvironmentName,
  EnvironmentNameTaken,
  EnvironmentNotFound,
  LastProjectOwner,
  NoMemberWithEmail,
  ProductionProtected,
  Project,
  ProjectId,
  ProjectMember,
  ProjectMemberNotFound,
  ProjectName,
  ProjectNotFound,
  ProjectOwnerRequired,
  ProjectRole,
  SoleProjectOwner,
  TimeZone,
  TrackingMode
} from "./domain.ts"
import { IngestBatch, IngestResult, OriginNotAllowed, UnknownKey } from "./ingest.ts"
import { filtersField, LiveVisitors, Overview, OverviewQuery, Top, TopQuery } from "./reports.ts"
import { CustomEventsGroup } from "./custom-events.ts"
import { VisitorsGroup } from "./visitors.ts"
import { BotsGroup } from "./bots.ts"
import { AnnotationsGroup } from "./annotations.ts"
import { GuideLinksGroup } from "./guide-links.ts"
import { FormsGroup, SubmitGroup } from "./forms.ts"
import { ProjectNumbers } from "./project-numbers.ts"
import { SessionDetail, SessionList, SessionNotFound, SessionQuery, SessionsQuery } from "./sessions.ts"
import { CreatedInvite, Forbidden, Invite, InviteId, InviteNotFound, InstanceSettings, Member, MemberAuth, MemberId, MemberNotFound, SignInOptions } from "./members.ts"

export class IngestGroup extends HttpApiGroup.make("ingest")
  .add(
    HttpApiEndpoint.post("send", "/api/ingest", {
      // JSON either way. The browser script sends text/plain, which cross-origin fetch
      // can send without a CORS preflight.
      payload: [IngestBatch, IngestBatch.pipe(HttpApiSchema.asJson({ contentType: "text/plain" }))],
      success: IngestResult,
      error: [UnknownKey, OriginNotAllowed]
    }),
    /**
     * Public: the Project's Tracking mode for an Environment key, for the browser script and
     * pages that embed it. Switching the mode starts Visitor counts afresh (ADR 0002).
     */
    HttpApiEndpoint.get("config", "/api/ingest/config", {
      query: { key: Schema.String },
      success: Schema.Struct({ trackingMode: TrackingMode }),
      error: UnknownKey
    })
  )
  .annotateMerge(OpenApi.annotations({ title: "Ingest" })) {}

/** Liveness for container healthchecks: 200 once the server is up and Postgres answers. */
export class HealthGroup extends HttpApiGroup.make("health")
  .add(HttpApiEndpoint.get("check", "/api/health", { success: Schema.Struct({ status: Schema.Literal("ok") }) }))
  .annotateMerge(OpenApi.annotations({ title: "Health" })) {}

const projectParams = { projectId: ProjectId }
const memberParams = { projectId: ProjectId, memberId: MemberId }
const environmentParams = { environmentId: EnvironmentId }

/** The signed-in Member's Projects. Other Members' Projects answer 404, as if they didn't exist. */
export class ProjectsGroup extends HttpApiGroup.make("projects")
  .add(
    HttpApiEndpoint.get("list", "/", { success: Schema.Array(Project) }),
    /** Creates a Project with its `production` Environment; the creator becomes its owner. */
    HttpApiEndpoint.post("create", "/", {
      payload: Schema.Struct({ name: ProjectName, timeZone: TimeZone }),
      success: Project
    }),
    /**
     * For the Projects page: every Project the Member can see, in list order, with live Visitors,
     * Visitors over the last 7 local days and the 7 before, and Visitors per day, for its
     * `production` Environment.
     */
    HttpApiEndpoint.get("numbers", "/numbers", { success: Schema.Array(ProjectNumbers) }),
    HttpApiEndpoint.get("get", "/:projectId", { params: projectParams, success: Project, error: ProjectNotFound }),
    HttpApiEndpoint.patch("update", "/:projectId", {
      params: projectParams,
      payload: Schema.Struct({
        name: Schema.optional(ProjectName),
        timeZone: Schema.optional(TimeZone),
        /** Switching starts the Project's Visitor counts afresh: the two kinds of Visitor ID can't be compared. */
        trackingMode: Schema.optional(TrackingMode)
      }),
      success: Project,
      error: [ProjectNotFound, ProjectOwnerRequired]
    }),
    /** Deletes the Project with all its Environments and Events. */
    HttpApiEndpoint.delete("delete", "/:projectId", {
      params: projectParams,
      error: [ProjectNotFound, ProjectOwnerRequired]
    }),
    /** Adds a named Environment (such as `dev`) with its own key. */
    HttpApiEndpoint.post("addEnvironment", "/:projectId/environments", {
      params: projectParams,
      payload: Schema.Struct({ name: EnvironmentName }),
      success: Environment,
      error: [ProjectNotFound, ProjectOwnerRequired, EnvironmentNameTaken]
    }),
    /** Who the Project is shared with: owners first, then viewers, each in the order they were added. */
    HttpApiEndpoint.get("members", "/:projectId/members", {
      params: projectParams,
      success: Schema.Array(ProjectMember),
      error: ProjectNotFound
    }),
    /** Shares the Project with another Member of the Instance, found by their sign-in email. */
    HttpApiEndpoint.post("addMember", "/:projectId/members", {
      params: projectParams,
      payload: Schema.Struct({ email: Schema.String, role: ProjectRole }),
      success: ProjectMember,
      error: [ProjectNotFound, ProjectOwnerRequired, NoMemberWithEmail, AlreadyProjectMember]
    }),
    /** Changes a Member's role. Demoting the last owner is refused. */
    HttpApiEndpoint.patch("changeMemberRole", "/:projectId/members/:memberId", {
      params: memberParams,
      payload: Schema.Struct({ role: ProjectRole }),
      success: ProjectMember,
      error: [ProjectNotFound, ProjectOwnerRequired, ProjectMemberNotFound, LastProjectOwner]
    }),
    /** Removes a Member from the Project. Removing the last owner is refused. */
    HttpApiEndpoint.delete("removeMember", "/:projectId/members/:memberId", {
      params: memberParams,
      error: [ProjectNotFound, ProjectOwnerRequired, ProjectMemberNotFound, LastProjectOwner]
    })
  )
  .middleware(MemberAuth)
  .prefix("/api/projects")
  .annotateMerge(OpenApi.annotations({ title: "Projects" })) {}

export class EnvironmentsGroup extends HttpApiGroup.make("environments")
  .add(
    /** Changes an Environment's settings, such as its allowed origins. */
    HttpApiEndpoint.patch("update", "/:environmentId", {
      params: environmentParams,
      payload: Schema.Struct({ allowedOrigins: Schema.optional(AllowedOrigins) }),
      success: Environment,
      error: [EnvironmentNotFound, ProjectOwnerRequired]
    }),
    /** Deletes an Environment and its Events. `production` can't be deleted. */
    HttpApiEndpoint.delete("delete", "/:environmentId", {
      params: environmentParams,
      error: [EnvironmentNotFound, ProjectOwnerRequired, ProductionProtected]
    }),
    /** Replaces the Environment's key; the old key stops being accepted at ingest. */
    HttpApiEndpoint.post("rotateKey", "/:environmentId/rotate-key", {
      params: environmentParams,
      success: Environment,
      error: [EnvironmentNotFound, ProjectOwnerRequired]
    }),
    /** Deletes all Events in a non-production Environment. */
    HttpApiEndpoint.delete("deleteEvents", "/:environmentId/events", {
      params: environmentParams,
      error: [EnvironmentNotFound, ProjectOwnerRequired, ProductionProtected]
    })
  )
  .middleware(MemberAuth)
  .prefix("/api/environments")
  .annotateMerge(OpenApi.annotations({ title: "Environments" })) {}

/** A half-open time range `[from, to)` for a report. */
export const DateRange = { from: Schema.DateTimeUtcFromString, to: Schema.DateTimeUtcFromString }

/** One value of an Event property and how many Events had it (`null`: Events without it). */
export const BreakdownRow = Schema.Struct({ value: Schema.NullOr(Schema.String), count: Schema.Number })
export type BreakdownRow = typeof BreakdownRow.Type

export class ReportsGroup extends HttpApiGroup.make("reports")
  .add(
    HttpApiEndpoint.get("pageviewCount", "/:environmentId/pageviews", {
      params: { environmentId: EnvironmentId },
      query: DateRange,
      success: Schema.Struct({ pageviews: Schema.Number }),
      error: EnvironmentNotFound
    }),
    /** Visitors, Pageviews, Sessions, bounce rate and visit duration: totals and a time series. */
    HttpApiEndpoint.get("overview", "/:environmentId/overview", {
      params: { environmentId: EnvironmentId },
      query: OverviewQuery,
      success: Overview,
      error: EnvironmentNotFound
    }),
    /**
     * Counts Events (Pageviews unless `event` is given) by the value of one Event property,
     * most frequent first, in an exact `[from, to)` time range. Events without the property
     * count under `null`. `filters` narrow the Events counted. The dashboard's reports use
     * `top` and `overview`, on local days.
     */
    HttpApiEndpoint.get("breakdown", "/:environmentId/breakdown", {
      params: { environmentId: EnvironmentId },
      query: { ...DateRange, eventProperty: Schema.String, event: Schema.optional(Schema.String), ...filtersField },
      success: Schema.Array(BreakdownRow),
      error: EnvironmentNotFound
    }),
    /** A ranked-list report (top pages, entry and exit pages, referrers, UTM, audience) for a date range. */
    HttpApiEndpoint.get("top", "/:environmentId/top", {
      params: { environmentId: EnvironmentId },
      query: TopQuery,
      success: Top,
      error: EnvironmentNotFound
    }),
    /** The live counter: unique Visitors with a matching Event in the last 30 minutes. */
    HttpApiEndpoint.get("live", "/:environmentId/live", {
      params: { environmentId: EnvironmentId },
      query: filtersField,
      success: LiveVisitors,
      error: EnvironmentNotFound
    }),
    /** Recent sessions: Sessions with an Event in the range that matches every Filter, most recent activity first. */
    HttpApiEndpoint.get("sessions", "/:environmentId/sessions", {
      params: { environmentId: EnvironmentId },
      query: SessionsQuery,
      success: SessionList,
      error: EnvironmentNotFound
    }),
    /** One Session: its summary, where it came from, and its Session timeline. `filters` mark the matching Events. */
    HttpApiEndpoint.get("session", "/:environmentId/sessions/:sessionId", {
      params: { environmentId: EnvironmentId, sessionId: Schema.String },
      query: SessionQuery,
      success: SessionDetail,
      error: [EnvironmentNotFound, SessionNotFound]
    }),
    /** Every Event property key seen on the Environment's Events in the range, sorted. */
    HttpApiEndpoint.get("eventPropertyKeys", "/:environmentId/event-property-keys", {
      params: { environmentId: EnvironmentId },
      query: DateRange,
      success: Schema.Struct({ keys: Schema.Array(Schema.String) }),
      error: EnvironmentNotFound
    })
  )
  .middleware(MemberAuth)
  .prefix("/api/environments")
  .annotateMerge(OpenApi.annotations({ title: "Reports" })) {}

/** Public: what the sign-in page offers. */
export class SignInGroup extends HttpApiGroup.make("signIn")
  .add(HttpApiEndpoint.get("options", "/api/sign-in-options", { success: SignInOptions }))
  .annotateMerge(OpenApi.annotations({ title: "Sign-in" })) {}

export class MembersGroup extends HttpApiGroup.make("members")
  .add(HttpApiEndpoint.get("me", "/api/me", { success: Member }))
  .middleware(MemberAuth)
  .annotateMerge(OpenApi.annotations({ title: "Members" })) {}

/** Instance membership: settings, Invites and Members. Instance admin only. */
export class InstanceGroup extends HttpApiGroup.make("instance")
  .add(HttpApiEndpoint.get("settings", "/settings", { success: InstanceSettings, error: Forbidden }))
  .add(HttpApiEndpoint.patch("updateSettings", "/settings", { payload: InstanceSettings, success: InstanceSettings, error: Forbidden }))
  .add(HttpApiEndpoint.get("members", "/members", { success: Schema.Array(Member), error: Forbidden }))
  .add(
    HttpApiEndpoint.delete("removeMember", "/members/:memberId", {
      params: { memberId: MemberId },
      error: [Forbidden, MemberNotFound, SoleProjectOwner]
    })
  )
  .add(HttpApiEndpoint.get("invites", "/invites", { success: Schema.Array(Invite), error: Forbidden }))
  .add(
    HttpApiEndpoint.post("createInvite", "/invites", {
      payload: Schema.Struct({ note: Schema.String }),
      success: CreatedInvite,
      error: Forbidden
    })
  )
  .add(
    HttpApiEndpoint.delete("revokeInvite", "/invites/:inviteId", {
      params: { inviteId: InviteId },
      error: [Forbidden, InviteNotFound]
    })
  )
  .middleware(MemberAuth)
  .prefix("/api/instance")
  .annotateMerge(OpenApi.annotations({ title: "Instance" })) {}

export class FlockApi extends HttpApi.make("flock")
  .add(HealthGroup)
  .add(IngestGroup)
  .add(ProjectsGroup)
  .add(EnvironmentsGroup)
  .add(ReportsGroup)
  .add(BotsGroup)
  .add(CustomEventsGroup)
  .add(VisitorsGroup)
  .add(AnnotationsGroup)
  .add(GuideLinksGroup)
  .add(FormsGroup)
  .add(SubmitGroup)
  .add(SignInGroup)
  .add(MembersGroup)
  .add(InstanceGroup)
  .middleware(HttpApiMiddleware.ProblemDetails) // malformed requests get an RFC 9457 400 explaining why
  .annotateMerge(OpenApi.annotations({ title: "Flock API" })) {}
