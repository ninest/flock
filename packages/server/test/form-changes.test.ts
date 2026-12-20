// Changing a Form after it has Submissions: owners add, remove and adjust fields, rename the
// label and delete the Form, without losing data; viewers can't (spec #51, #58).
import { assert, layer } from "@effect/vitest"
import type { NewFormField, Project } from "@flock/shared"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Harness, submit, submitted } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))

const subscriberFields: ReadonlyArray<NewFormField> = [
  { name: "email", type: "email", required: true },
  { name: "reason", type: "text" }
]

/** A Project whose Environments allow `SITE`, with a `subscribers` Form. */
const projectWithForm = (
  options: {
    readonly environments?: ReadonlyArray<string>
    readonly fields?: ReadonlyArray<NewFormField>
    readonly visibility?: "public" | "private"
  } = {}
) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const project = yield* h.createProject({ environments: options.environments ?? [] })
    for (const environment of project.environments) {
      yield* h.client.environments.update({ params: { environmentId: environment.id }, payload: { allowedOrigins: ["example.com"] } })
    }
    yield* h.client.forms.create({
      params: { projectId: project.id },
      payload: {
        name: "subscribers",
        label: "Subscribers",
        visibility: options.visibility ?? "private",
        // Shown immediately: these tests are about fields, not Moderation (moderation.test.ts).
        moderation: "show",
        fields: options.fields ?? subscriberFields
      }
    })
    return project
  })

/** Submits and asserts it was kept. */
const accepted = (key: string, values: Record<string, unknown>) => submitted(key, values)

/** The public read API's values, asserting it answered 200. */
const publicValues = (key: string, query = "") =>
  Effect.gen(function*() {
    const h = yield* Harness
    const response = yield* Effect.promise(() => h.fetch(`/api/forms/${key}/subscribers/submissions${query ? `?${query}` : ""}`))
    const body = yield* Effect.promise(() => response.json() as Promise<{ submissions: Array<{ values: unknown }> }>)
    assert.strictEqual(response.status, 200, JSON.stringify(body))
    return body.submissions.map((s) => s.values)
  })

/** What Members see in the dashboard: each Submission's values, newest first. */
const memberValues = (project: Project, form = "subscribers") =>
  Effect.gen(function*() {
    const h = yield* Harness
    const list = yield* h.client.forms.submissions({ params: { environmentId: project.environments[0]!.id, formName: form }, query: {} })
    return list.submissions.map((s) => s.values)
  })

const keyOf = (project: Project) => project.environments[0]!.key

