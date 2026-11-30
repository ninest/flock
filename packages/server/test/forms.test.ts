// Forms: owners declare Forms on a Project, sites send Submissions to them from an allowed Origin,
// and Members read the Submissions per Environment (ADR 0006).
import { assert, layer } from "@effect/vitest"
import type { NewFormField, Project } from "@flock/shared"
import { DateTime, Effect } from "effect"
import { TestClock } from "effect/testing"
import { Harness, pageview } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))

const SITE = "https://example.com"

/** Seeds a Member and returns their browser, signed in. */
const signedIn = (email: string) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const password = `${email}-password`
    yield* h.seedMember({ email, password })
    const browser = yield* h.browser()
    yield* browser.signIn({ email, password })
    return browser
  })

const subscriberFields: ReadonlyArray<NewFormField> = [
  { name: "email", type: "email", required: true },
  { name: "reason", type: "text", maxLength: 20 }
]

/** A Project whose Environments allow `SITE`, with a `subscribers` Form. */
const projectWithForm = (options: { readonly environments?: ReadonlyArray<string>; readonly fields?: ReadonlyArray<NewFormField> } = {}) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const project = yield* h.createProject({ environments: options.environments ?? [] })
    for (const environment of project.environments) {
      yield* h.client.environments.update({ params: { environmentId: environment.id }, payload: { allowedOrigins: ["example.com"] } })
    }
    yield* h.client.forms.create({
      params: { projectId: project.id },
      payload: { name: "subscribers", label: "Subscribers", fields: options.fields ?? subscriberFields }
    })
    return project
  })

interface SubmitOptions {
  readonly origin?: string | null
  readonly ip?: string
  readonly userAgent?: string
  readonly form?: string
}

/** POSTs a Submission like the browser script: JSON as text/plain, with an Origin header (`SITE` unless given). */
const submit = (key: string, body: unknown, options: SubmitOptions = {}) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const headers = new Headers({ "content-type": "text/plain" })
    const origin = options.origin === undefined ? SITE : options.origin
    if (origin !== null) headers.set("origin", origin)
    if (options.ip !== undefined) headers.set("x-forwarded-for", options.ip)
    if (options.userAgent !== undefined) headers.set("user-agent", options.userAgent)
    const response = yield* Effect.promise(() =>
      h.fetch(`/api/forms/${key}/${options.form ?? "subscribers"}/submissions`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body)
      })
    )
    const json = yield* Effect.promise(() => response.json() as Promise<Record<string, unknown>>)
    return { status: response.status, body: json }
  })

interface PostOptions extends SubmitOptions {
  readonly referer?: string | null
}

/** POSTs a plain HTML `<form>`: form-encoded, with an Origin and a Referer (a page on `SITE` unless given). */
const post = (key: string, fields: Record<string, string>, options: PostOptions = {}) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" })
    const origin = options.origin === undefined ? SITE : options.origin
    if (origin !== null) headers.set("origin", origin)
    const referer = options.referer === undefined ? `${SITE}/subscribe` : options.referer
    if (referer !== null) headers.set("referer", referer)
    const response = yield* Effect.promise(() =>
      h.fetch(`/api/forms/${key}/${options.form ?? "subscribers"}/submissions`, {
        method: "POST",
        headers,
        body: new URLSearchParams(fields).toString(),
        redirect: "manual"
      })
    )
    return { status: response.status, location: response.headers.get("location") }
  })

const listSubmissions = (project: Project, environment = 0) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const list = yield* h.client.forms.submissions({
      params: { environmentId: project.environments[environment]!.id, formName: "subscribers" },
      query: {}
    })
    return list.submissions
  })

