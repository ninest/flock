// Queries: (Member, Environment, range, filters) -> dashboard numbers. Every report SQL lives
// behind this one service; the dashboard never touches SQL. The reports on local days start from
// `scopedEvents`, the Environment's Events inside the range that match the filters, with their
// local time bucket, so every report counts the same filtered Events.
import { PgClient } from "@effect/sql-pg"
import type {
  BreakdownRow,
  CustomEventBreakdown,
  CustomEventDetail,
  CustomEventList,
  CustomEventStats,
  EnvironmentNotFound,
  MemberId,
  NumericStats,
  ProjectNumbers,
  Overview,
  OverviewNumbers,
  EventPropertyFilters,
  PreviousPeriod,
  ReportRangeQuery,
  SessionDetail,
  SessionList,
  SessionStatus,
  SessionsQuery,
  SessionSummary,
  Top,
  TopQuery,
  TopReport,
  TopRow,
  VisitorList,
  VisitorProfile,
  VisitorSessionsQuery,
  VisitorsNeedPersistentMode,
  VisitorsQuery
} from "@flock/shared"
import { EnvironmentId, PRODUCTION, ProjectId, SESSION_EVENT_LIMIT, SessionNotFound, SESSIONS_PAGE_SIZE, TOP_LIMIT, VISITOR_ACTIVITY_DAYS, VisitorNotFound, VISITORS_PAGE_SIZE } from "@flock/shared"
import { Context, DateTime, Effect, Layer } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import type { Fragment } from "effect/sql/Statement"
import { matchesFilters, pathOf, referringDomainOf } from "./filters.ts"
import { Annotations } from "./annotations.ts"
import { type EnvironmentAccess, Projects } from "./projects.ts"
import { addDays, localDate, type ReportRange, type ReportScope, resolvePreviousRange, resolveRange } from "./report-range.ts"
import { SESSION_TIMEOUT_MINUTES } from "./sessions.ts"

/** An exact `[from, to)` time range, for the reports that don't work on local days. */
export interface DateRange {
  readonly from: DateTime.Utc
  readonly to: DateTime.Utc
}

/** A Visitor report's request: the Visitor (from the URL path) besides the report's query. */
export interface VisitorRequest<Q> extends ReportRequest<Q> {
  readonly visitorId: string
}

/**
 * What every report is asked: who is asking, about which Environment, and the report's query
 * (its range, filters and report-specific fields, as the HTTP API receives them).
 */
export interface ReportRequest<Q> {
  readonly member: MemberId
  readonly environmentId: EnvironmentId
  readonly query: Q & { readonly filters?: EventPropertyFilters | undefined }
}

type Report<Q, A> = (request: ReportRequest<Q>) => Effect.Effect<A, EnvironmentNotFound>

