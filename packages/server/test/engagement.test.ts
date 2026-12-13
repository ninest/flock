// Bounce rate, "Left from here" and time on page in the breakdowns, from hand-built Sessions.
import { assert, layer } from "@effect/vitest"
import type { EventPropertyFilter, IngestEvent } from "@flock/shared"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { customEvent, engagement, Harness, visit } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))
const day = (filters?: ReadonlyArray<EventPropertyFilter>) => ({
  period: "custom" as const,
  from: "2026-03-01",
  to: "2026-03-01",
  ...(filters ? { filters } : {})
})

const DE = "203.0.113.7"
const US = "198.51.100.23"
const geoIp = { [DE]: "DE", [US]: "US" }
const CHROME_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"

layer(Harness.layer({ geoIp }))("Engagement on pages", (it) => {
  it.effect("Pages carry bounce rate by entry, Left from here and time on page", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (ip: string, ...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip })
      // Session 1: / (read 50s) -> /pricing (read 100s) -> /signup (read 40s).
      const s1 = [visit("/"), visit("/pricing"), visit("/signup")] as const
      yield* at("2026-03-01T09:00:00Z")
      yield* send("198.51.100.1", s1[0])
      yield* at("2026-03-01T09:01:00Z")
      yield* send("198.51.100.1", engagement(s1[0], 50), s1[1])
      yield* at("2026-03-01T09:03:00Z")
      yield* send("198.51.100.1", engagement(s1[1], 100), s1[2], engagement(s1[2], 40))
      // Session 2: a Bounce on /, with no Engaged time.
      yield* at("2026-03-01T09:00:00Z")
      yield* send("198.51.100.2", visit("/"))
      // Session 3: /pricing (read 80s) -> / (read 20s).
      const s3 = [visit("/pricing"), visit("/")] as const
      yield* send("198.51.100.3", s3[0])
      yield* at("2026-03-01T09:02:00Z")
      yield* send("198.51.100.3", engagement(s3[0], 80), s3[1], engagement(s3[1], 20))
      // Session 4: a Bounce on /pricing.
      yield* at("2026-03-01T10:00:00Z")
      yield* send("198.51.100.4", visit("/pricing"))
      // Session 5: /pricing then a Custom event: not a Bounce, and /pricing is still its last Pageview.
      yield* at("2026-03-01T11:00:00Z")
      yield* send("198.51.100.5", visit("/pricing"))
      yield* at("2026-03-01T11:05:00Z")
      yield* send("198.51.100.5", customEvent("signup_clicked"))

      assert.deepStrictEqual((yield* h.top(production!.id, "pages", day())).rows, [
        // Entered by Sessions 3, 4, 5 (one Bounce); left from 2 of 4 Pageviews; read 100s and 80s (Sessions 1 and 3).
        { value: "/pricing", visitors: 4, pageviews: 4, bounceRate: 1 / 3, exitRate: 0.5, timeOnPage: 90 },
        // Entered by Sessions 1, 2 (one Bounce); left from 2 of 3; read 50s and 20s (Sessions 1 and 3).
        { value: "/", visitors: 3, pageviews: 3, bounceRate: 0.5, exitRate: 2 / 3, timeOnPage: 35 },
        // Never an entry, always the last Pageview: no bounce rate, but read 40s.
        { value: "/signup", visitors: 1, pageviews: 1, bounceRate: null, exitRate: 1, timeOnPage: 40 }
      ])
    }))

  it.effect("the date range and Filters apply", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (ip: string, ...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip })
      // DE: / (read 30s) -> /pricing. US: a Bounce on /.
      const deHome = visit("/")
      yield* at("2026-03-01T09:00:00Z")
      yield* send(DE, deHome)
      yield* send(US, visit("/"))
      yield* at("2026-03-01T09:00:30Z")
      yield* send(DE, engagement(deHome, 30), visit("/pricing"))
      // The next day, outside the range: another Bounce on / from DE.
      yield* at("2026-03-02T09:00:00Z")
      yield* send(DE, visit("/"))

      assert.deepStrictEqual((yield* h.top(production!.id, "pages", day())).rows, [
        { value: "/", visitors: 2, pageviews: 2, bounceRate: 0.5, exitRate: 0.5, timeOnPage: 30 },
        { value: "/pricing", visitors: 1, pageviews: 1, bounceRate: null, exitRate: 1, timeOnPage: null }
      ])
      const us = day([{ eventProperty: "$country", op: "is", value: "US" }])
      assert.deepStrictEqual((yield* h.top(production!.id, "pages", us)).rows, [
        { value: "/", visitors: 1, pageviews: 1, bounceRate: 1, exitRate: 1, timeOnPage: null }
      ])
    }))

  it.effect("a $path Filter counts a page's Pageviews but reads the rest of their Sessions for its columns", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (ip: string, ...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip })
      // Session 1: / -> /pricing (read 120s) -> /signup.
      const pricingView = visit("/pricing")
      yield* at("2026-03-01T09:00:00Z")
      yield* send("198.51.100.1", visit("/"))
      yield* at("2026-03-01T09:01:00Z")
      yield* send("198.51.100.1", pricingView)
      yield* at("2026-03-01T09:03:00Z")
      yield* send("198.51.100.1", engagement(pricingView, 120), visit("/signup"))
      // Session 2: enters on /pricing, then a Custom event: not a Bounce, and left from /pricing.
      yield* at("2026-03-01T10:00:00Z")
      yield* send("198.51.100.2", visit("/pricing"))
      yield* at("2026-03-01T10:05:00Z")
      yield* send("198.51.100.2", customEvent("signup_clicked"))

      // Entered by Session 2 only (no Bounce); left from 1 of 2 Pageviews; 120s in Session 1.
      const pricing = { value: "/pricing", visitors: 2, pageviews: 2, bounceRate: 0, exitRate: 0.5, timeOnPage: 120 }
      const rows = (yield* h.top(production!.id, "pages", day())).rows
      assert.deepStrictEqual(rows.find((row) => row.value === "/pricing"), pricing)
      const onPricing = day([{ eventProperty: "$path", op: "is", value: "/pricing" }])
      assert.deepStrictEqual((yield* h.top(production!.id, "pages", onPricing)).rows, [pricing])
    }))

  it.effect("a Filter chooses Sessions, but whether one is a Bounce reads all its Events", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (ip: string, ...events: ReadonlyArray<IngestEvent>) => h.ingest(production!.key, events, { ip })
      // On Feb 28 (the previous period) and on Mar 1: / -> /pricing, one Session each; only one
      // of its Events is on /pricing.
      for (const date of ["2026-02-28", "2026-03-01"]) {
        yield* at(`${date}T09:00:00Z`)
        yield* send("198.51.100.1", visit("/"))
        yield* at(`${date}T09:01:00Z`)
        yield* send("198.51.100.1", visit("/pricing"))
      }
      yield* at("2026-03-02T12:00:00Z")

      const onPricing = day([{ eventProperty: "$path", op: "is", value: "/pricing" }])
      const overview = yield* h.overview(production!.id, onPricing)
      assert.deepStrictEqual([overview.totals.sessions, overview.totals.bounceRate], [1, 0])
      assert.deepStrictEqual([overview.previous.totals.sessions, overview.previous.totals.bounceRate], [1, 0])
      assert.deepStrictEqual(overview.series.find((b) => b.sessions > 0)?.bounceRate, 0)
      // The Session entered on /, not on the Pageview the Filter matched.
      assert.deepStrictEqual((yield* h.top(production!.id, "entryPages", onPricing)).rows, [
        { value: "/", visitors: 1, bounceRate: 0 }
      ])
    }))
})