layer(Harness.layer({ geoIp: { "203.0.113.7": "DE" } }))("Forms", (it) => {
  it.effect("an owner creates a Form with fields of every type, and it is listed on the Project", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      yield* at("2026-03-01T10:00:00Z")

      const created = yield* h.client.forms.create({
        params: { projectId: project.id },
        payload: {
          name: "kitchen-sink",
          label: "Kitchen sink",
          fields: [
            { name: "title", type: "text", required: true, maxLength: 50, private: false },
            { name: "body", type: "long_text" },
            { name: "email", type: "email", required: true },
            { name: "website", type: "url" },
            { name: "rating", type: "number" },
            { name: "agree", type: "checkbox" },
            { name: "extra_data", type: "json" }
          ]
        }
      })
      assert.deepStrictEqual(
        { name: created.name, label: created.label, fields: created.fields, createdAt: DateTime.formatIso(created.createdAt) },
        {
          name: "kitchen-sink",
          label: "Kitchen sink",
          fields: [
            { name: "title", type: "text", required: true, maxLength: 50, private: false, removed: false },
            { name: "body", type: "long_text", required: false, maxLength: 5000, private: false, removed: false },
            { name: "email", type: "email", required: true, maxLength: null, private: false, removed: false },
            { name: "website", type: "url", required: false, maxLength: null, private: false, removed: false },
            { name: "rating", type: "number", required: false, maxLength: null, private: false, removed: false },
            { name: "agree", type: "checkbox", required: false, maxLength: null, private: false, removed: false },
            { name: "extra_data", type: "json", required: false, maxLength: null, private: false, removed: false }
          ],
          createdAt: "2026-03-01T10:00:00.000Z"
        }
      )

      const forms = yield* h.client.forms.list({ params: { projectId: project.id } })
      assert.deepStrictEqual(forms, [created])
      const one = yield* h.client.forms.get({ params: { projectId: project.id, formName: "kitchen-sink" } })
      assert.deepStrictEqual(one, created)
    }))

  it.effect("a valid Submission is kept in the Environment of its key, and Members read them newest first", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm({ environments: ["production", "dev"] })
      const [production, dev] = project.environments
      yield* at("2026-03-01T10:00:00Z")
      const first = yield* submit(production!.key, {
        values: { email: "ada@example.com", reason: "Curious" },
        pageUrl: "https://example.com/blog/hello"
      }, { ip: "203.0.113.7", userAgent: "Mozilla/5.0 (Macintosh) Safari/605.1.15" })
      assert.strictEqual(first.status, 200)
      yield* at("2026-03-01T10:05:00Z")
      const second = yield* submit(production!.key, { values: { email: "bob@example.com" } })
      yield* submit(dev!.key, { values: { email: "test@example.com" } })

      const submissions = yield* listSubmissions(project)
      assert.deepStrictEqual(
        submissions.map((s) => ({ ...s, id: s.id as string, receivedAt: DateTime.formatIso(s.receivedAt) })),
        [
          { id: second.body.id as string, receivedAt: "2026-03-01T10:05:00.000Z", values: { email: "bob@example.com" }, status: "held", pageUrl: null, country: null, visitorId: null, sessionId: null },
          {
            id: first.body.id as string,
            receivedAt: "2026-03-01T10:00:00.000Z",
            values: { email: "ada@example.com", reason: "Curious" },
            status: "held",
            pageUrl: "https://example.com/blog/hello",
            country: "DE",
            visitorId: null,
            sessionId: null
          }
        ]
      )
      const inDev = yield* listSubmissions(project, 1)
      assert.deepStrictEqual(inDev.map((s) => s.values), [{ email: "test@example.com" }])
    }))

  it.effect("Submissions are refused from a disallowed Origin, without an Origin, and by an Environment with no allowed origins", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm({ environments: ["production", "dev"] })
      const [production, dev] = project.environments
      yield* h.client.environments.update({ params: { environmentId: dev!.id }, payload: { allowedOrigins: [] } })
      const values = { values: { email: "ada@example.com" } }

      const fromElsewhere = yield* submit(production!.key, values, { origin: "https://evil.example.net" })
      const withoutOrigin = yield* submit(production!.key, values, { origin: null })
      const emptyAllowlist = yield* submit(dev!.key, values)
      for (const refused of [fromElsewhere, withoutOrigin, emptyAllowlist]) {
        assert.deepStrictEqual([refused.status, refused.body._tag], [403, "OriginNotAllowed"])
      }
      const fromSite = yield* submit(production!.key, values, { origin: "https://example.com" })
      assert.strictEqual(fromSite.status, 200)

      assert.strictEqual((yield* listSubmissions(project)).length, 1)
      assert.strictEqual((yield* listSubmissions(project, 1)).length, 0)
    }))

  it.effect("an unknown key or Form name is refused", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm()
      const badKey = yield* submit("pk_production_nope", { values: { email: "ada@example.com" } })
      assert.deepStrictEqual([badKey.status, badKey.body._tag], [403, "UnknownKey"])
      const badForm = yield* submit(project.environments[0]!.key, { values: {} }, { form: "nope" })
      assert.deepStrictEqual([badForm.status, badForm.body._tag], [404, "FormNotFound"])
    }))

  it.effect("a Submission that doesn't fit the Form is refused with an error naming the field, and nothing is kept", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm({
        fields: [
          { name: "email", type: "email", required: true },
          { name: "reason", type: "text", maxLength: 5 },
          { name: "bio", type: "long_text" },
          { name: "website", type: "url" },
          { name: "rating", type: "number" },
          { name: "agree", type: "checkbox", required: true },
          { name: "extra", type: "json" }
        ]
      })
      const key = project.environments[0]!.key
      const valid = { email: "ada@example.com", agree: true }
      const cases: ReadonlyArray<readonly [Record<string, unknown>, string, string]> = [
        [{ ...valid, nickname: "ada" }, "unknown_field", "nickname"],
        [{ agree: true }, "required", "email"],
        [{ ...valid, email: "" }, "required", "email"],
        [{ email: "ada@example.com" }, "required", "agree"],
        [{ ...valid, agree: false }, "required", "agree"],
        [{ ...valid, email: "not-an-email" }, "wrong_type", "email"],
        [{ ...valid, reason: 42 }, "wrong_type", "reason"],
        [{ ...valid, reason: "toolong" }, "too_long", "reason"],
        [{ ...valid, bio: "x".repeat(5001) }, "too_long", "bio"],
        [{ ...valid, website: "javascript:alert(1)" }, "wrong_type", "website"],
        [{ ...valid, rating: "5" }, "wrong_type", "rating"],
        [{ ...valid, agree: "yes" }, "wrong_type", "agree"],
        [{ ...valid, extra: { blob: "x".repeat(8 * 1024) } }, "too_long", "extra"]
      ]
      // Each case from its own IP, so the rate limit (form-defences.test.ts) stays out of the way.
      for (const [n, [values, code, field]] of cases.entries()) {
        const refused = yield* submit(key, { values }, { ip: `198.51.100.${n + 1}` })
        assert.deepStrictEqual(
          { status: refused.status, tag: refused.body._tag, code: refused.body.code, field: refused.body.field },
          { status: 400, tag: "SubmissionInvalid", code, field },
          JSON.stringify(values).slice(0, 80)
        )
      }
      assert.strictEqual((yield* listSubmissions(project)).length, 0)

      const accepted = yield* submit(key, {
        values: {
          email: "ada@example.com",
          reason: "hi",
          bio: "",
          website: "https://ada.dev",
          rating: 4.5,
          agree: true,
          extra: { scores: [1, 2, 3] }
        }
      })
      assert.strictEqual(accepted.status, 200)
      const [kept] = yield* listSubmissions(project)
      assert.deepStrictEqual(kept!.values, {
        email: "ada@example.com",
        reason: "hi",
        website: "https://ada.dev",
        rating: 4.5,
        agree: true,
        extra: { scores: [1, 2, 3] }
      })
    }))

  it.effect("a viewer reads Forms and Submissions but can't create a Form", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const projectId = project.id
      const viewer = yield* signedIn("vera@example.com")
      yield* h.client.projects.addMember({ params: { projectId }, payload: { email: "vera@example.com", role: "viewer" } })
      yield* submit(project.environments[0]!.key, { values: { email: "ada@example.com" } })

      const forms = yield* viewer.client.forms.list({ params: { projectId } })
      assert.deepStrictEqual(forms.map((f) => f.name), ["subscribers"])
      const list = yield* viewer.client.forms.submissions({
        params: { environmentId: project.environments[0]!.id, formName: "subscribers" },
        query: {}
      })
      assert.deepStrictEqual(list.submissions.map((s) => s.values), [{ email: "ada@example.com" }])

      const refused = yield* viewer.client.forms.create({
        params: { projectId },
        payload: { name: "mine", label: "Mine", fields: [] }
      }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, "ProjectOwnerRequired")
    }))

  it.effect("someone the Project isn't shared with sees neither its Forms nor their Submissions", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm()
      const stranger = yield* signedIn("sam@example.com")
      const forms = yield* stranger.client.forms.list({ params: { projectId: project.id } }).pipe(Effect.flip)
      assert.strictEqual(forms._tag, "ProjectNotFound")
      const submissions = yield* stranger.client.forms.submissions({
        params: { environmentId: project.environments[0]!.id, formName: "subscribers" },
        query: {}
      }).pipe(Effect.flip)
      assert.strictEqual(submissions._tag, "EnvironmentNotFound")
    }))

  it.effect("Form and field names follow the URL name rules, are unique, and text max lengths have a ceiling", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const projectId = project.id
      const create = (name: string, fields: ReadonlyArray<NewFormField> = []) =>
        h.client.forms.create({ params: { projectId }, payload: { name, label: "A Form", fields } }).pipe(Effect.flip)

      assert.strictEqual((yield* create("subscribers"))._tag, "FormNameTaken")
      // Sent raw: the typed client would refuse these before they reach the server.
      const createRaw = (name: string, fields: ReadonlyArray<unknown> = []) =>
        Effect.promise(() =>
          h.admin.fetch(`/api/projects/${projectId}/forms`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name, label: "A Form", fields })
          })
        ).pipe(Effect.map((response) => response.status))
      for (const name of ["Comments", "_hidden", "a b", ""]) assert.strictEqual(yield* createRaw(name), 400, name)
      assert.strictEqual(yield* createRaw("x", [{ name: "_honeypot", type: "text" }]), 400)
      assert.strictEqual(yield* createRaw("x", [{ name: "a", type: "date" }]), 400)
      const duplicate = yield* create("x", [{ name: "a", type: "text" }, { name: "a", type: "email" }])
      assert.deepStrictEqual([duplicate._tag, (duplicate as { field?: string }).field], ["FormInvalid", "a"])
      const tooLong = yield* create("x", [{ name: "a", type: "text", maxLength: 1001 }])
      assert.deepStrictEqual([tooLong._tag, (tooLong as { field?: string }).field], ["FormInvalid", "a"])
      const notText = yield* create("x", [{ name: "a", type: "number", maxLength: 10 }])
      assert.deepStrictEqual([notText._tag, (notText as { field?: string }).field], ["FormInvalid", "a"])
    }))

  it.effect("no IP address or user agent is returned with a Submission", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm()
      yield* submit(project.environments[0]!.key, { values: { email: "ada@example.com" } }, {
        ip: "203.0.113.7",
        userAgent: "Mozilla/5.0 (Macintosh) Safari/605.1.15"
      })
      const h = yield* Harness
      const response = yield* Effect.promise(() =>
        h.admin.fetch(`/api/environments/${project.environments[0]!.id}/forms/subscribers/submissions`)
      )
      const text = yield* Effect.promise(() => response.text())
      assert.strictEqual(response.status, 200)
      assert.notInclude(text, "203.0.113.7")
      assert.notInclude(text, "Mozilla")
      assert.notInclude(text, "Safari")
    }))

  /** A `subscribers` Form on a Project in persistent Tracking mode. */
  const persistentProjectWithForm = Effect.gen(function*() {
    const h = yield* Harness
    const project = yield* projectWithForm()
    yield* h.client.projects.update({ params: { projectId: project.id }, payload: { trackingMode: "persistent" } })
    return project
  })
  const visitAs = (key: string, distinctId: string) =>
    Effect.gen(function*() {
      const h = yield* Harness
      yield* h.ingest(key, [{ ...pageview({ $url: "https://example.com/" }), distinct_id: distinctId }])
    })

  it.effect("a Submission sent with a Visitor ID links to that Visitor and their current Session, and no Event is recorded", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* persistentProjectWithForm
      const [production] = project.environments
      yield* at("2026-03-01T10:00:00Z")
      yield* visitAs(production!.key, "device-1")
      yield* at("2026-03-01T10:10:00Z")
      const sent = yield* submit(production!.key, { values: { email: "ada@example.com" }, distinctId: "device-1" })
      assert.strictEqual(sent.status, 200)

      const [submission] = yield* listSubmissions(project)
      const range = { period: "custom", from: "2026-03-01", to: "2026-03-01" } as const
      const sessions = yield* h.sessions(production!.id, range)
      assert.strictEqual(sessions.sessions.length, 1)
      assert.deepStrictEqual(
        { visitorId: submission!.visitorId, sessionId: submission!.sessionId },
        { visitorId: "device-1", sessionId: sessions.sessions[0]!.id }
      )
      // Still the one Pageview: the Submission is not an Event (ADR 0006).
      const session = yield* h.session(production!.id, sessions.sessions[0]!.id)
      assert.deepStrictEqual(session.timeline.map((e) => e.name), ["$pageview"])
    }))

  it.effect("a Submission without a Visitor ID, or from a cookieless Project, links to no Visitor or Session", () =>
    Effect.gen(function*() {
      const cookieless = yield* projectWithForm()
      yield* at("2026-03-01T10:00:00Z")
      yield* visitAs(cookieless.environments[0]!.key, "device-1")
      yield* submit(cookieless.environments[0]!.key, { values: { email: "ada@example.com" }, distinctId: "device-1" })
      const persistent = yield* persistentProjectWithForm
      yield* submit(persistent.environments[0]!.key, { values: { email: "bob@example.com" } })

      for (const project of [cookieless, persistent]) {
        const [submission] = yield* listSubmissions(project)
        assert.deepStrictEqual([submission!.visitorId, submission!.sessionId], [null, null])
      }
    }))

  it.effect("a Visitor with no Session in the last 30 minutes is linked without a Session", () =>
    Effect.gen(function*() {
      const project = yield* persistentProjectWithForm
      const key = project.environments[0]!.key
      yield* at("2026-03-01T10:00:00Z")
      yield* visitAs(key, "device-1")
      yield* at("2026-03-01T10:31:00Z")
      yield* submit(key, { values: { email: "ada@example.com" }, distinctId: "device-1" })
      const [submission] = yield* listSubmissions(project)
      assert.deepStrictEqual([submission!.visitorId, submission!.sessionId], ["device-1", null])
    }))

  it.effect("a Submission follows its Visitor when the device later identifies, and its Session when a late Event joins Sessions", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* persistentProjectWithForm
      const environment = project.environments[0]!
      yield* at("2026-03-01T10:00:00Z")
      yield* visitAs(environment.key, "device-1")
      yield* at("2026-03-01T10:40:00Z")
      yield* visitAs(environment.key, "device-1")
      yield* at("2026-03-01T10:41:00Z")
      yield* submit(environment.key, { values: { email: "ada@example.com" }, distinctId: "device-1" })
      // A late Event from 10:20 joins the 10:00 and 10:40 Sessions into the earlier one.
      yield* h.ingest(environment.key, [{ ...pageview(), distinct_id: "device-1", timestamp: "2026-03-01T10:20:00Z" }])
      yield* h.ingest(environment.key, [{ ...pageview(), name: "$identify", distinct_id: "user-42", properties: { $anon_distinct_id: "device-1" } }])

      const range = { period: "custom", from: "2026-03-01", to: "2026-03-01" } as const
      const sessions = yield* h.sessions(environment.id, range)
      assert.strictEqual(sessions.sessions.length, 1)
      const [submission] = yield* listSubmissions(project)
      assert.deepStrictEqual(
        { visitorId: submission!.visitorId, sessionId: submission!.sessionId },
        { visitorId: "user-42", sessionId: sessions.sessions[0]!.id }
      )
    }))

  it.effect("Submissions come 50 a page, and the cursor gives the older ones", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const environmentId = project.environments[0]!.id
      for (let i = 0; i < 52; i++) {
        yield* at(`2026-03-01T10:${String(i).padStart(2, "0")}:00Z`)
        yield* submit(project.environments[0]!.key, { values: { email: `n${i}@example.com` } })
      }
      const first = yield* h.client.forms.submissions({ params: { environmentId, formName: "subscribers" }, query: {} })
      assert.strictEqual(first.submissions.length, 50)
      assert.strictEqual(first.submissions[0]!.values.email, "n51@example.com")
      const second = yield* h.client.forms.submissions({
        params: { environmentId, formName: "subscribers" },
        query: { cursor: first.nextCursor! }
      })
      assert.deepStrictEqual(second.submissions.map((s) => s.values.email), ["n1@example.com", "n0@example.com"])
      assert.strictEqual(second.nextCursor, null)
    }))

  it.effect("a plain HTML form post is kept with checkbox and number values converted and the Referer as its page, and redirects back with a success marker", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm({
        fields: [
          { name: "email", type: "email", required: true },
          { name: "rating", type: "number" },
          { name: "agree", type: "checkbox" },
          { name: "newsletter", type: "checkbox" }
        ]
      })
      const sent = yield* post(project.environments[0]!.key, { email: "ada@example.com", rating: "4.5", agree: "on" }, {
        referer: "https://example.com/subscribe?ref=hn"
      })
      assert.deepStrictEqual(sent, { status: 303, location: "https://example.com/subscribe?ref=hn&flock=success" })

      const [kept] = yield* listSubmissions(project)
      assert.deepStrictEqual(
        { values: kept!.values, pageUrl: kept!.pageUrl },
        {
          values: { email: "ada@example.com", rating: 4.5, agree: true, newsletter: false },
          pageUrl: "https://example.com/subscribe?ref=hn"
        }
      )
    }))

  it.effect("a plain HTML form post that is refused redirects back with an error marker naming the code and field, and nothing is kept", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm({
        environments: ["dev"],
        fields: [
          { name: "email", type: "email", required: true },
          { name: "rating", type: "number" },
          { name: "agree", type: "checkbox" }
        ]
      })
      const [production, dev] = project.environments
      yield* h.client.environments.update({ params: { environmentId: dev!.id }, payload: { allowedOrigins: [] } })
      const key = production!.key
      const page = "https://example.com/subscribe?flock=success"
      const refusals: ReadonlyArray<readonly [Effect.Effect<{ status: number; location: string | null }, never, Harness>, string]> = [
        [post(key, { rating: "4" }, { referer: page }), "flock=error&flock_code=required&flock_field=email"],
        [post(key, { email: "ada@example.com", rating: "lots" }, { referer: page }), "flock=error&flock_code=wrong_type&flock_field=rating"],
        [post(key, { email: "ada@example.com", agree: "yes" }, { referer: page }), "flock=error&flock_code=wrong_type&flock_field=agree"],
        [post(key, { email: "ada@example.com", nickname: "ada" }, { referer: page }), "flock=error&flock_code=unknown_field&flock_field=nickname"],
        [post(key, { email: "ada@example.com" }, { referer: page, origin: "https://evil.example.net" }), "flock=error&flock_code=origin_not_allowed"],
        [post(dev!.key, { email: "ada@example.com" }, { referer: page }), "flock=error&flock_code=origin_not_allowed"],
        [post(key, { email: "ada@example.com" }, { referer: page, form: "nope" }), "flock=error&flock_code=form_not_found"]
      ]
      for (const [refused, marker] of refusals) {
        assert.deepStrictEqual(yield* refused, { status: 303, location: `https://example.com/subscribe?${marker}` }, marker)
      }
      assert.strictEqual((yield* listSubmissions(project)).length, 0)
      assert.strictEqual((yield* listSubmissions(project, 1)).length, 0)
    }))

  it.effect("a plain HTML form post without an Origin is refused, and with nowhere to go back to it is answered like the script", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm()
      const key = project.environments[0]!.key
      const withoutOrigin = yield* post(key, { email: "ada@example.com" }, { origin: null })
      assert.deepStrictEqual(withoutOrigin, { status: 303, location: "https://example.com/subscribe?flock=error&flock_code=origin_not_allowed" })

      const nowhere = yield* post(key, { reason: "hi" }, { referer: null })
      assert.deepStrictEqual(nowhere, { status: 400, location: null })
      const keptNowhere = yield* post(key, { email: "ada@example.com" }, { referer: null })
      assert.deepStrictEqual(keptNowhere, { status: 200, location: null })
      assert.deepStrictEqual((yield* listSubmissions(project)).map((s) => [s.values, s.pageUrl]), [[{ email: "ada@example.com" }, null]])
    }))

  it.effect("an owner sets where plain HTML form posts redirect, keeping the Referer as the page; a viewer can't", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const projectId = project.id
      const key = project.environments[0]!.key
      const created = yield* h.client.forms.get({ params: { projectId, formName: "subscribers" } })
      assert.strictEqual(created.redirectUrl, null)

      const updated = yield* h.client.forms.update({
        params: { projectId, formName: "subscribers" },
        payload: { redirectUrl: "https://example.com/thanks?from=form" }
      })
      assert.strictEqual(updated.redirectUrl, "https://example.com/thanks?from=form")
      assert.deepStrictEqual(yield* h.client.forms.get({ params: { projectId, formName: "subscribers" } }), updated)

      const sent = yield* post(key, { email: "ada@example.com" }, { referer: "https://example.com/blog/hello" })
      assert.deepStrictEqual(sent, { status: 303, location: "https://example.com/thanks?from=form&flock=success" })
      const refused = yield* post(key, { reason: "hi" })
      assert.deepStrictEqual(refused, { status: 303, location: "https://example.com/thanks?from=form&flock=error&flock_code=required&flock_field=email" })
      assert.deepStrictEqual((yield* listSubmissions(project)).map((s) => s.pageUrl), ["https://example.com/blog/hello"])

      // Sent raw: the typed client would refuse it before it reaches the server.
      const notHttp = yield* Effect.promise(() =>
        h.admin.fetch(`/api/projects/${projectId}/forms/subscribers`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirectUrl: "javascript:alert(1)" })
        })
      )
      assert.strictEqual(notHttp.status, 400)

      const viewer = yield* signedIn("vic@example.com")
      yield* h.client.projects.addMember({ params: { projectId }, payload: { email: "vic@example.com", role: "viewer" } })
      const byViewer = yield* viewer.client.forms.update({
        params: { projectId, formName: "subscribers" },
        payload: { redirectUrl: "https://example.com/elsewhere" }
      }).pipe(Effect.flip)
      assert.strictEqual(byViewer._tag, "ProjectOwnerRequired")

      const cleared = yield* h.client.forms.update({ params: { projectId, formName: "subscribers" }, payload: { redirectUrl: null } })
      assert.strictEqual(cleared.redirectUrl, null)
      const back = yield* post(key, { email: "bob@example.com" })
      assert.deepStrictEqual(back, { status: 303, location: "https://example.com/subscribe?flock=success" })
    }))
})