layer(Harness.layer())("Changing Forms", (it) => {
  it.effect("an owner adds a field to a Form with Submissions: older ones lack it, new ones accept it", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const key = keyOf(project)
      yield* at("2026-03-01T10:00:00Z")
      yield* accepted(key, { email: "ada@example.com" })
      yield* at("2026-03-01T10:05:00Z")

      const form = yield* h.client.forms.addField({
        params: { projectId: project.id, formName: "subscribers" },
        payload: { name: "source", type: "text", required: true }
      })
      assert.deepStrictEqual(form.fields.map((f) => [f.name, f.required]), [["email", true], ["reason", false], ["source", true]])

      const missing = yield* submit(key, { values: { email: "bob@example.com" } })
      assert.deepStrictEqual([missing.status, missing.body.code, missing.body.field], [400, "required", "source"])
      yield* accepted(key, { email: "bob@example.com", source: "hn" })
      assert.deepStrictEqual(yield* memberValues(project), [{ email: "bob@example.com", source: "hn" }, { email: "ada@example.com" }])
    }))

  it.effect("a removed field leaves validation and the read API, but Members still see its old values", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm({
        visibility: "public",
        fields: [{ name: "name", type: "text" }, { name: "post_id", type: "text", required: true }, { name: "message", type: "text" }]
      })
      const key = keyOf(project)
      yield* at("2026-03-01T10:00:00Z")
      yield* accepted(key, { name: "Ada", post_id: "p1", message: "Hi" })
      yield* at("2026-03-01T10:05:00Z")

      const form = yield* h.client.forms.removeField({ params: { projectId: project.id, formName: "subscribers", fieldName: "post_id" } })
      assert.deepStrictEqual(form.fields.map((f) => [f.name, f.removed]), [["name", false], ["post_id", true], ["message", false]])

      const refused = yield* submit(key, { values: { name: "Bob", post_id: "p2" } })
      assert.deepStrictEqual([refused.status, refused.body.code, refused.body.field], [400, "unknown_field", "post_id"])
      yield* accepted(key, { name: "Bob" })

      assert.deepStrictEqual(yield* publicValues(key), [{ name: "Bob" }, { name: "Ada", message: "Hi" }])
      const filtered = yield* Effect.promise(() => h.fetch(`/api/forms/${key}/subscribers/submissions?post_id=p1`))
      assert.strictEqual(filtered.status, 400)
      assert.deepStrictEqual(yield* memberValues(project), [{ name: "Bob" }, { name: "Ada", post_id: "p1", message: "Hi" }])

      const readded = yield* h.client.forms.addField({
        params: { projectId: project.id, formName: "subscribers" },
        payload: { name: "post_id", type: "number" }
      }).pipe(Effect.flip)
      assert.deepStrictEqual([readded._tag, (readded as { field?: string }).field], ["FormInvalid", "post_id"])
    }))

  it.effect("an owner toggles a field's required and Private settings, and new Submissions and reads follow them", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm({ visibility: "public" })
      const key = keyOf(project)
      const field = (fieldName: string) => ({ projectId: project.id, formName: "subscribers", fieldName })
      yield* at("2026-03-01T10:00:00Z")
      yield* accepted(key, { email: "ada@example.com", reason: "news" })
      assert.deepStrictEqual(yield* publicValues(key), [{ email: "ada@example.com", reason: "news" }])

      yield* h.client.forms.updateField({ params: field("email"), payload: { required: false, private: true } })
      const form = yield* h.client.forms.updateField({ params: field("reason"), payload: { required: true } })
      assert.deepStrictEqual(form.fields.map((f) => [f.name, f.required, f.private]), [["email", false, true], ["reason", true, false]])

      const missing = yield* submit(key, { values: { email: "bob@example.com" } })
      assert.deepStrictEqual([missing.status, missing.body.code, missing.body.field], [400, "required", "reason"])
      yield* at("2026-03-01T10:05:00Z")
      yield* accepted(key, { reason: "curious" })
      assert.deepStrictEqual(yield* publicValues(key), [{ reason: "curious" }, { reason: "news" }])
      const filtered = yield* Effect.promise(() => h.fetch(`/api/forms/${key}/subscribers/submissions?email=ada@example.com`))
      assert.strictEqual(filtered.status, 400)

      yield* h.client.forms.updateField({ params: field("email"), payload: { private: false } })
      assert.deepStrictEqual(yield* publicValues(key), [{ reason: "curious" }, { email: "ada@example.com", reason: "news" }])
    }))

  it.effect("renaming a field moves its values in every Environment, and sites must send the new name", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm({ environments: ["dev"], fields: [...subscriberFields, { name: "old", type: "text" }] })
      const field = (fieldName: string) => ({ projectId: project.id, formName: "subscribers", fieldName })
      const [production, dev] = project.environments
      yield* at("2026-03-01T10:00:00Z")
      yield* accepted(production!.key, { email: "ada@example.com", reason: "news" })
      yield* accepted(dev!.key, { email: "dev@example.com", reason: "testing" })
      yield* at("2026-03-01T10:01:00Z")
      yield* accepted(production!.key, { email: "bob@example.com" })
      yield* h.client.forms.removeField({ params: field("old") })

      const form = yield* h.client.forms.updateField({ params: field("reason"), payload: { name: "why" } })
      assert.deepStrictEqual(form.fields.map((f) => [f.name, f.type, f.maxLength]), [["email", "email", null], ["why", "text", 200], ["old", "text", 200]])
      assert.deepStrictEqual(yield* memberValues(project), [{ email: "bob@example.com" }, { email: "ada@example.com", why: "news" }])
      const devList = yield* h.client.forms.submissions({ params: { environmentId: dev!.id, formName: "subscribers" }, query: {} })
      assert.deepStrictEqual(devList.submissions.map((s) => s.values), [{ email: "dev@example.com", why: "testing" }])

      const oldName = yield* submit(production!.key, { values: { email: "cy@example.com", reason: "late" } })
      assert.deepStrictEqual([oldName.status, oldName.body.code, oldName.body.field], [400, "unknown_field", "reason"])
      yield* accepted(production!.key, { email: "cy@example.com", why: "early" })

      for (const taken of ["email", "old"]) {
        const refused = yield* h.client.forms.updateField({ params: field("why"), payload: { name: taken } }).pipe(Effect.flip)
        assert.deepStrictEqual([refused._tag, (refused as { field?: string }).field], ["FormInvalid", "why"])
      }
      const missing = yield* h.client.forms.updateField({ params: field("reason"), payload: { required: true } }).pipe(Effect.flip)
      assert.strictEqual(missing._tag, "FormInvalid")
    }))

  it.effect("changing a field's type checks new Submissions against it and keeps old values as they were sent", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm({ visibility: "public" })
      const key = keyOf(project)
      const field = (fieldName: string) => ({ projectId: project.id, formName: "subscribers", fieldName })
      yield* at("2026-03-01T10:00:00Z")
      yield* accepted(key, { email: "ada@example.com", reason: "7" })

      const numbered = yield* h.client.forms.updateField({ params: field("reason"), payload: { type: "number" } })
      assert.deepStrictEqual(numbered.fields.map((f) => [f.name, f.type, f.maxLength]), [["email", "email", null], ["reason", "number", null]])
      const text = yield* submit(key, { values: { email: "bob@example.com", reason: "8" } })
      assert.deepStrictEqual([text.status, text.body.code, text.body.field], [400, "wrong_type", "reason"])
      yield* at("2026-03-01T10:05:00Z")
      yield* accepted(key, { email: "bob@example.com", reason: 8 })
      assert.deepStrictEqual(yield* memberValues(project), [{ email: "bob@example.com", reason: 8 }, { email: "ada@example.com", reason: "7" }])
      assert.deepStrictEqual(yield* publicValues(key), [{ email: "bob@example.com", reason: 8 }, { email: "ada@example.com", reason: "7" }])

      const noLength = yield* h.client.forms.updateField({ params: field("reason"), payload: { maxLength: 10 } }).pipe(Effect.flip)
      assert.strictEqual(noLength._tag, "FormInvalid")
      const long = yield* h.client.forms.updateField({ params: field("reason"), payload: { type: "long_text" } })
      assert.deepStrictEqual(long.fields[1]!.maxLength, 5_000)
      const shorter = yield* h.client.forms.updateField({ params: field("reason"), payload: { maxLength: 5 } })
      assert.deepStrictEqual([shorter.fields[1]!.type, shorter.fields[1]!.maxLength], ["long_text", 5])
      const tooLong = yield* submit(key, { values: { email: "cy@example.com", reason: "longer" } })
      assert.deepStrictEqual([tooLong.status, tooLong.body.code], [400, "too_long"])
      const overCeiling = yield* h.client.forms.updateField({ params: field("reason"), payload: { type: "text", maxLength: 1_001 } }).pipe(Effect.flip)
      assert.strictEqual(overCeiling._tag, "FormInvalid")
      const unchanged = yield* h.client.forms.get({ params: { projectId: project.id, formName: "subscribers" } })
      assert.deepStrictEqual([unchanged.fields[1]!.type, unchanged.fields[1]!.maxLength], ["long_text", 5])
    }))

  it.effect("a removed field can't be changed or removed again", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const field = (fieldName: string) => ({ projectId: project.id, formName: "subscribers", fieldName })

      yield* h.client.forms.removeField({ params: field("reason") })
      const changedRemoved = yield* h.client.forms.updateField({ params: field("reason"), payload: { required: true } }).pipe(Effect.flip)
      assert.deepStrictEqual([changedRemoved._tag, (changedRemoved as { field?: string }).field], ["FormInvalid", "reason"])
      const removedTwice = yield* h.client.forms.removeField({ params: field("reason") }).pipe(Effect.flip)
      assert.strictEqual(removedTwice._tag, "FormInvalid")
      const form = yield* h.client.forms.get({ params: { projectId: project.id, formName: "subscribers" } })
      assert.deepStrictEqual(form.fields.map((f) => [f.name, f.type, f.required, f.removed]), [["email", "email", true, false], ["reason", "text", false, true]])
    }))

  it.effect("an owner renames a Form's label, but its URL name can't change", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const params = { projectId: project.id, formName: "subscribers" }

      const renamed = yield* h.client.forms.update({ params, payload: { label: "Newsletter" } })
      assert.deepStrictEqual([renamed.name, renamed.label], ["subscribers", "Newsletter"])
      const sameName = yield* h.client.forms.update({ params, payload: { name: "subscribers", label: "Mailing list" } })
      assert.deepStrictEqual([sameName.name, sameName.label], ["subscribers", "Mailing list"])

      const moved = yield* h.client.forms.update({ params, payload: { name: "newsletter" } }).pipe(Effect.flip)
      assert.strictEqual(moved._tag, "FormInvalid")
      const forms = yield* h.client.forms.list({ params: { projectId: project.id } })
      assert.deepStrictEqual(forms.map((f) => [f.name, f.label]), [["subscribers", "Mailing list"]])
      yield* accepted(keyOf(project), { email: "ada@example.com" })
    }))

  it.effect("deleting a Form deletes its Submissions in every Environment", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm({ environments: ["dev"] })
      for (const environment of project.environments) {
        yield* accepted(environment.key, { email: "ada@example.com" })
      }

      yield* h.client.forms.delete({ params: { projectId: project.id, formName: "subscribers" } })
      const forms = yield* h.client.forms.list({ params: { projectId: project.id } })
      assert.deepStrictEqual(forms, [])
      for (const environment of project.environments) {
        const gone = yield* h.client.forms.submissions({ params: { environmentId: environment.id, formName: "subscribers" }, query: {} })
          .pipe(Effect.flip)
        assert.strictEqual(gone._tag, "FormNotFound")
      }

      // A new Form with the same URL name starts empty.
      yield* h.client.forms.create({ params: { projectId: project.id }, payload: { name: "subscribers", label: "Again", fields: subscriberFields } })
      assert.deepStrictEqual(yield* memberValues(project), [])
      const again = yield* h.client.forms.delete({ params: { projectId: project.id, formName: "nope" } }).pipe(Effect.flip)
      assert.strictEqual(again._tag, "FormNotFound")
    }))

  it.effect("a viewer can't add, remove or change fields, rename the Form or delete it", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithForm()
      const projectId = project.id
      yield* h.seedMember({ email: "vera@example.com", password: "vera-password" })
      const viewer = yield* h.browser()
      yield* viewer.signIn({ email: "vera@example.com", password: "vera-password" })
      yield* h.client.projects.addMember({ params: { projectId }, payload: { email: "vera@example.com", role: "viewer" } })
      const params = { projectId, formName: "subscribers" }
      const field = { ...params, fieldName: "reason" }

      const refusals = [
        yield* viewer.client.forms.addField({ params, payload: { name: "source", type: "text" } }).pipe(Effect.flip),
        yield* viewer.client.forms.removeField({ params: field }).pipe(Effect.flip),
        yield* viewer.client.forms.updateField({ params: field, payload: { required: true } }).pipe(Effect.flip),
        yield* viewer.client.forms.updateField({ params: field, payload: { private: true } }).pipe(Effect.flip),
        yield* viewer.client.forms.updateField({ params: field, payload: { name: "why", type: "number" } }).pipe(Effect.flip),
        yield* viewer.client.forms.update({ params, payload: { label: "Mine" } }).pipe(Effect.flip),
        yield* viewer.client.forms.delete({ params }).pipe(Effect.flip)
      ]
      assert.deepStrictEqual(refusals.map((e) => e._tag), Array(7).fill("ProjectOwnerRequired"))
      const form = yield* h.client.forms.get({ params })
      assert.deepStrictEqual(
        [form.label, form.fields.map((f) => [f.name, f.required, f.private, f.removed])],
        ["Subscribers", [["email", true, false, false], ["reason", false, false, false]]]
      )
    }))
})