layer(Harness.layer({ geoIp }))("Engagement on sources and devices", (it) => {
  it.effect("referrer, UTM, entry page and device rows carry the share of their Sessions that are a Bounce", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (ip: string, userAgent: string | undefined, ...events: ReadonlyArray<IngestEvent>) =>
        h.ingest(production!.key, events, userAgent === undefined ? { ip } : { ip, userAgent })
      const hn = "https://news.ycombinator.com/"
      yield* at("2026-03-01T09:00:00Z")
      // From Hacker News, newsletter-tagged: one Bounce (on a phone), one Session that goes on.
      yield* send("198.51.100.1", SAFARI_IPHONE, visit("/?utm_source=newsletter", hn))
      yield* send("198.51.100.2", undefined, visit("/?utm_source=newsletter", hn))
      // Direct: two Bounces (one on a phone) and one Session that goes on.
      yield* send("198.51.100.3", SAFARI_IPHONE, visit("/pricing"))
      yield* send("198.51.100.4", undefined, visit("/pricing"))
      yield* send("198.51.100.5", undefined, visit("/pricing"))
      yield* at("2026-03-01T09:01:00Z")
      yield* send("198.51.100.2", undefined, visit("/pricing"))
      yield* send("198.51.100.5", undefined, customEvent("signup_clicked"))

      const rows = (report: "referrers" | "utmSources" | "entryPages" | "devices") =>
        h.top(production!.id, report, day()).pipe(Effect.map((top) => top.rows))
      assert.deepStrictEqual(yield* rows("referrers"), [
        { value: null, visitors: 3, bounceRate: 2 / 3 },
        { value: "news.ycombinator.com", visitors: 2, bounceRate: 0.5 }
      ])
      assert.deepStrictEqual(yield* rows("utmSources"), [{ value: "newsletter", visitors: 2, bounceRate: 0.5 }])
      assert.deepStrictEqual(yield* rows("entryPages"), [
        { value: "/pricing", visitors: 3, bounceRate: 2 / 3 },
        { value: "/", visitors: 2, bounceRate: 0.5 }
      ])
      // The harness's default browser has no device; the phones are both Bounces.
      assert.deepStrictEqual(yield* rows("devices"), [
        { value: null, visitors: 3, bounceRate: 1 / 3 },
        { value: "mobile", visitors: 2, bounceRate: 1 }
      ])
    }))

  it.effect("a device's bounce rate is over the Sessions with any Event on it, Custom events alone included", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const send = (ip: string, userAgent: string, ...events: ReadonlyArray<IngestEvent>) =>
        h.ingest(production!.key, events, { ip, userAgent })
      yield* at("2026-03-01T09:00:00Z")
      // Phones: a Session of one Custom event (no Pageview, so not a Bounce), and a Bounce on /.
      yield* send("198.51.100.1", SAFARI_IPHONE, customEvent("app_opened"))
      yield* send("198.51.100.2", SAFARI_IPHONE, visit("/"))
      // Desktop: a Session of two Custom events and no Pageview, so no Bounce.
      yield* send("198.51.100.3", CHROME_WINDOWS, customEvent("app_opened"), customEvent("signup_clicked"))

      assert.deepStrictEqual((yield* h.top(production!.id, "devices", day())).rows, [
        { value: "mobile", visitors: 2, bounceRate: 0.5 },
        { value: "desktop", visitors: 1, bounceRate: 0 }
      ])
    }))
})
