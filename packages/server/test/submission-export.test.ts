// Members find and export Submissions: search a Form's Submissions in one Environment by any
// field value, and export them as CSV with every field, removed ones too (spec #51, #59).
import { assert, layer } from "@effect/vitest"
import type { EnvironmentId, NewForm, Project } from "@flock/shared"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Harness } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))

const SITE = "https://example.com"

/** A Project with a `dev` Environment, both allowing `SITE`, and a private `subscribers` Form. */
const projectWithSubscribers = (form: Partial<NewForm> = {}) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const project = yield* h.createProject({ environments: ["dev"] })
    for (const environment of project.environments) {
      yield* h.client.environments.update({ params: { environmentId: environment.id }, payload: { allowedOrigins: ["example.com"] } })
    }
    yield* h.client.forms.create({
      params: { projectId: project.id },
      payload: {
        name: "subscribers",
        label: "Subscribers",
        fields: [{ name: "email", type: "email", required: true }, { name: "reason", type: "text" }],
        ...form
      }
    })
    return project
  })

let ipCounter = 0

/** POSTs a Submission like the browser script, from `SITE` and a fresh IP. */
const submit = (
  key: string,
  values: Record<string, unknown>,
  options: { readonly form?: string; readonly page?: string; readonly ip?: string } = {}
) =>
  Effect.gen(function*() {
    const h = yield* Harness
    ipCounter += 1
    const response = yield* Effect.promise(() =>
      h.fetch(`/api/forms/${key}/${options.form ?? "subscribers"}/submissions`, {
        method: "POST",
        headers: { "content-type": "text/plain", origin: SITE, "x-forwarded-for": options.ip ?? `203.0.113.${ipCounter % 250}` },
        body: JSON.stringify({ values, ...(options.page === undefined ? {} : { pageUrl: options.page }) })
      })
    )
    const body = yield* Effect.promise(() => response.text())
    assert.strictEqual(response.status, 200, body)
    return (JSON.parse(body) as { id: string }).id
  })

/** The emails of the Submissions a search finds, newest first. */
const search = (environmentId: EnvironmentId, term: string, client?: Harness["Service"]["client"]) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const list = yield* (client ?? h.client).forms.submissions({ params: { environmentId, formName: "subscribers" }, query: { search: term } })
    return list.submissions.map((submission) => submission.values["email"])
  })

/** The CSV export as a browser downloads it: status, headers and body. */
const exportCsv = (environmentId: EnvironmentId, as?: Harness["Service"]["admin"]) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const response = yield* Effect.promise(() =>
      (as ?? h.admin).fetch(`/api/environments/${environmentId}/forms/subscribers/submissions/export`)
    )
    const body = yield* Effect.promise(() => response.text())
    assert.strictEqual(response.status, 200, body)
    return { contentType: response.headers.get("content-type"), disposition: response.headers.get("content-disposition"), body }
  })

const env = (project: Project, name: string) => project.environments.find((environment) => environment.name === name)!