export class Queries extends Context.Service<Queries, {
  /**
   * The Projects page: for every Project the Member can see, its `production` Environment's live
   * Visitors, Visitors over the last 7 local days and the 7 before, and Visitors per local day.
   */
  readonly projectNumbers: (member: MemberId) => Effect.Effect<ReadonlyArray<ProjectNumbers>>
  /** Unique Visitors, Pageviews, Sessions, bounce rate and visit duration: totals and a time series. */
  readonly overview: Report<ReportRangeQuery, Overview>
  /** A ranked-list report: top pages, entry and exit pages, referrers, UTM tags or audience. */
  readonly top: Report<TopQuery, Top>
  /** The live counter: unique Visitors with an Event in the last 30 minutes. */
  readonly liveVisitors: Report<{}, number>
  readonly pageviewCount: Report<DateRange, number>
  /** Counts `event` Events by the value of one Event property, most frequent first, `null` last. */
  readonly breakdown: Report<DateRange & { readonly eventProperty: string; readonly event: string }, ReadonlyArray<BreakdownRow>>
  /** Every Event property key seen in the range, sorted. */
  readonly eventPropertyKeys: Report<DateRange, ReadonlyArray<string>>
  /** The Custom events in the range (built-in `$` events never appear), most frequent first. */
  readonly customEvents: Report<ReportRangeQuery, CustomEventList>
  /** One Custom event: totals, a time series and its Event property keys with their types. */
  readonly customEvent: Report<ReportRangeQuery & { readonly name: string }, CustomEventDetail>
  readonly customEventBreakdown: Report<ReportRangeQuery & { readonly name: string; readonly eventProperty: string }, CustomEventBreakdown>
  /** Numeric stats of one Event property; only JSON numbers count. */
  readonly customEventStats: Report<ReportRangeQuery & { readonly name: string; readonly eventProperty: string }, CustomEventStats>
  /** Recent sessions: Sessions with an Event in the range that matches every filter, most recent activity first. */
  readonly sessions: Report<SessionsQuery, SessionList>
  /** One Session's summary, origin and Session timeline; `filters` mark the matching Events. */
  readonly session: (
    request: ReportRequest<{ readonly sessionId: string }>
  ) => Effect.Effect<SessionDetail, EnvironmentNotFound | SessionNotFound>
  /**
   * The Visitors list (persistent Tracking mode only): Visitors with an Event in the range that matches
   * every filter, last seen first, with all-time numbers and their latest Session's audience.
   */
  readonly visitors: (request: ReportRequest<VisitorsQuery>) => Effect.Effect<VisitorList, EnvironmentNotFound | VisitorsNeedPersistentMode>
  /** One Visitor over all time in the Environment (persistent Tracking mode only); ignores any range. */
  readonly visitorProfile: (
    request: VisitorRequest<{}>
  ) => Effect.Effect<VisitorProfile, VisitorErrors>
  /** One Visitor's Sessions in the Environment over all time, most recent activity first, paged like Recent sessions. */
  readonly visitorSessions: (
    request: VisitorRequest<VisitorSessionsQuery>
  ) => Effect.Effect<SessionList, VisitorErrors>
}>()("flock/Queries") {
  static readonly layer = Layer.effect(Queries, Effect.gen(function*() {
    const sql = yield* PgClient.PgClient
    const projects = yield* Projects
    const annotations = yield* Annotations

    /** Fails with EnvironmentNotFound unless the Member may read the Environment; returns its time zone. */
    const checkAccess = (request: ReportRequest<unknown>) => projects.environment(request.member, request.environmentId)

    /** The access check `access`, then the query's date range picker resolved to local days in the Project's time zone. */
    const resolveScope = <E>(request: ReportRequest<ReportRangeQuery>, access: Effect.Effect<EnvironmentAccess, E>) =>
      Effect.gen(function*() {
        const environment = yield* access
        const range = resolveRange(request.query, environment.timeZone, yield* DateTime.now)
        return { environmentId: environment.id, projectId: environment.projectId, range, filters: request.query.filters } satisfies ReportScope
      })

    /** The report access check (any role), then the query's range, as `resolveScope`. */
    const checkAccessAndResolveRange = (request: ReportRequest<ReportRangeQuery>) => resolveScope(request, checkAccess(request))

    /** The condition on an Event row (`ts`, `properties`) for the scope's local range and filters. */
    const inScope = ({ filters, range }: ReportScope) => sql`
      ts >= (${range.from}::date::timestamp AT TIME ZONE ${range.timeZone})
      AND ts < ((${range.to}::date + 1)::timestamp AT TIME ZONE ${range.timeZone})
      ${range.until === null ? sql`` : sql`AND ts < (${range.until}::timestamp AT TIME ZONE ${range.timeZone})`}
      AND ${matchesFilters(sql, filters)}`

    /** The same scope over its previous period, and that period as reports return it. */
    const previousScope = (scope: ReportScope) =>
      Effect.map(DateTime.now, (now) => {
        const range = resolvePreviousRange(scope.range, now)
        return { scope: { ...scope, range }, period: { from: range.from, to: range.to, until: range.until } satisfies PreviousPeriod }
      })

    /**
     * Engaged time (ADR 0008): `$engagement` events belong to the Pageview they measure, so they never
     * count as Events of their own: `notEngagement` leaves them out, and `engagedSeconds` sums the
     * Engaged time of the `$engagement` rows it runs over.
     */
    const notEngagement = sql`name <> '$engagement'`
    const engagedSeconds = sql`(sum((properties ->> '$engaged_ms')::bigint) / 1000.0)::float8`

    /**
     * Over one Session's Events: `pageviews`, `custom` (Custom events, every name not starting with `$`)
     * and `engaged`, its Engaged time in seconds: the sum of its `$engagement` events, null without any.
     */
    const sessionCounts = sql`
      count(*) FILTER (WHERE name = '$pageview')::int AS pageviews,
      count(*) FILTER (WHERE name NOT LIKE '$%')::int AS custom,
      (sum((properties ->> '$engaged_ms')::bigint) FILTER (WHERE name = '$engagement') / 1000.0)::float8 AS engaged`

    /**
     * CTE `scoped`: the Environment's Events in the range that match the filters (only Custom
     * events with `customOnly`), with `bucket`, their local bucket start. `$engagement` is left out:
     * a Session counts in the range of its Pageviews and Custom events, and its Engaged time is read
     * from all its Events.
     */
    const scopedEvents = (scope: ReportScope, options: { readonly customOnly?: boolean } = {}) => sql`
      scoped AS (
        SELECT e.*, date_trunc(${scope.range.interval}, e.ts AT TIME ZONE ${scope.range.timeZone}) AS bucket
        FROM event e
        WHERE e.environment_id = ${scope.environmentId}
          AND ${options.customOnly ? sql`e.name NOT LIKE '$%'` : notEngagement}
          AND ${inScope(scope)}
      )`

    /**
     * The Filters choose Sessions (those with an Event in `scoped`); what a Session is (its
     * Events, its first and last Pageview) comes from all its Events in the Environment.
     */
    const ofScopedSessions = (environmentId: EnvironmentId) =>
      sql`environment_id = ${environmentId} AND session_id IN (SELECT session_id FROM scoped)`

    /**
     * CTE `sessions` over `scoped`: per Session in range, `bucket` where it starts, and from all its Events
     * in the Environment, `duration`, its Engaged time in seconds (null without any), and `bounce`, a
     * Session with a single Pageview and no Custom events.
     */
    const scopedSessions = (environmentId: EnvironmentId) => sql`
      sessions AS (
        SELECT s.session_id, s.bucket, t.engaged AS duration, t.pageviews = 1 AND t.custom = 0 AS bounce
        FROM (
          SELECT session_id, min(bucket) AS bucket FROM scoped WHERE session_id IS NOT NULL GROUP BY session_id
        ) s
        CROSS JOIN LATERAL (
          SELECT ${sessionCounts} FROM event WHERE environment_id = ${environmentId} AND session_id = s.session_id
        ) t
      )`

    /** CTE `buckets`: every local bucket start in the range. */
    const buckets = (range: ReportRange) => sql`
      buckets AS (
        SELECT generate_series(
          ${range.from}::date::timestamp,
          (${range.to}::date + 1)::timestamp - ('1 ' || ${range.interval})::interval,
          ('1 ' || ${range.interval})::interval
        ) AS bucket
      )`
    /** The `to_char` format of a bucket: `2026-03-01T13:00` (hour) or `2026-03-01` (day). */
    const bucketLabel = (range: ReportRange) => range.interval === "hour" ? `YYYY-MM-DD"T"HH24:MI` : "YYYY-MM-DD"

    /** `[from, to)` as a condition on `ts`. */
    const inDateRange = ({ from, to }: DateRange) => sql`ts >= ${DateTime.toDateUtc(from)} AND ts < ${DateTime.toDateUtc(to)}`

    /** A report's SqlError is a defect, and its span is named after it. */
    const report = <Q, A, E = never>(
      name: string,
      run: (request: ReportRequest<Q>) => Effect.Effect<A, EnvironmentNotFound | NoInfer<E> | SqlError>
    ): (request: ReportRequest<Q>) => Effect.Effect<A, EnvironmentNotFound | E> =>
      (request) => run(request).pipe(Effect.catchTag("SqlError", Effect.die), Effect.withSpan(`Queries.${name}`))

    // Traffic reports.

    const eventNumbers = sql`
      count(DISTINCT visitor_id)::int AS visitors,
      count(*) FILTER (WHERE name = '$pageview')::int AS pageviews`
    const sessionNumbers = sql`
      count(*)::int AS sessions,
      avg(bounce::int)::float8 AS bounce_rate,
      round(avg(duration))::int AS visit_duration`

    /** The overview totals and every bucket's numbers for one scope. */
    const overviewNumbers = (scope: ReportScope) =>
      Effect.gen(function*() {
        const { range } = scope
        const [totals] = yield* sql<NumbersRow>`
          WITH ${scopedEvents(scope)}, ${scopedSessions(scope.environmentId)}
          SELECT ev.*, se.* FROM (SELECT ${eventNumbers} FROM scoped) ev, (SELECT ${sessionNumbers} FROM sessions) se`
        const series = yield* sql<NumbersRow & { readonly bucket: string }>`
          WITH ${scopedEvents(scope)}, ${scopedSessions(scope.environmentId)}, ${buckets(range)}
          SELECT to_char(b.bucket, ${bucketLabel(range)}) AS bucket,
                 coalesce(ev.visitors, 0) AS visitors, coalesce(ev.pageviews, 0) AS pageviews,
                 coalesce(se.sessions, 0) AS sessions, se.bounce_rate, se.visit_duration
          FROM buckets b
          LEFT JOIN (SELECT bucket, ${eventNumbers} FROM scoped GROUP BY bucket) ev ON ev.bucket = b.bucket
          LEFT JOIN (SELECT bucket, ${sessionNumbers} FROM sessions GROUP BY bucket) se ON se.bucket = b.bucket
          ORDER BY b.bucket`
        return {
          totals: toNumbers(totals),
          series: series.map((row) => ({ bucket: row.bucket, ...toNumbers(row) }))
        }
      })

    const overview = report("overview", (request: ReportRequest<ReportRangeQuery>) =>
      Effect.gen(function*() {
        const scope = yield* checkAccessAndResolveRange(request)
        const { range } = scope
        const previousPeriod = yield* previousScope(scope)
        const [current, previous] = yield* Effect.all(
          [overviewNumbers(scope), overviewNumbers(previousPeriod.scope)],
          { concurrency: 2 }
        )
        return {
          from: range.from,
          to: range.to,
          timeZone: range.timeZone,
          interval: range.interval,
          ...current,
          annotations: yield* annotations.inRange(scope),
          previous: { ...previousPeriod.period, ...previous }
        }
      }))

    /**
     * The first (or last) Pageview of each Session in scope, as `properties`, `visitor_id` and
     * `session_id`: of all the Session's Pageviews in the Environment, not only those in `scoped`.
     */
    const sessionPageview = (which: "first" | "last", environmentId: EnvironmentId) => sql`
      SELECT DISTINCT ON (session_id) properties, visitor_id, session_id
      FROM event WHERE ${ofScopedSessions(environmentId)} AND name = '$pageview'
      ORDER BY session_id, ${which === "first" ? sql`ts ASC, received_at ASC` : sql`ts DESC, received_at DESC`}`

    /** Per Pageview of the Sessions in scope with any `$engagement`: `pageview_id` (its UUID as text) and `engaged`, its Engaged time in seconds. */
    const engagedPageviews = (environmentId: EnvironmentId) => sql`
      SELECT properties ->> '$pageview_id' AS pageview_id, ${engagedSeconds} AS engaged
      FROM event WHERE ${ofScopedSessions(environmentId)} AND name = '$engagement'
      GROUP BY 1`

    const visitors = sql`count(DISTINCT visitor_id)::int AS visitors`
    /** Over rows joined to `sessions` (as `se`): the share of them that are a Bounce. */
    const bounceRate = sql`avg(se.bounce::int)::float8`

    /**
     * One SELECT per ranked-list report, over the `scoped` and `sessions` CTEs, yielding `value`,
     * `visitors` and every optional column, `NULL` where the report doesn't fill it in.
     */
    const topRows = (kind: TopQuery["report"], scope: ReportScope) => {
      const { environmentId } = scope
      switch (kind) {
        case "pages":
          // The Pageviews in scope (`counted`), each marked `last` when no Pageview follows it in its Session
          // (of all the Session's Pageviews, on the Environment, Session and timestamp index) and with its
          // Engaged time; bounce rate by the path Sessions entered on.
          return sql`
            SELECT p.value, count(DISTINCT p.visitor_id)::int AS visitors, count(*)::int AS pageviews,
                   e.bounce_rate,
                   (count(*) FILTER (WHERE p.last))::float8 / count(*) AS exit_rate,
                   avg(p.engaged)::float8 AS time_on_page
            FROM (
              SELECT w.value, w.visitor_id, g.engaged, w.last
              FROM (
                SELECT ${pathOf(sql)} AS value, uuid, visitor_id, ${inScope(scope)} AS counted,
                       lead(ts) OVER (PARTITION BY session_id ORDER BY ts, received_at) IS NULL AS last
                FROM event WHERE ${ofScopedSessions(environmentId)} AND name = '$pageview'
              ) w
              LEFT JOIN (${engagedPageviews(environmentId)}) g ON g.pageview_id = w.uuid::text
              WHERE w.counted
              UNION ALL
              SELECT ${pathOf(sql)}, visitor_id, NULL, FALSE
              FROM scoped WHERE name = '$pageview' AND session_id IS NULL
            ) p
            LEFT JOIN (
              SELECT ${pathOf(sql)} AS value, ${bounceRate} AS bounce_rate
              FROM (${sessionPageview("first", environmentId)}) s JOIN sessions se USING (session_id) GROUP BY 1
            ) e ON e.value IS NOT DISTINCT FROM p.value
            GROUP BY p.value, e.bounce_rate`
        case "entryPages":
        case "exitPages":
          return sessionRows(pathOf(sql), sessionPageview(kind === "entryPages" ? "first" : "last", environmentId))
        case "referrers":
          return sessionRows(referringDomainOf(sql), sessionPageview("first", environmentId))
        case "utmSources":
        case "utmMediums":
        case "utmCampaigns": {
          const tag = UTM_TAGS[kind]
          const value = sql`coalesce(properties ->> ${"$" + tag}, properties ->> ${tag})`
          return sql`SELECT * FROM (${sessionRows(value, sessionPageview("first", environmentId))}) u WHERE value IS NOT NULL AND value <> ''`
        }
        case "countries":
        case "browsers":
        case "oses":
        case "devices": {
          // Visitors by the value of their Events in scope, of any kind; bounce rate over the Sessions
          // with an Event in scope carrying it.
          const value = sql`properties ->> ${AUDIENCE[kind]}`
          return sql`
            SELECT v.value, count(DISTINCT v.visitor_id)::int AS visitors, NULL::int AS pageviews,
                   b.bounce_rate, NULL::float8 AS exit_rate, NULL::float8 AS time_on_page
            FROM (SELECT ${value} AS value, visitor_id FROM scoped) v
            LEFT JOIN (
              SELECT d.value, ${bounceRate} AS bounce_rate
              FROM (SELECT DISTINCT ${value} AS value, session_id FROM scoped WHERE session_id IS NOT NULL) d
              JOIN sessions se USING (session_id) GROUP BY 1
            ) b ON b.value IS NOT DISTINCT FROM v.value
            GROUP BY v.value, b.bounce_rate`
        }
      }
    }

    /** Rows grouped by `value` over one Pageview per Session (`sessionPageview`), with the Sessions' bounce rate. */
    const sessionRows = (value: Fragment, pageviews: Fragment) => sql`
      SELECT ${value} AS value, ${visitors}, NULL::int AS pageviews, ${bounceRate} AS bounce_rate,
             NULL::float8 AS exit_rate, NULL::float8 AS time_on_page
      FROM (${pageviews}) s JOIN sessions se USING (session_id) GROUP BY 1`

    const top = report("top", (request: ReportRequest<TopQuery>) =>
      Effect.gen(function*() {
        const scope = yield* checkAccessAndResolveRange(request)
        const { range } = scope
        const { report: kind } = request.query
        const rows = yield* sql<TopRowRow>`
          WITH ${scopedEvents(scope)}, ${scopedSessions(scope.environmentId)}
          SELECT value, visitors, pageviews, bounce_rate, exit_rate, time_on_page FROM (${topRows(kind, scope)}) t
          ORDER BY visitors DESC, value ASC NULLS LAST
          LIMIT ${TOP_LIMIT}`
        return { from: range.from, to: range.to, timeZone: range.timeZone, report: kind, rows: rows.map((row) => toTopRow(kind, row)) }
      }))

    const liveVisitors = report("liveVisitors", (request: ReportRequest<{}>) =>
      Effect.gen(function*() {
        const environment = yield* checkAccess(request)
        const now = yield* DateTime.now
        const [row] = yield* sql<{ readonly visitors: number }>`
          SELECT count(DISTINCT visitor_id)::int AS visitors FROM event
          WHERE environment_id = ${environment.id}
            AND ts > ${DateTime.toDateUtc(DateTime.subtract(now, { minutes: LIVE_MINUTES }))}
            AND ts <= ${DateTime.toDateUtc(now)}
            AND ${matchesFilters(sql, request.query.filters)}`
        return row?.visitors ?? 0
      }))

    // The Projects page. One query for every visible Project, each on its own local days; a
    // Project without a `production` Environment keeps a row with null numbers.
    const projectNumbers = (member: MemberId) =>
      Effect.gen(function*() {
        const instant = yield* DateTime.now
        const now = DateTime.toDateUtc(instant)
        const liveFrom = DateTime.toDateUtc(DateTime.subtract(instant, { minutes: LIVE_MINUTES }))
        /** The instant a local day starts in the Project's time zone. */
        const dayStart = (day: Fragment) => sql`((${day})::timestamp AT TIME ZONE p.time_zone)`
        /** Unique production Visitors from local day `first` through local day `last`. */
        const visitorsOn = (first: Fragment, last: Fragment) => sql`(
          SELECT count(DISTINCT visitor_id)::int FROM event
          WHERE environment_id = e.id AND ts >= ${dayStart(first)} AND ts < ${dayStart(sql`${last} + 1`)})`
        const rows = yield* sql<{
          readonly projectId: string
          readonly environmentId: string | null
          readonly live: number | null
          readonly visitors: number | null
          readonly previousVisitors: number | null
          readonly series: ReadonlyArray<{ readonly date: string; readonly visitors: number }> | null
        }>`
          SELECT p.id AS project_id, e.id AS environment_id,
                 (SELECT count(DISTINCT visitor_id)::int FROM event
                  WHERE environment_id = e.id AND ts > ${liveFrom} AND ts <= ${now}) AS live,
                 ${visitorsOn(sql`l.today - 6`, sql`l.today`)} AS visitors,
                 ${visitorsOn(sql`l.today - 13`, sql`l.today - 7`)} AS previous_visitors,
                 (SELECT json_agg(json_build_object('date', to_char(d.day, 'YYYY-MM-DD'), 'visitors', ${visitorsOn(sql`d.day`, sql`d.day`)}) ORDER BY d.day)
                  FROM (SELECT l.today - n AS day FROM generate_series(0, 6) n) d) AS series
          FROM project p
          JOIN project_member pm ON pm.project_id = p.id AND pm.member_id = ${member}
          CROSS JOIN LATERAL (SELECT (${now}::timestamptz AT TIME ZONE p.time_zone)::date AS today) l
          LEFT JOIN environment e ON e.project_id = p.id AND e.name = ${PRODUCTION}
          ORDER BY p.created_at, p.id`.pipe(Effect.orDie, Effect.withSpan("Queries.projectNumbers"))
        return rows.map((row): ProjectNumbers => ({
          projectId: ProjectId.make(row.projectId),
          production: row.environmentId === null
            ? null
            : {
              environmentId: EnvironmentId.make(row.environmentId),
              live: row.live ?? 0,
              visitors: row.visitors ?? 0,
              previousVisitors: row.previousVisitors ?? 0,
              series: row.series ?? []
            }
        }))
      })

    // Reports on an exact `[from, to)` range.

    const pageviewCount = report("pageviewCount", (request: ReportRequest<DateRange>) =>
      Effect.gen(function*() {
        const environment = yield* checkAccess(request)
        const [row] = yield* sql<{ count: number }>`
          SELECT count(*)::int AS count FROM event
          WHERE environment_id = ${environment.id} AND name = '$pageview' AND ${inDateRange(request.query)}`
        return row?.count ?? 0
      }))

    const breakdown = report(
      "breakdown",
      (request: ReportRequest<DateRange & { readonly eventProperty: string; readonly event: string }>) =>
        Effect.gen(function*() {
          const environment = yield* checkAccess(request)
          const { event, filters, eventProperty } = request.query
          return yield* sql<BreakdownRow>`
            SELECT properties ->> ${eventProperty} AS value, count(*)::int AS count FROM event
            WHERE environment_id = ${environment.id} AND name = ${event}
              AND ${inDateRange(request.query)}
              AND ${matchesFilters(sql, filters)}
            GROUP BY 1
            ORDER BY count DESC, value ASC NULLS LAST`
        })
    )

    const eventPropertyKeys = report("eventPropertyKeys", (request: ReportRequest<DateRange>) =>
      Effect.gen(function*() {
        const environment = yield* checkAccess(request)
        const rows = yield* sql<{ key: string }>`
          SELECT DISTINCT jsonb_object_keys(properties) AS key FROM event
          WHERE environment_id = ${environment.id} AND ${inDateRange(request.query)}
          ORDER BY key`
        return rows.map((row) => row.key)
      }))

    // Custom event reports.

    const customEvents = report("customEvents", (request: ReportRequest<ReportRangeQuery>) =>
      Effect.gen(function*() {
        const scope = yield* checkAccessAndResolveRange(request)
        const { range } = scope
        // One grouped query: every name's totals, and its count in every bucket (empty ones too).
        const events = yield* sql<{
          name: string
          count: number
          visitors: number
          series: Array<{ bucket: string; count: number }>
        }>`
          WITH ${scopedEvents(scope, { customOnly: true })}, ${buckets(range)},
          names AS (
            SELECT name, count(*)::int AS count, count(DISTINCT visitor_id)::int AS visitors
            FROM scoped GROUP BY name
          ),
          per_bucket AS (SELECT name, bucket, count(*)::int AS count FROM scoped GROUP BY name, bucket)
          SELECT n.name, n.count, n.visitors,
                 (SELECT json_agg(json_build_object('bucket', to_char(b.bucket, ${bucketLabel(range)}), 'count', coalesce(p.count, 0))
                                  ORDER BY b.bucket)
                  FROM buckets b LEFT JOIN per_bucket p ON p.name = n.name AND p.bucket = b.bucket) AS series
          FROM names n
          ORDER BY n.count DESC, n.name ASC`
        const previousPeriod = yield* previousScope(scope)
        const previous = yield* sql<{ name: string; count: number }>`
          WITH ${scopedEvents(previousPeriod.scope, { customOnly: true })}
          SELECT name, count(*)::int AS count FROM scoped GROUP BY name`
        const previousCounts = new Map(previous.map((row) => [row.name, row.count]))
        return {
          ...range,
          previous: previousPeriod.period,
          events: events.map((event) => ({ ...event, previousCount: previousCounts.get(event.name) ?? 0 }))
        }
      }))

    const customEvent = report("customEvent", (request: ReportRequest<ReportRangeQuery & { readonly name: string }>) =>
      Effect.gen(function*() {
        const scope = yield* checkAccessAndResolveRange(request)
        const { range } = scope
        const { name } = request.query
        const scoped = scopedEvents(scope, { customOnly: true })
        const numbers = sql`count(*)::int AS count, count(DISTINCT visitor_id)::int AS visitors`
        const [totals] = yield* sql<{ count: number; visitors: number }>`
          WITH ${scoped}
          SELECT ${numbers} FROM scoped WHERE name = ${name}`
        const series = yield* sql<{ bucket: string; count: number; visitors: number }>`
          WITH ${scoped}, ${buckets(range)}
          SELECT to_char(b.bucket, ${bucketLabel(range)}) AS bucket,
                 coalesce(e.count, 0) AS count, coalesce(e.visitors, 0) AS visitors
          FROM buckets b
          LEFT JOIN (SELECT bucket, ${numbers} FROM scoped WHERE name = ${name} GROUP BY bucket) e
            ON e.bucket = b.bucket
          ORDER BY b.bucket`
        const properties = yield* sql<{ key: string; types: Array<"string" | "number" | "boolean"> }>`
          WITH ${scoped}
          SELECT p.key, array_agg(DISTINCT jsonb_typeof(p.value) ORDER BY jsonb_typeof(p.value)) AS types
          FROM scoped, jsonb_each(scoped.properties) p
          WHERE scoped.name = ${name} AND jsonb_typeof(p.value) IN ('string', 'number', 'boolean')
          GROUP BY p.key
          ORDER BY p.key`
        return {
          ...range,
          name,
          totals: { count: totals?.count ?? 0, visitors: totals?.visitors ?? 0 },
          series,
          properties,
          annotations: yield* annotations.inRange(scope)
        }
      }))

    const customEventBreakdown = report(
      "customEventBreakdown",
      (request: ReportRequest<ReportRangeQuery & { readonly name: string; readonly eventProperty: string }>) =>
        Effect.gen(function*() {
          const scope = yield* checkAccessAndResolveRange(request)
          const rows = yield* sql<{ value: string | null; count: number }>`
            WITH ${scopedEvents(scope, { customOnly: true })}
            SELECT properties ->> ${request.query.eventProperty} AS value, count(*)::int AS count
            FROM scoped WHERE name = ${request.query.name}
            GROUP BY 1
            ORDER BY count DESC, value ASC NULLS LAST`
          return { ...scope.range, rows }
        })
    )

    /** Only JSON numbers count; strings, booleans, nulls, arrays and missing values are skipped. */
    const customEventStats = report(
      "customEventStats",
      (request: ReportRequest<ReportRangeQuery & { readonly name: string; readonly eventProperty: string }>) =>
        Effect.gen(function*() {
          const scope = yield* checkAccessAndResolveRange(request)
          const { range } = scope
          const { name, eventProperty } = request.query
          const scoped = scopedEvents(scope, { customOnly: true })
          const numbers = sql`
            numbers AS (
              SELECT bucket, (properties ->> ${eventProperty})::float8 AS value FROM scoped
              WHERE name = ${name} AND jsonb_typeof(properties -> ${eventProperty}) = 'number'
            )`
          const aggregates = sql`
            count(value)::int AS count, avg(value) AS average, sum(value) AS sum,
            min(value) AS min, max(value) AS max,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY value) AS median`
          const [totals] = yield* sql<NumericStats>`
            WITH ${scoped}, ${numbers}
            SELECT ${aggregates} FROM numbers`
          const series = yield* sql<NumericStats & { readonly bucket: string }>`
            WITH ${scoped}, ${numbers}, ${buckets(range)}
            SELECT to_char(b.bucket, ${bucketLabel(range)}) AS bucket, coalesce(n.count, 0) AS count,
                   n.average, n.sum, n.min, n.max, n.median
            FROM buckets b
            LEFT JOIN (SELECT bucket, ${aggregates} FROM numbers GROUP BY bucket) n ON n.bucket = b.bucket
            ORDER BY b.bucket`
          return { ...range, totals: totals ?? emptyStats, series }
        })
    )

    /**
     * Identified: an Identify once named the Visitor ID, whatever its devices are linked to now (ADR 0005);
     * with the Display name of the latest one that carried a name.
     */
    const identityOf = (projectId: string, visitorId: string) =>
      sql<{ readonly displayName: string | null }>`
        SELECT display_name FROM identified_visitor WHERE project_id = ${projectId} AND visitor_id = ${visitorId}`.pipe(
        Effect.map(([row]) => ({ identified: row !== undefined, displayName: row?.displayName ?? null }))
      )

    // Sessions.

    /**
     * SELECT list summarising the Sessions in `from` (rows of `sessionBounds`), aliased `s`, from all their Events: the first Event (audience), the first Pageview
     * (entry page, referrer, UTM tags) and the latest Pageview (last page) as the `fe`, `fp` and `lp` laterals.
     */
    const sessionSummary = (environmentId: EnvironmentId, from: Fragment) => sql`
      s.session_id AS id, s.started_at, s.last_seen_at, s.pageviews + s.other AS events, s.pageviews, s.custom,
      round(s.engaged)::int AS duration,
      fe.properties ->> '$country' AS country, fe.properties ->> '$device' AS device,
      fe.properties ->> '$browser' AS browser, fe.properties ->> '$os' AS os,
      fe.visitor_id,
      CASE WHEN fp.properties IS NULL THEN NULL ELSE ${pathOf(sql, "fp.properties")} END AS entry_page,
      CASE WHEN lp.properties IS NULL THEN NULL ELSE ${pathOf(sql, "lp.properties")} END AS last_page,
      ${referringDomainOf(sql, "fp.properties")} AS referring_domain,
      nullif(fp.properties ->> '$referrer', '') AS referrer,
      coalesce(fp.properties ->> '$utm_source', fp.properties ->> 'utm_source') AS utm_source,
      coalesce(fp.properties ->> '$utm_medium', fp.properties ->> 'utm_medium') AS utm_medium,
      coalesce(fp.properties ->> '$utm_campaign', fp.properties ->> 'utm_campaign') AS utm_campaign
      FROM ${from} s
      CROSS JOIN LATERAL (
        SELECT properties, visitor_id FROM event
        WHERE environment_id = ${environmentId} AND session_id = s.session_id
        ORDER BY ts, received_at LIMIT 1
      ) fe
      LEFT JOIN LATERAL (
        SELECT properties FROM event
        WHERE environment_id = ${environmentId} AND session_id = s.session_id AND name = '$pageview'
        ORDER BY ts, received_at LIMIT 1
      ) fp ON TRUE
      LEFT JOIN LATERAL (
        SELECT properties FROM event
        WHERE environment_id = ${environmentId} AND session_id = s.session_id AND name = '$pageview'
        ORDER BY ts DESC, received_at DESC LIMIT 1
      ) lp ON TRUE`

    /**
     * CTE `s`: the given Sessions' first and last Event, `sessionCounts`, and `other`, their Events besides
     * Pageviews and `$engagement` (which belongs to its Pageview), over all their Events.
     */
    const sessionBounds = (environmentId: EnvironmentId, ids: Fragment) => sql`
      s AS (
        SELECT session_id, min(ts) AS started_at, max(ts) AS last_seen_at, ${sessionCounts},
               count(*) FILTER (WHERE name NOT IN ('$pageview', '$engagement'))::int AS other
        FROM event
        WHERE environment_id = ${environmentId} AND session_id IN (${ids})
        GROUP BY session_id
      )`

    /**
     * One page of Sessions (rows of `sessionBounds` over the Session IDs `ids`), most recent activity first,
     * starting after `cursor`.
     */
    const pageOfSessions = (environmentId: EnvironmentId, ctes: Fragment, ids: Fragment, cursor: string | undefined) =>
      Effect.gen(function*() {
        const now = yield* DateTime.now
        const after = cursor === undefined ? undefined : parseCursor(cursor)
        const rows = yield* sql<SessionRow>`
          WITH ${ctes}
          ${sessionBounds(environmentId, ids)},
          page AS (
            SELECT * FROM s
            ${after === undefined ? sql`` : sql`WHERE (last_seen_at, session_id) < (${after.lastSeenAt}, ${after.id})`}
            ORDER BY last_seen_at DESC, session_id DESC
            LIMIT ${SESSIONS_PAGE_SIZE + 1}
          )
          SELECT ${sessionSummary(environmentId, sql`page`)}
          ORDER BY s.last_seen_at DESC, s.session_id DESC`
        const page = rows.slice(0, SESSIONS_PAGE_SIZE)
        const last = page.at(-1)
        return {
          sessions: page.map((row) => toSummary(row, now)),
          nextCursor: rows.length > SESSIONS_PAGE_SIZE && last ? formatCursor(last) : null
        } satisfies SessionList
      })

    const sessions = report("sessions", (request: ReportRequest<SessionsQuery>) =>
      Effect.gen(function*() {
        const scope = yield* checkAccessAndResolveRange(request)
        return yield* pageOfSessions(
          scope.environmentId,
          sql`${scopedEvents(scope)},`,
          sql`SELECT DISTINCT session_id FROM scoped WHERE session_id IS NOT NULL`,
          request.query.cursor
        )
      }))

    /**
     * The Visitor's Sessions just before and after this one in the Environment, ordered by start time (id breaks
     * ties), from the `session` table, which Identify keeps on the identified Visitor.
     */
    const sessionNeighbours = (environmentId: string, visitorId: string, sessionId: string) =>
      sql<{ readonly earlier: string | null; readonly later: string | null }>`
        WITH ordered AS (
          SELECT id,
                 lag(id) OVER (ORDER BY started_at, id) AS earlier,
                 lead(id) OVER (ORDER BY started_at, id) AS later
          FROM session
          WHERE environment_id = ${environmentId} AND visitor_id = ${visitorId}
        )
        SELECT earlier, later FROM ordered WHERE id = ${sessionId}`.pipe(Effect.map(([row]) => row))

    const session = report<{ readonly sessionId: string }, SessionDetail, SessionNotFound>("session", (request: ReportRequest<{ readonly sessionId: string }>) =>
      Effect.gen(function*() {
        const environment = yield* checkAccess(request)
        const { filters, sessionId } = request.query
        const now = yield* DateTime.now
        const [row] = yield* sql<SessionRow>`
          WITH ${sessionBounds(environment.id, sql`${sessionId}`)}
          SELECT ${sessionSummary(environment.id, sql`s`)}`
        if (!row) return yield* Effect.fail(new SessionNotFound({ id: sessionId }))
        // The Visitor shows only in persistent Tracking mode (switching back to cookieless hides it, as
        // Visitors start afresh).
        const visitorId = environment.trackingMode === "persistent" ? row.visitorId : null
        const identity = visitorId === null ? null : yield* identityOf(environment.projectId, visitorId)
        const neighbours = visitorId === null ? undefined : yield* sessionNeighbours(environment.id, visitorId, sessionId)
        const events = yield* sql<{
          readonly uuid: string
          readonly name: string
          readonly ts: Date
          readonly properties: Record<string, unknown>
          readonly matchesFilters: boolean
          readonly engaged: number | null
        }>`
          SELECT e.uuid, e.name, e.ts, e.properties, e.matches_filters, g.engaged
          FROM (
            SELECT uuid, name, ts, received_at, properties, ${matchesFilters(sql, filters)} AS matches_filters FROM event
            WHERE environment_id = ${environment.id} AND session_id = ${sessionId} AND ${notEngagement}
          ) e
          LEFT JOIN (
            SELECT properties ->> '$pageview_id' AS pageview_id, ${engagedSeconds} AS engaged
            FROM event
            WHERE environment_id = ${environment.id} AND session_id = ${sessionId} AND name = '$engagement'
            GROUP BY 1
          ) g ON e.name = '$pageview' AND g.pageview_id = e.uuid::text
          ORDER BY e.ts, e.received_at
          LIMIT ${SESSION_EVENT_LIMIT}`
        return {
          ...toSummary(row, now),
          referrer: row.referringDomain === null ? null : row.referrer,
          utmMedium: row.utmMedium,
          utmCampaign: row.utmCampaign,
          browser: row.browser,
          os: row.os,
          visitorId,
          visitorIdentified: identity?.identified ?? null,
          visitorDisplayName: identity?.displayName ?? null,
          earlierSessionId: neighbours?.earlier ?? null,
          laterSessionId: neighbours?.later ?? null,
          timeline: events.map((e) => ({
            id: e.uuid,
            name: e.name,
            timestamp: DateTime.fromDateUnsafe(e.ts),
            properties: e.properties,
            matchesFilters: e.matchesFilters,
            engagedTime: e.engaged === null ? null : Math.round(e.engaged)
          })),
          truncated: row.events > events.length
        }
      }))

    // Visitors (persistent Tracking mode).

    /** `events`: the Event count, without `$engagement`. */
    const countedEvents = sql`count(*) FILTER (WHERE ${notEngagement})::int AS events`

    /** The persistent-mode access check, then VisitorNotFound unless the Visitor has an Event in the Environment. */
    const checkVisitor = (request: VisitorRequest<unknown>) =>
      Effect.gen(function*() {
        const environment = yield* projects.persistentEnvironment(request.member, request.environmentId)
        const { visitorId } = request
        const [row] = yield* sql<{ readonly firstSeenAt: Date; readonly lastSeenAt: Date; readonly sessions: number; readonly events: number }>`
          SELECT min(ts) AS first_seen_at, max(ts) AS last_seen_at,
                 count(DISTINCT session_id)::int AS sessions, ${countedEvents}
          FROM event
          WHERE environment_id = ${environment.id} AND visitor_id = ${visitorId}
          HAVING count(*) > 0`
        if (!row) return yield* Effect.fail(new VisitorNotFound({ visitorId }))
        return { environment, totals: row }
      })

    const visitorReport = <R extends ReportRequest<unknown>, A, E extends VisitorErrors>(
      name: string,
      run: (request: R) => Effect.Effect<A, E | SqlError>
    ): (request: R) => Effect.Effect<A, E> =>
      (request) => run(request).pipe(Effect.catchTag("SqlError", Effect.die), Effect.withSpan(`Queries.${name}`))

    const visitorList = visitorReport("visitors", (request: ReportRequest<VisitorsQuery>) =>
      Effect.gen(function*() {
        const scope = yield* resolveScope(request, projects.persistentEnvironment(request.member, request.environmentId))
        const { environmentId, projectId } = scope
        const { cursor, search } = request.query
        const after = cursor === undefined ? undefined : parseCursor(cursor)
        const rows = yield* sql<VisitorRow>`
          WITH ${scopedEvents(scope)},
          listed AS (
            SELECT DISTINCT visitor_id FROM scoped
            WHERE visitor_id IS NOT NULL
              ${search === undefined ? sql`` : sql`AND visitor_id IN (
                SELECT visitor_id FROM identified_visitor
                WHERE project_id = ${projectId}
                  AND (starts_with(visitor_id, ${search}) OR strpos(lower(display_name), lower(${search})) > 0)
              )`}
          ),
          totals AS (
            SELECT visitor_id, min(ts) AS first_seen_at, max(ts) AS last_seen_at,
                   count(DISTINCT session_id)::int AS sessions, ${countedEvents}
            FROM event
            WHERE environment_id = ${environmentId} AND visitor_id IN (SELECT visitor_id FROM listed)
            GROUP BY visitor_id
          ),
          page AS (
            SELECT * FROM totals
            ${after === undefined ? sql`` : sql`WHERE (last_seen_at, visitor_id) < (${after.lastSeenAt}, ${after.id})`}
            ORDER BY last_seen_at DESC, visitor_id DESC
            LIMIT ${VISITORS_PAGE_SIZE + 1}
          )
          SELECT p.visitor_id, p.first_seen_at, p.last_seen_at, p.sessions, p.events,
                 i.visitor_id IS NOT NULL AS identified, i.display_name,
                 fe.properties ->> '$country' AS country, fe.properties ->> '$device' AS device,
                 fe.properties ->> '$browser' AS browser,
                 ${referringDomainOf(sql, "fp.properties")} AS referring_domain,
                 coalesce(fp.properties ->> '$utm_source', fp.properties ->> 'utm_source') AS utm_source
          FROM page p
          LEFT JOIN identified_visitor i ON i.project_id = ${projectId} AND i.visitor_id = p.visitor_id
          -- The latest Session: the one holding the Visitor's last Event.
          LEFT JOIN LATERAL (
            SELECT session_id FROM event
            WHERE environment_id = ${environmentId} AND visitor_id = p.visitor_id AND ts = p.last_seen_at
            ORDER BY received_at DESC LIMIT 1
          ) ls ON TRUE
          LEFT JOIN LATERAL (
            SELECT properties FROM event
            WHERE environment_id = ${environmentId} AND session_id = ls.session_id
            ORDER BY ts, received_at LIMIT 1
          ) fe ON TRUE
          LEFT JOIN LATERAL (
            SELECT properties FROM event
            WHERE environment_id = ${environmentId} AND session_id = ls.session_id AND name = '$pageview'
            ORDER BY ts, received_at LIMIT 1
          ) fp ON TRUE
          ORDER BY p.last_seen_at DESC, p.visitor_id DESC`
        const page = rows.slice(0, VISITORS_PAGE_SIZE)
        const last = page.at(-1)
        return {
          visitors: page.map((row) => ({
            visitorId: row.visitorId,
            identified: row.identified,
            displayName: row.displayName,
            firstSeenAt: DateTime.fromDateUnsafe(row.firstSeenAt),
            lastSeenAt: DateTime.fromDateUnsafe(row.lastSeenAt),
            sessions: row.sessions,
            events: row.events,
            country: row.country,
            device: row.device,
            browser: row.browser,
            referringDomain: row.referringDomain,
            utmSource: row.utmSource
          })),
          nextCursor: rows.length > VISITORS_PAGE_SIZE && last ? `${last.lastSeenAt.toISOString()}_${last.visitorId}` : null
        } satisfies VisitorList
      }))

    const visitorProfile = visitorReport("visitorProfile", (request: VisitorRequest<{}>) =>
      Effect.gen(function*() {
        const { environment, totals } = yield* checkVisitor(request)
        const { visitorId } = request
        const { timeZone } = environment
        const today = localDate(yield* DateTime.now, timeZone)
        const firstDay = addDays(today, -(VISITOR_ACTIVITY_DAYS - 1))
        const activity = yield* sql<{ readonly date: string; readonly events: number }>`
          SELECT to_char(d.day, 'YYYY-MM-DD') AS date, coalesce(c.events, 0)::int AS events
          FROM generate_series(${firstDay}::date, ${today}::date, interval '1 day') AS d(day)
          LEFT JOIN (
            SELECT (ts AT TIME ZONE ${timeZone})::date AS day, count(*) AS events
            FROM event
            WHERE environment_id = ${environment.id} AND visitor_id = ${visitorId} AND ${notEngagement}
              AND ts >= (${firstDay}::date::timestamp AT TIME ZONE ${timeZone})
            GROUP BY 1
          ) c ON c.day = d.day::date
          ORDER BY d.day`
        const eventNames = yield* sql<{ readonly name: string; readonly count: number }>`
          SELECT name, count(*)::int AS count FROM event
          WHERE environment_id = ${environment.id} AND visitor_id = ${visitorId} AND ${notEngagement}
          GROUP BY name
          ORDER BY count DESC, name`
        return {
          visitorId,
          ...(yield* identityOf(environment.projectId, visitorId)),
          firstSeenAt: DateTime.fromDateUnsafe(totals.firstSeenAt),
          lastSeenAt: DateTime.fromDateUnsafe(totals.lastSeenAt),
          sessions: totals.sessions,
          events: totals.events,
          activity,
          eventNames
        }
      }))

    const visitorSessions = visitorReport(
      "visitorSessions",
      (request: VisitorRequest<VisitorSessionsQuery>) =>
        Effect.gen(function*() {
          const { environment } = yield* checkVisitor(request)
          return yield* pageOfSessions(
            environment.id,
            sql``,
            sql`SELECT DISTINCT session_id FROM event
                WHERE environment_id = ${environment.id} AND visitor_id = ${request.visitorId} AND session_id IS NOT NULL`,
            request.query.cursor
          )
        })
    )

    return Queries.of({
      projectNumbers,
      overview,
      top,
      liveVisitors,
      pageviewCount,
      breakdown,
      eventPropertyKeys,
      customEvents,
      customEvent,
      customEventBreakdown,
      customEventStats,
      sessions,
      session,
      visitors: visitorList,
      visitorProfile,
      visitorSessions
    })
  }))
}

