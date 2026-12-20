// Moderation: a public Form holds new Submissions for an owner's approval (the default) or shows
// them immediately, and owners approve, hide, unhide or delete Submissions, singly or in bulk.
// The read API shows only visible ones (spec #51, #57).
import { assert, layer } from "@effect/vitest"
import type { EnvironmentId, NewForm, Project } from "@flock/shared"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Harness, SITE, submitted } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))

/** A Project whose Environments allow `SITE`, with a public `comments` Form. */
const projectWithComments = (form: Partial<NewForm> = {}) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const project = yield* h.createProject({ environments: ["dev"] })
    for (const environment of project.environments) {
      yield* h.client.environments.update({ params: { environmentId: environment.id }, payload: { allowedOrigins: ["example.com"] } })
    }
    yield* h.client.forms.create({
      params: { projectId: project.id },
      payload: {
        name: "comments",
        label: "Comments",
        visibility: "public",
        fields: [{ name: "message", type: "text", required: true }, { name: "email", type: "email", private: true }],
        ...form
      }
    })
    return project
  })

/** The messages the public read API shows, newest first. */
const published = (key: string, form = "comments") =>
  Effect.gen(function*() {
    const h = yield* Harness
    const response = yield* Effect.promise(() => h.fetch(`/api/forms/${key}/${form}/submissions`))
    const body = yield* Effect.promise(() => response.json() as Promise<{ submissions: ReadonlyArray<{ values: Record<string, unknown> }> }>)
    assert.strictEqual(response.status, 200, JSON.stringify(body))
    return body.submissions.map((submission) => submission.values["message"])
  })

/** Each Submission's message and status as Members see them, newest first. */
const statuses = (environmentId: EnvironmentId, form = "comments") =>
  Effect.gen(function*() {
    const h = yield* Harness
    const list = yield* h.client.forms.submissions({ params: { environmentId, formName: form }, query: {} })
    return list.submissions.map((submission) => [submission.values["message"], submission.status])
  })

/** Submits to the `comments` Form (or `form`) and returns the id. */
const send = (key: string, values: Record<string, unknown>, form = "comments") => submitted(key, values, { form })

const production = (project: Project) => project.environments.find((environment) => environment.name === "production")!