layer(Harness.layer({ geoIp: { "192.0.2.7": "DE" } }))("Submission search and export", (it) => {
  it.effect("search finds Submissions by a value in any field, in the selected Environment only", () =>
    Effect.gen(function*() {
      const project = yield* projectWithSubscribers()
      const production = env(project, "production")
      const dev = env(project, "dev")
      yield* at("2026-05-01T10:00:00Z")
      yield* submit(production.key, { email: "ada@example.com", reason: "Loved the Rust post" })
      yield* at("2026-05-01T10:01:00Z")
      yield* submit(production.key, { email: "bob@example.org", reason: "rust and go" })
      yield* at("2026-05-01T10:02:00Z")
      yield* submit(production.key, { email: "cy@example.org", reason: "Hacker News" })
      yield* submit(dev.key, { email: "rusty@example.org", reason: "testing" })

      // Any field, case-insensitive, part of a value.
      assert.deepStrictEqual(yield* search(production.id, "RUST"), ["bob@example.org", "ada@example.com"])
      assert.deepStrictEqual(yield* search(production.id, "example.org"), ["cy@example.org", "bob@example.org"])
      // Field names aren't values.
      assert.deepStrictEqual(yield* search(production.id, "reason"), [])
      // LIKE wildcards are literal.
      assert.deepStrictEqual(yield* search(production.id, "%"), [])
      assert.deepStrictEqual(yield* search(dev.id, "rust"), ["rusty@example.org"])
    }))

  it.effect("search covers removed fields and works with the status filter", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithSubscribers({ visibility: "public" })
      const production = env(project, "production")
      yield* at("2026-05-01T10:00:00Z")
      const ada = yield* submit(production.key, { email: "ada@example.com", reason: "from the newsletter" })
      yield* at("2026-05-01T10:01:00Z")
      yield* submit(production.key, { email: "bob@example.com", reason: "newsletter too" })
      yield* h.client.forms.removeField({ params: { projectId: project.id, formName: "subscribers", fieldName: "reason" } })
      yield* h.client.forms.moderate({
        params: { environmentId: production.id, formName: "subscribers" },
        payload: { action: "approve", ids: [ada] }
      })

      assert.deepStrictEqual(yield* search(production.id, "newsletter"), ["bob@example.com", "ada@example.com"])
      const visible = yield* h.client.forms.submissions({
        params: { environmentId: production.id, formName: "subscribers" },
        query: { search: "newsletter", status: "visible" }
      })
      assert.deepStrictEqual(visible.submissions.map((s) => s.values["email"]), ["ada@example.com"])
    }))

  it.effect("CSV export has a column per field, removed ones too, then time, page URL and country", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithSubscribers({
        fields: [
          { name: "email", type: "email", required: true },
          { name: "reason", type: "long_text" },
          { name: "consent", type: "checkbox" },
          { name: "prefs", type: "json" }
        ]
      })
      const production = env(project, "production")
      const params = { projectId: project.id, formName: "subscribers" }
      yield* at("2026-05-01T10:00:00Z")
      yield* submit(production.key, { email: "ada@example.com", reason: "Said \"hi\", twice\nthen left", consent: true, prefs: { weekly: true } }, {
        page: "https://example.com/blog",
        ip: "192.0.2.7"
      })
      yield* at("2026-05-01T10:01:00Z")
      yield* submit(production.key, { email: "bob@example.com", reason: "=HYPERLINK(\"http://evil\")" })
      yield* h.client.forms.removeField({ params: { ...params, fieldName: "reason" } })
      yield* h.client.forms.addField({ params, payload: { name: "source", type: "text" } })
      yield* at("2026-05-01T10:02:00Z")
      yield* submit(production.key, { email: "cy@example.com", source: "hn" })
      yield* submit(env(project, "dev").key, { email: "dev@example.com" })

      const csv = yield* exportCsv(production.id)
      assert.match(csv.contentType ?? "", /^text\/csv/)
      assert.strictEqual(csv.disposition, `attachment; filename="subscribers-production.csv"`)
      assert.strictEqual(
        csv.body,
        [
          "email,reason,consent,prefs,source,_received_at,_page_url,_country",
          `ada@example.com,"Said ""hi"", twice\nthen left",true,"{""weekly"":true}",,2026-05-01T10:00:00.000Z,https://example.com/blog,DE`,
          `bob@example.com,"'=HYPERLINK(""http://evil"")",,,,2026-05-01T10:01:00.000Z,,`,
          "cy@example.com,,,,hn,2026-05-01T10:02:00.000Z,,",
          ""
        ].join("\r\n")
      )
    }))

  it.effect("CSV export of a public Form adds each Submission's Moderation status", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithSubscribers({ visibility: "public" })
      const production = env(project, "production")
      yield* at("2026-05-01T10:00:00Z")
      const ada = yield* submit(production.key, { email: "ada@example.com" })
      yield* at("2026-05-01T10:01:00Z")
      yield* submit(production.key, { email: "bob@example.com" })
      yield* h.client.forms.moderate({
        params: { environmentId: production.id, formName: "subscribers" },
        payload: { action: "hide", ids: [ada] }
      })

      assert.strictEqual(
        (yield* exportCsv(production.id)).body,
        [
          "email,reason,_received_at,_page_url,_country,_status",
          "ada@example.com,,2026-05-01T10:00:00.000Z,,,hidden",
          "bob@example.com,,2026-05-01T10:01:00.000Z,,,held",
          ""
        ].join("\r\n")
      )
    }))

  it.effect("a viewer can search and export", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithSubscribers()
      const production = env(project, "production")
      yield* at("2026-05-01T10:00:00Z")
      yield* submit(production.key, { email: "ada@example.com" })
      yield* h.seedMember({ email: "vera@example.com", password: "vera-password" })
      const viewer = yield* h.browser()
      yield* viewer.signIn({ email: "vera@example.com", password: "vera-password" })
      yield* h.client.projects.addMember({ params: { projectId: project.id }, payload: { email: "vera@example.com", role: "viewer" } })

      assert.deepStrictEqual(yield* search(production.id, "ada", viewer.client), ["ada@example.com"])
      assert.strictEqual(
        (yield* exportCsv(production.id, viewer)).body,
        "email,reason,_received_at,_page_url,_country\r\nada@example.com,,2026-05-01T10:00:00.000Z,,\r\n"
      )
    }))

  it.effect("someone outside the Project can't export", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithSubscribers()
      yield* h.seedMember({ email: "eve@example.com", password: "eve-password" })
      const outsider = yield* h.browser()
      yield* outsider.signIn({ email: "eve@example.com", password: "eve-password" })
      const response = yield* Effect.promise(() =>
        outsider.fetch(`/api/environments/${env(project, "production").id}/forms/subscribers/submissions/export`)
      )
      assert.strictEqual(response.status, 404)
    }))
})