type VisitorErrors = EnvironmentNotFound | VisitorsNeedPersistentMode | VisitorNotFound

/**
 * The UTM reports read `$utm_source` and friends, which Enrichment derives from the Pageview's
 * URL, or else a plain `utm_source` Event property sent by an app.
 */
const UTM_TAGS = { utmSources: "utm_source", utmMediums: "utm_medium", utmCampaigns: "utm_campaign" } as const

const AUDIENCE = { countries: "$country", browsers: "$browser", oses: "$os", devices: "$device" } as const

/** The live counter's window. */
const LIVE_MINUTES = 30

interface NumbersRow {
  readonly visitors: number
  readonly pageviews: number
  readonly sessions: number
  readonly bounceRate: number | null
  readonly visitDuration: number | null
}

const toNumbers = (row: NumbersRow | undefined): OverviewNumbers => ({
  visitors: row?.visitors ?? 0,
  pageviews: row?.pageviews ?? 0,
  sessions: row?.sessions ?? 0,
  bounceRate: row?.bounceRate ?? null,
  visitDuration: row?.visitDuration ?? null
})

const emptyStats: NumericStats = { count: 0, average: null, sum: null, min: null, max: null, median: null }

/** A ranked-list row, as `top` selects it. */
interface TopRowRow {
  readonly value: string | null
  readonly visitors: number
  readonly pageviews: number | null
  readonly bounceRate: number | null
  readonly exitRate: number | null
  readonly timeOnPage: number | null
}

