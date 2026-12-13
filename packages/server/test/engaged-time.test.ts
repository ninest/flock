// Engaged time (ADR 0008): `$engagement` Built-in events measure how long a Pageview was visible,
// join their Pageview's Session and make visit duration and time on page.
import { assert, layer } from "@effect/vitest"
import type { IngestEvent } from "@flock/shared"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { customEvent, engagement, Harness, visit } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))
const day = { period: "custom" as const, from: "2026-03-01", to: "2026-03-01" }

layer(Harness.layer())("Engaged time", (it) => {
  it.effect("a one-page visit's visit duration is the sum of its Engaged time, and it is still a Bounce", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip: "198.51.100.1" })
      const article = visit("/article")
      yield* at("2026-03-01T09:00:00Z")
      yield* send(article)
      yield* at("2026-03-01T09:01:00Z")
      yield* send(engagement(article, 30))
      yield* at("2026-03-01T09:05:00Z")
      yield* send(engagement(article, 10))

      const { totals } = yield* h.overview(production!.id, day)
      assert.deepStrictEqual(
        [totals.visitors, totals.pageviews, totals.sessions, totals.bounceRate, totals.visitDuration],
        [1, 1, 1, 1, 40]
      )
    }))

  it.effect("a $engagement 45 minutes after its Pageview extends that Session instead of starting one", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip: "198.51.100.1" })
      const article = visit("/article")
      yield* at("2026-03-01T09:00:00Z")
      yield* send(article)
      yield* at("2026-03-01T09:45:00Z")
      yield* send(engagement(article, 45 * 60))
      // Within 30 minutes of the read's end, so the same Session.
      yield* at("2026-03-01T10:00:00Z")
      yield* send(visit("/next"))

      const { sessions } = yield* h.sessions(production!.id, day)
      assert.deepStrictEqual(sessions.map((s) => [s.entryPage, s.lastPage, s.events, s.duration]), [["/article", "/next", 2, 2700]])
    }))

  it.effect("in cookieless mode a $engagement from a new IP still joins its Pageview's Visitor and Session", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const article = visit("/article")
      yield* at("2026-03-01T09:00:00Z")
      yield* h.ingest(production!.key, [article], { ip: "198.51.100.1" })
      yield* at("2026-03-01T09:02:00Z")
      yield* h.ingest(production!.key, [engagement(article, 90)], { ip: "203.0.113.9" })

      const { totals } = yield* h.overview(production!.id, day)
      assert.deepStrictEqual([totals.visitors, totals.sessions, totals.visitDuration], [1, 1, 90])
    }))

  it.effect("a $engagement for a Pageview Flock never received is dropped, and a repeated one counts once", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip: "198.51.100.1" })
      const article = visit("/article")
      yield* at("2026-03-01T09:00:00Z")
      yield* send(article)
      yield* at("2026-03-01T09:01:00Z")
      const once = engagement(article, 20)
      yield* send(once)
      yield* send(once)
      yield* send(engagement(visit("/never-sent"), 50))

      const { totals } = yield* h.overview(production!.id, day)
      assert.deepStrictEqual([totals.visitors, totals.sessions, totals.visitDuration], [1, 1, 20])
    }))

  it.effect("the Session timeline folds each $engagement into its Pageview's Engaged time", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip: "198.51.100.1" })
      const home = visit("/")
      const pricing = visit("/pricing")
      yield* at("2026-03-01T09:00:00Z")
      yield* send(home)
      yield* at("2026-03-01T09:00:30Z")
      yield* send(engagement(home, 25), customEvent("signup_clicked"))
      yield* at("2026-03-01T09:01:00Z")
      yield* send(engagement(home, 5), pricing)

      const [summary] = (yield* h.sessions(production!.id, day)).sessions
      assert.deepStrictEqual([summary!.events, summary!.duration, summary!.bounce], [3, 30, false])
      const { timeline } = yield* h.session(production!.id, summary!.id)
      assert.deepStrictEqual(timeline.map((e) => [e.name, e.engagedTime]), [
        ["$pageview", 30],
        ["signup_clicked", null],
        ["$pageview", null]
      ])
    }))

  it.effect("time on page and visit duration average only the Pageviews and Sessions with Engaged time", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (ip: string, ...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip })
      yield* at("2026-03-01T09:00:00Z")
      // Session 1: /article read 60s, then /about read 20s.
      const article = visit("/article")
      const about = visit("/about")
      yield* send("198.51.100.1", article)
      yield* send("198.51.100.1", engagement(article, 60), about)
      yield* send("198.51.100.1", engagement(about, 20))
      // Session 2: /article with no Engaged time (say, an old script), left out of both averages.
      yield* send("198.51.100.2", visit("/article"))

      const { totals } = yield* h.overview(production!.id, day)
      assert.deepStrictEqual([totals.sessions, totals.bounceRate, totals.visitDuration], [2, 0.5, 80])
      assert.deepStrictEqual((yield* h.top(production!.id, "pages", day)).rows.map((r) => [r.value, r.pageviews, r.timeOnPage]), [
        ["/article", 2, 60],
        ["/about", 1, 20]
      ])
    }))

  it.effect("without any Engaged time in range, visit duration and time on page are null", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      yield* at("2026-03-01T09:00:00Z")
      yield* h.ingest(production!.key, [visit("/")], { ip: "198.51.100.1" })
      yield* at("2026-03-01T09:01:00Z")
      yield* h.ingest(production!.key, [visit("/pricing")], { ip: "198.51.100.1" })

      assert.strictEqual((yield* h.overview(production!.id, day)).totals.visitDuration, null)
      assert.deepStrictEqual((yield* h.top(production!.id, "pages", day)).rows.map((r) => r.timeOnPage), [null, null])
    }))

  it.effect("in persistent mode a $engagement joins its Pageview's Visitor and their counts leave it out", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      yield* h.client.projects.update({ params: { projectId: project.id }, payload: { trackingMode: "persistent" } })
      const [production] = project.environments
      const environmentId = production!.id
      const article = { ...visit("/article"), distinct_id: "device-1" }
      yield* at("2026-03-01T09:00:00Z")
      yield* h.ingest(production!.key, [article], { ip: "198.51.100.1" })
      yield* at("2026-03-01T09:01:00Z")
      yield* h.ingest(production!.key, [{ ...engagement(article, 50), distinct_id: "device-1" }], { ip: "198.51.100.1" })

      const profile = yield* h.client.visitors.profile({ params: { environmentId, visitorId: "device-1" } })
      assert.deepStrictEqual([profile.sessions, profile.events, profile.eventNames], [1, 1, [{ name: "$pageview", count: 1 }]])
      assert.deepStrictEqual(profile.activity.find((d) => d.date === "2026-03-01")?.events, 1)
      const { visitors } = yield* h.client.visitors.list({ params: { environmentId }, query: day })
      assert.deepStrictEqual(visitors.map((v) => [v.visitorId, v.events]), [["device-1", 1]])
      const { sessions } = yield* h.client.visitors.sessions({ params: { environmentId, visitorId: "device-1" }, query: {} })
      assert.deepStrictEqual(sessions.map((s) => [s.events, s.duration]), [[1, 50]])
    }))

  it.effect("a $engagement without a Pageview UUID or with Engaged time that isn't whole non-negative milliseconds is rejected", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const article = visit("/article")
      const withProperties = (properties: Record<string, unknown>): IngestEvent =>
        ({ uuid: crypto.randomUUID(), name: "$engagement", properties: properties as IngestEvent["properties"] })
      yield* at("2026-03-01T09:00:00Z")
      const result = yield* h.ingest(production!.key, [
        article,
        withProperties({ $engaged_ms: 1000 }),
        withProperties({ $pageview_id: "not-a-uuid", $engaged_ms: 1000 }),
        withProperties({ $pageview_id: article.uuid, $engaged_ms: -1 }),
        withProperties({ $pageview_id: article.uuid, $engaged_ms: 1.5 }),
        withProperties({ $pageview_id: article.uuid, $engaged_ms: "1000" }),
        withProperties({ $pageview_id: article.uuid, $engaged_ms: 1000, $name: "x" }),
        withProperties({ $pageview_id: article.uuid, $engaged_ms: 1000 })
      ], { ip: "198.51.100.1" })
      assert.deepStrictEqual([result.accepted, result.rejected.map((r) => r.index)], [2, [1, 2, 3, 4, 5, 6]])
    }))

  it.effect("a $engagement that stretches its Session over a later one joins them, as any Event within 30 minutes does", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip: "198.51.100.1" })
      // /a at 09:00, /b at 09:35 (another tab, a new Session), then /a's Engaged time arrives at 09:45.
      const a = visit("/a")
      yield* at("2026-03-01T09:00:00Z")
      yield* send(a)
      yield* at("2026-03-01T09:35:00Z")
      yield* send(visit("/b"))
      assert.strictEqual((yield* h.sessions(production!.id, day)).sessions.length, 2)
      yield* at("2026-03-01T09:45:00Z")
      yield* send(engagement(a, 40 * 60))

      const { sessions } = yield* h.sessions(production!.id, day)
      assert.deepStrictEqual(sessions.map((s) => [s.entryPage, s.lastPage, s.events, s.duration]), [["/a", "/b", 2, 2400]])
      const { timeline } = yield* h.session(production!.id, sessions[0]!.id)
      assert.deepStrictEqual(timeline.map((e) => [e.properties.$url, e.engagedTime]), [
        ["https://example.com/a", 2400],
        ["https://example.com/b", null]
      ])
    }))

  it.effect("a $engagement dropped for an unknown Pageview isn't accepted, so a retry after the Pageview arrives counts", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip: "198.51.100.1" })
      const article = visit("/article")
      const early = engagement(article, 15)
      yield* at("2026-03-01T09:00:00Z")
      assert.deepStrictEqual(yield* send(early), { accepted: 0, rejected: [] })
      yield* send(article)
      yield* at("2026-03-01T09:00:30Z")
      assert.deepStrictEqual(yield* send(early), { accepted: 1, rejected: [] })
      assert.strictEqual((yield* h.overview(production!.id, day)).totals.visitDuration, 15)
    }))

  it.effect("a Session counts in the range of its Pageviews, not of a $engagement that arrives after the range ends", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip: "198.51.100.1" })
      const late = visit("/late")
      yield* at("2026-02-28T23:55:00Z")
      yield* send(late)
      yield* at("2026-03-01T00:10:00Z")
      yield* send(engagement(late, 15 * 60))

      const { totals } = yield* h.overview(production!.id, day)
      assert.deepStrictEqual([totals.visitors, totals.pageviews, totals.sessions, totals.visitDuration], [0, 0, 0, null])
      assert.deepStrictEqual((yield* h.sessions(production!.id, day)).sessions, [])
      const before = yield* h.overview(production!.id, { period: "custom", from: "2026-02-28", to: "2026-02-28" })
      assert.deepStrictEqual([before.totals.sessions, before.totals.visitDuration], [1, 900])
    }))

  it.effect("Custom event reports leave out $engagement", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const article = visit("/article")
      yield* at("2026-03-01T09:00:00Z")
      yield* h.ingest(production!.key, [article, engagement(article, 30), customEvent("signup")], { ip: "198.51.100.1" })

      const list = yield* h.client.customEvents.list({ params: { environmentId: production!.id }, query: day })
      assert.deepStrictEqual(list.events.map((e) => e.name), ["signup"])
    }))
})
