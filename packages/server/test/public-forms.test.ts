// Public Forms: an owner makes a Form public and marks Private fields, and sites read its
// Submissions back through the open read API, keyed by the Environment key (spec #51, #56).
import { assert, layer } from "@effect/vitest"
import type { NewFormField, Project } from "@flock/shared"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Harness } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))

const SITE = "https://example.com"

const guestbookFields: ReadonlyArray<NewFormField> = [
  { name: "name", type: "text", required: true },
  { name: "email", type: "email", private: true },
  { name: "message", type: "long_text" }
]

/** A Project whose Environments allow `SITE`, with a public `guestbook` Form that shows Submissions immediately (Moderation is in moderation.test.ts). */
const projectWithPublicForm = (
  options: { readonly environments?: ReadonlyArray<string>; readonly fields?: ReadonlyArray<NewFormField> } = {}
) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const project = yield* h.createProject({ environments: options.environments ?? [] })
    for (const environment of project.environments) {
      yield* h.client.environments.update({ params: { environmentId: environment.id }, payload: { allowedOrigins: ["example.com"] } })
    }
    yield* h.client.forms.create({
      params: { projectId: project.id },
      payload: { name: "guestbook", label: "Guestbook", visibility: "public", moderation: "show", fields: options.fields ?? guestbookFields }
    })
    return project
  })

/** POSTs a Submission like the browser script, from `SITE`. Returns its id. */
const submit = (key: string, values: Record<string, unknown>, form = "guestbook") =>
  Effect.gen(function*() {
    const h = yield* Harness
    const response = yield* Effect.promise(() =>
      h.fetch(`/api/forms/${key}/${form}/submissions`, {
        method: "POST",
        headers: { "content-type": "text/plain", origin: SITE },
        body: JSON.stringify({ values })
      })
    )
    const body = yield* Effect.promise(() => response.json() as Promise<{ id: string }>)
    assert.strictEqual(response.status, 200, JSON.stringify(body))
    return body.id
  })

/** GETs the public read API from another site, with no cookies. `query` is the raw query string. */
const read = (key: string, query = "", form = "guestbook") =>
  Effect.gen(function*() {
    const h = yield* Harness
    const response = yield* Effect.promise(() =>
      h.fetch(`/api/forms/${key}/${form}/submissions${query ? `?${query}` : ""}`, { headers: { origin: "https://other.example.org" } })
    )
    const body = yield* Effect.promise(() => response.json() as Promise<Record<string, unknown>>)
    return { status: response.status, headers: response.headers, body }
  })

interface Page {
  readonly submissions: ReadonlyArray<{ readonly id: string; readonly values: Record<string, unknown> }>
  readonly nextCursor: string | null
}

/** The read API's page, asserting it answered 200. */
const readPage = (key: string, query = "") =>
  read(key, query).pipe(Effect.map((response) => {
    assert.strictEqual(response.status, 200, JSON.stringify(response.body))
    return response.body as unknown as Page
  }))

const publicValues = (key: string, query = "") => readPage(key, query).pipe(Effect.map((page) => page.submissions.map((s) => s.values)))

const keyOf =(project: Project, environment = 0) => project.environments[environment]!.key