layer(Harness.layer())("Moderation", (it) => {
  it.effect("a new public Form holds Submissions until an owner approves them", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithComments()
      const { id: environmentId, key } = production(project)
      const form = yield* h.client.forms.get({ params: { projectId: project.id, formName: "comments" } })
      assert.strictEqual(form.moderation, "hold")

      yield* at("2026-03-01T10:00:00Z")
      const first = yield* send(key, { message: "First!" })
      yield* at("2026-03-01T10:01:00Z")
      yield* send(key, { message: "Buy pills" })

      assert.deepStrictEqual(yield* published(key), [])
      assert.deepStrictEqual(yield* statuses(environmentId), [["Buy pills", "held"], ["First!", "held"]])

      const approved = yield* h.client.forms.moderate({
        params: { environmentId, formName: "comments" },
        payload: { action: "approve", ids: [first] }
      })
      assert.deepStrictEqual(approved, { changed: 1 })
      assert.deepStrictEqual(yield* published(key), ["First!"])
      assert.deepStrictEqual(yield* statuses(environmentId), [["Buy pills", "held"], ["First!", "visible"]])
    }))

  it.effect("with \"show immediately\", new Submissions are visible straight away; switching back holds the next ones", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithComments({ moderation: "show" })
      const { id: environmentId, key } = production(project)
      yield* at("2026-03-01T10:00:00Z")
      yield* send(key, { message: "Hello", email: "ada@example.com" })
      assert.deepStrictEqual(yield* published(key), ["Hello"])

      const changed = yield* h.client.forms.update({ params: { projectId: project.id, formName: "comments" }, payload: { moderation: "hold" } })
      assert.strictEqual(changed.moderation, "hold")
      yield* at("2026-03-01T10:01:00Z")
      yield* send(key, { message: "Later" })
      assert.deepStrictEqual(yield* published(key), ["Hello"])
      assert.deepStrictEqual(yield* statuses(environmentId), [["Later", "held"], ["Hello", "visible"]])
    }))

  it.effect("owners hide, unhide, approve and delete Submissions singly and in bulk, and the read API follows", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithComments()
      const { id: environmentId, key } = production(project)
      const ids: Array<string> = []
      // Twelve Submissions: more than one IP may send in a minute, so each comes from its own.
      for (let n = 1; n <= 12; n++) {
        yield* at(`2026-03-01T10:${String(n).padStart(2, "0")}:00Z`)
        ids.push(yield* send(key, { message: `m${n}` }))
      }
      const moderate = (action: "approve" | "hide" | "unhide" | "delete", chosen: ReadonlyArray<string>) =>
        h.client.forms.moderate({ params: { environmentId, formName: "comments" }, payload: { action, ids: chosen } })

      assert.deepStrictEqual(yield* moderate("approve", ids.slice(0, 6)), { changed: 6 })
      assert.deepStrictEqual(yield* published(key), ["m6", "m5", "m4", "m3", "m2", "m1"])

      // Hiding takes held and visible ones; approving a hidden one does nothing.
      assert.deepStrictEqual(yield* moderate("hide", [ids[0]!, ids[1]!, ids[11]!]), { changed: 3 })
      assert.deepStrictEqual(yield* moderate("approve", [ids[0]!, ids[11]!]), { changed: 0 })
      assert.deepStrictEqual(yield* published(key), ["m6", "m5", "m4", "m3"])

      assert.deepStrictEqual(yield* moderate("unhide", [ids[1]!]), { changed: 1 })
      assert.deepStrictEqual(yield* published(key), ["m6", "m5", "m4", "m3", "m2"])

      // Deleting is for good, in any status; an ID that isn't this Form's is ignored.
      assert.deepStrictEqual(yield* moderate("delete", [ids[2]!, ids[0]!, ids[6]!, "sub_unknown"]), { changed: 3 })
      assert.deepStrictEqual(yield* published(key), ["m6", "m5", "m4", "m2"])
      assert.deepStrictEqual(yield* moderate("unhide", [ids[0]!]), { changed: 0 })

      const held = yield* h.client.forms.submissions({ params: { environmentId, formName: "comments" }, query: { status: "held" } })
      assert.deepStrictEqual(held.submissions.map((s) => s.values["message"]), ["m11", "m10", "m9", "m8"])
      const hidden = yield* h.client.forms.submissions({ params: { environmentId, formName: "comments" }, query: { status: "hidden" } })
      assert.deepStrictEqual(hidden.submissions.map((s) => s.values["message"]), ["m12"])
    }))

  it.effect("moderating acts only on the Form and Environment named", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithComments()
      yield* h.client.forms.create({
        params: { projectId: project.id },
        payload: { name: "guestbook", label: "Guestbook", visibility: "public", fields: [{ name: "message", type: "text" }] }
      })
      const prod = production(project)
      const dev = project.environments.find((environment) => environment.name === "dev")!
      const comment = yield* send(prod.key, { message: "Comment" })
      const signature = yield* send(prod.key, { message: "Signed" }, "guestbook")
      const devComment = yield* send(dev.key, { message: "Dev comment" })

      const approved = yield* h.client.forms.moderate({
        params: { environmentId: prod.id, formName: "comments" },
        payload: { action: "approve", ids: [comment, signature, devComment] }
      })
      assert.deepStrictEqual(approved, { changed: 1 })
      assert.deepStrictEqual(yield* published(prod.key, "guestbook"), [])
      assert.deepStrictEqual(yield* published(dev.key), [])
    }))

  it.effect("the pending badge counts held Submissions per public Form in the Environment", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithComments()
      const projectId = project.id
      yield* h.client.forms.create({
        params: { projectId },
        payload: { name: "guestbook", label: "Guestbook", visibility: "public", moderation: "show", fields: [{ name: "message", type: "text" }] }
      })
      yield* h.client.forms.create({
        params: { projectId },
        payload: { name: "feedback", label: "Feedback", fields: [{ name: "message", type: "text" }] }
      })
      const prod = production(project)
      const dev = project.environments.find((environment) => environment.name === "dev")!
      const first = yield* send(prod.key, { message: "One" })
      yield* send(prod.key, { message: "Two" })
      yield* send(prod.key, { message: "Three" })
      yield* send(prod.key, { message: "Signed" }, "guestbook")
      yield* send(prod.key, { message: "Private" }, "feedback")
      yield* send(dev.key, { message: "Dev" })

      assert.deepStrictEqual(yield* h.client.forms.pending({ params: { environmentId: prod.id } }), { comments: 3, guestbook: 0 })
      assert.deepStrictEqual(yield* h.client.forms.pending({ params: { environmentId: dev.id } }), { comments: 1, guestbook: 0 })

      yield* h.client.forms.moderate({ params: { environmentId: prod.id, formName: "comments" }, payload: { action: "hide", ids: [first] } })
      assert.deepStrictEqual(yield* h.client.forms.pending({ params: { environmentId: prod.id } }), { comments: 2, guestbook: 0 })
    }))

  it.effect("each Form's Submission count in an Environment covers every status, private Forms included, and drops deleted ones", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithComments()
      yield* h.client.forms.create({
        params: { projectId: project.id },
        payload: { name: "feedback", label: "Feedback", fields: [{ name: "message", type: "text" }] }
      })
      yield* h.client.forms.create({
        params: { projectId: project.id },
        payload: { name: "unused", label: "Unused", fields: [{ name: "message", type: "text" }] }
      })
      const prod = production(project)
      const dev = project.environments.find((environment) => environment.name === "dev")!
      const first = yield* send(prod.key, { message: "One" })
      const second = yield* send(prod.key, { message: "Two" })
      yield* send(prod.key, { message: "Three" })
      const privateOne = yield* send(prod.key, { message: "Private" }, "feedback")
      yield* send(dev.key, { message: "Dev" })
      const comments = { environmentId: prod.id, formName: "comments" }
      yield* h.client.forms.moderate({ params: comments, payload: { action: "approve", ids: [first] } })
      yield* h.client.forms.moderate({ params: comments, payload: { action: "hide", ids: [second] } })

      assert.deepStrictEqual(yield* h.client.forms.submissionCounts({ params: { environmentId: prod.id } }), { comments: 3, feedback: 1, unused: 0 })
      assert.deepStrictEqual(yield* h.client.forms.submissionCounts({ params: { environmentId: dev.id } }), { comments: 1, feedback: 0, unused: 0 })

      yield* h.client.forms.moderate({ params: comments, payload: { action: "delete", ids: [first] } })
      assert.deepStrictEqual((yield* h.client.forms.submissionCounts({ params: { environmentId: prod.id } })).comments, 2)

      // A private Form has no Moderation, but its Submissions can still be deleted.
      const deleted = yield* h.client.forms.moderate({ params: { environmentId: prod.id, formName: "feedback" }, payload: { action: "delete", ids: [privateOne] } })
      assert.deepStrictEqual(deleted, { changed: 1 })
      assert.strictEqual((yield* h.client.forms.submissionCounts({ params: { environmentId: prod.id } })).feedback, 0)
    }))

  it.effect("a viewer sees statuses, Submission and pending counts but can't moderate or change Moderation", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* projectWithComments()
      const { id: environmentId, key } = production(project)
      const id = yield* send(key, { message: "Hi" })
      yield* h.seedMember({ email: "vera@example.com", password: "vera-password" })
      const viewer = yield* h.browser()
      yield* viewer.signIn({ email: "vera@example.com", password: "vera-password" })
      yield* h.client.projects.addMember({ params: { projectId: project.id }, payload: { email: "vera@example.com", role: "viewer" } })

      const list = yield* viewer.client.forms.submissions({ params: { environmentId, formName: "comments" }, query: {} })
      assert.deepStrictEqual(list.submissions.map((s) => s.status), ["held"])
      assert.deepStrictEqual(yield* viewer.client.forms.pending({ params: { environmentId } }), { comments: 1 })
      assert.deepStrictEqual(yield* viewer.client.forms.submissionCounts({ params: { environmentId } }), { comments: 1 })

      const refusals = []
      for (const action of ["approve", "hide", "unhide", "delete"] as const) {
        refusals.push(
          yield* viewer.client.forms.moderate({ params: { environmentId, formName: "comments" }, payload: { action, ids: [id] } }).pipe(Effect.flip)
        )
      }
      refusals.push(
        yield* viewer.client.forms.update({ params: { projectId: project.id, formName: "comments" }, payload: { moderation: "show" } }).pipe(
          Effect.flip
        )
      )
      assert.deepStrictEqual(refusals.map((error) => error._tag), Array(5).fill("ProjectOwnerRequired"))
      assert.deepStrictEqual(yield* statuses(environmentId), [["Hi", "held"]])
    }))
})