/** A ranked-list row, with only the optional columns its report fills in. */
const toTopRow = (kind: TopReport, { value, visitors, pageviews, bounceRate, exitRate, timeOnPage }: TopRowRow): TopRow =>
  kind === "pages"
    ? { value, visitors, pageviews: pageviews ?? 0, bounceRate, exitRate: exitRate ?? 0, timeOnPage }
    : { value, visitors, bounceRate }

/** A Session's summary row, as `sessionSummary` selects it. */
interface SessionRow {
  readonly id: string
  readonly startedAt: Date
  readonly lastSeenAt: Date
  readonly events: number
  readonly pageviews: number
  readonly custom: number
  readonly duration: number | null
  readonly country: string | null
  readonly device: string | null
  readonly browser: string | null
  readonly os: string | null
  readonly visitorId: string | null
  readonly entryPage: string | null
  readonly lastPage: string | null
  readonly referringDomain: string | null
  readonly referrer: string | null
  readonly utmSource: string | null
  readonly utmMedium: string | null
  readonly utmCampaign: string | null
}

interface VisitorRow {
  readonly visitorId: string
  readonly identified: boolean
  readonly displayName: string | null
  readonly firstSeenAt: Date
  readonly lastSeenAt: Date
  readonly sessions: number
  readonly events: number
  readonly country: string | null
  readonly device: string | null
  readonly browser: string | null
  readonly referringDomain: string | null
  readonly utmSource: string | null
}