layer(Harness.layer())("Public Forms", (it) => {
  it.effect("the read API returns a public Form's Submissions newest first, without Private fields, to any site", () =>
    Effect.gen(function*() {
      const project = yield* projectWithPublicForm()
      const key = keyOf(project)
      yield* at("2026-03-01T10:00:00Z")
      const first = yield* submit(key, { name: "Ada", email: "ada@example.com", message: "Hello!" })
      yield* at("2026-03-01T10:05:00Z")
      const second = yield* submit(key, { name: "Bob", email: "bob@example.com" })

      const response = yield* read(key)
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*")
      assert.deepStrictEqual(response.body, {
        submissions: [
          { id: second, receivedAt: "2026-03-01T10:05:00.000Z", values: { name: "Bob" } },
          { id: first, receivedAt: "2026-03-01T10:00:00.000Z", values: { name: "Ada", message: "Hello!" } }
        ],
        nextCursor: null
      })
    }))

  it.effect("a private Form and a missing one answer the same not-found error", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithPublicForm()
      const key = keyOf(project)
      yield* h.client.forms.create({
        params: { projectId: project.id },
        payload: { name: "feedback", label: "Feedback", fields: [{ name: "message", type: "long_text" }] }
      })
      yield* submit(key, { message: "Secret" }, "feedback")

      const privateForm = yield* read(key, "", "feedback")
      const missingForm = yield* read(key, "", "nope")
      assert.deepStrictEqual(
        [privateForm.status, privateForm.body],
        [404, { _tag: "FormNotFound", name: "feedback" }]
      )
      assert.deepStrictEqual([missingForm.status, missingForm.body], [404, { _tag: "FormNotFound", name: "nope" }])
      assert.strictEqual(privateForm.headers.get("access-control-allow-origin"), "*")
    }))

  it.effect("an owner makes a Form public or private and marks Private fields, and the read API follows", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithPublicForm()
      const key = keyOf(project)
      const projectId = project.id
      yield* submit(key, { name: "Ada", email: "ada@example.com" })

      const made = yield* h.client.forms.update({ params: { projectId, formName: "guestbook" }, payload: { visibility: "private" } })
      assert.strictEqual(made.visibility, "private")
      assert.strictEqual((yield* read(key)).status, 404)
      yield* h.client.forms.update({ params: { projectId, formName: "guestbook" }, payload: { visibility: "public" } })

      const shown = yield* h.client.forms.updateField({
        params: { projectId, formName: "guestbook", fieldName: "email" },
        payload: { private: false }
      })
      assert.deepStrictEqual(shown.fields.map((f) => [f.name, f.private]), [["name", false], ["email", false], ["message", false]])
      assert.deepStrictEqual(yield* publicValues(key), [{ name: "Ada", email: "ada@example.com" }])
      yield* h.client.forms.updateField({ params: { projectId, formName: "guestbook", fieldName: "name" }, payload: { private: true } })
      assert.deepStrictEqual(yield* publicValues(key), [{ email: "ada@example.com" }])

      // Members still read every field.
      const forMembers = yield* h.client.forms.submissions({
        params: { environmentId: project.environments[0]!.id, formName: "guestbook" },
        query: {}
      })
      assert.deepStrictEqual(forMembers.submissions.map((s) => s.values), [{ name: "Ada", email: "ada@example.com" }])

      const missing = yield* h.client.forms.updateField({
        params: { projectId, formName: "guestbook", fieldName: "nope" },
        payload: { private: true }
      }).pipe(Effect.flip)
      assert.deepStrictEqual([missing._tag, (missing as { field?: string }).field], ["FormInvalid", "nope"])
    }))

  it.effect("a viewer sees a Form's visibility and Private fields but can't change them", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithPublicForm()
      const projectId = project.id
      yield* h.seedMember({ email: "vera@example.com", password: "vera-password" })
      const viewer = yield* h.browser()
      yield* viewer.signIn({ email: "vera@example.com", password: "vera-password" })
      yield* h.client.projects.addMember({ params: { projectId }, payload: { email: "vera@example.com", role: "viewer" } })

      const form = yield* viewer.client.forms.get({ params: { projectId, formName: "guestbook" } })
      assert.deepStrictEqual([form.visibility, form.fields.map((f) => f.private)], ["public", [false, true, false]])
      const visibility = yield* viewer.client.forms.update({
        params: { projectId, formName: "guestbook" },
        payload: { visibility: "private" }
      }).pipe(Effect.flip)
      assert.strictEqual(visibility._tag, "ProjectOwnerRequired")
      const field = yield* viewer.client.forms.updateField({
        params: { projectId, formName: "guestbook", fieldName: "email" },
        payload: { private: false }
      }).pipe(Effect.flip)
      assert.strictEqual(field._tag, "ProjectOwnerRequired")
      assert.strictEqual((yield* read(keyOf(project))).status, 200)
    }))

  it.effect("equality filters on scalar fields narrow the results; unknown, private and JSON fields are refused", () =>
    Effect.gen(function*() {
      const project = yield* projectWithPublicForm({
        fields: [
          { name: "post_id", type: "text", required: true },
          { name: "author_email", type: "email", private: true },
          { name: "rating", type: "number" },
          { name: "pinned", type: "checkbox" },
          { name: "meta", type: "json" }
        ]
      })
      const key = keyOf(project)
      yield* at("2026-03-01T10:00:00Z")
      yield* submit(key, { post_id: "abc", rating: 5, pinned: true, author_email: "ada@example.com" })
      yield* at("2026-03-01T10:01:00Z")
      yield* submit(key, { post_id: "xyz", rating: 3 })
      yield* at("2026-03-01T10:02:00Z")
      yield* submit(key, { post_id: "abc", rating: 3, meta: { a: 1 } })

      assert.deepStrictEqual(yield* publicValues(key, "post_id=abc"), [
        { post_id: "abc", rating: 3, meta: { a: 1 } },
        { post_id: "abc", rating: 5, pinned: true }
      ])
      assert.deepStrictEqual(yield* publicValues(key, "post_id=abc&rating=3"), [{ post_id: "abc", rating: 3, meta: { a: 1 } }])
      assert.deepStrictEqual((yield* publicValues(key, "rating=5.0")).length, 1)
      assert.deepStrictEqual((yield* publicValues(key, "pinned=true")).length, 1)
      assert.deepStrictEqual((yield* publicValues(key, "pinned=false")).length, 2)
      assert.deepStrictEqual(yield* publicValues(key, "post_id=nope"), [])
      const forMembers = yield* (yield* Harness).client.forms.submissions({
        params: { environmentId: project.environments[0]!.id, formName: "guestbook" },
        query: {}
      })
      assert.deepStrictEqual(forMembers.submissions[2]!.values, { post_id: "abc", rating: 5, pinned: true, author_email: "ada@example.com" })
      // A value is text, not SQL or a pattern.
      assert.deepStrictEqual(yield* publicValues(key, "post_id=%25"), [])

      const refusals: ReadonlyArray<readonly [string, string]> = [
        ["nope=1", "nope"],
        ["author_email=ada%40example.com", "author_email"],
        ["meta=1", "meta"],
        ["rating=five", "rating"],
        ["pinned=yes", "pinned"],
        ["post_id=abc&post_id=xyz", "post_id"]
      ]
      for (const [query, field] of refusals) {
        const refused = yield* read(key, query)
        assert.deepStrictEqual(
          [refused.status, refused.body._tag, refused.body.field],
          [400, "SubmissionFilterInvalid", field],
          query
        )
      }
    }))

  it.effect("cursor pagination walks every Submission exactly once, and the page size is capped", () =>
    Effect.gen(function*() {
      const project = yield* projectWithPublicForm()
      const key = keyOf(project)
      const sent: Array<string> = []
      // Two pairs share a received time, so the cursor must break ties.
      const times = ["10:00", "10:01", "10:01", "10:02", "10:03", "10:03", "10:04"]
      for (const [i, time] of times.entries()) {
        yield* at(`2026-03-01T${time}:00Z`)
        sent.push(yield* submit(key, { name: `n${i}` }))
      }

      const seen: Array<string> = []
      let cursor: string | null = null
      let pages = 0
      do {
        const page: Page = yield* readPage(key, `_limit=3${cursor ? `&_cursor=${cursor}` : ""}`)
        assert.isAtMost(page.submissions.length, 3)
        seen.push(...page.submissions.map((s) => s.id))
        cursor = page.nextCursor
        pages++
      } while (cursor !== null)
      assert.strictEqual(pages, 3)
      assert.deepStrictEqual([...seen].sort(), [...sent].sort())
      assert.strictEqual(new Set(seen).size, sent.length)
      assert.strictEqual(seen[0], sent[6])

      const page = yield* readPage(key)
      assert.strictEqual(page.submissions.length, 7)
      for (const limit of ["0", "101", "x"]) assert.strictEqual((yield* read(key, `_limit=${limit}`)).status, 400, limit)
      assert.strictEqual((yield* readPage(key, "_limit=100")).submissions.length, 7)
    }))

  it.effect("only the Environment of the key is read, and an unknown key is refused", () =>
    Effect.gen(function*() {
      const project = yield* projectWithPublicForm({ environments: ["production", "dev"] })
      yield* submit(keyOf(project, 0), { name: "Live" })
      yield* submit(keyOf(project, 1), { name: "Test" })
      assert.deepStrictEqual(yield* publicValues(keyOf(project, 0)), [{ name: "Live" }])
      assert.deepStrictEqual(yield* publicValues(keyOf(project, 1)), [{ name: "Test" }])
      const unknown = yield* read("pk_production_nope")
      assert.deepStrictEqual([unknown.status, unknown.body._tag], [403, "UnknownKey"])
    }))
})