/** Under this many minutes since the last Event, the Visitor counts as active. */
const ACTIVE_MINUTES = 5

const sessionStatus = (lastSeenAt: Date, now: DateTime.Utc): SessionStatus => {
  const minutes = (DateTime.toEpochMillis(now) - lastSeenAt.getTime()) / 60_000
  return minutes < ACTIVE_MINUTES ? "active" : minutes <= SESSION_TIMEOUT_MINUTES ? "idle" : "ended"
}

const toSummary = (row: SessionRow, now: DateTime.Utc): SessionSummary => ({
  id: row.id,
  startedAt: DateTime.fromDateUnsafe(row.startedAt),
  lastSeenAt: DateTime.fromDateUnsafe(row.lastSeenAt),
  duration: row.duration,
  events: row.events,
  bounce: row.pageviews === 1 && row.custom === 0,
  entryPage: row.entryPage,
  lastPage: row.lastPage,
  referringDomain: row.referringDomain,
  utmSource: row.utmSource,
  country: row.country,
  device: row.device,
  status: sessionStatus(row.lastSeenAt, now)
})

/** A Recent sessions cursor (`SESSIONS_CURSOR`): the last row's activity time and ID, so the next page starts after it. */
const formatCursor = (row: SessionRow) => `${row.lastSeenAt.toISOString()}_${row.id}`

/** The schema has checked the cursor's shape (`SESSIONS_CURSOR` or `VISITORS_CURSOR`: an ISO time, `_`, an ID). */
const parseCursor = (cursor: string) => {
  const i = cursor.indexOf("_")
  return { lastSeenAt: new Date(cursor.slice(0, i)), id: cursor.slice(i + 1) }
}
