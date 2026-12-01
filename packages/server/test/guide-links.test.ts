// Guide links (GLOSSARY.md): secret addresses for a Project guide that expire a day after an
// owner makes one by copying the setup prompt (ADR 0007).
import { assert, layer } from "@effect/vitest"
import { DateTime, Effect } from "effect"
import { TestClock } from "effect/testing"
import { Harness, SITE, submit } from "./harness.ts"

const BASE = "https://flock.example.com"

/** Seeds a Member and returns a browser signed in as them. */
const signedIn = (email: string) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const password = `${email}-password`
    const id = yield* h.seedMember({ email, password, name: email.split("@")[0]! })
    const browser = yield* h.browser()
    yield* browser.signIn({ email, password })
    return { id, browser }
  })

const tags = (effects: ReadonlyArray<Effect.Effect<unknown, { readonly _tag: string }>>) =>
  Effect.forEach(effects, (e) => e.pipe(Effect.flip, Effect.map((error) => error._tag)))

/** Fetches a URL the server handed out (on the public URL) through the harness. */
const fetchGuide = (h: Harness["Service"], url: string) =>
  Effect.promise(async () => {
    const response = await h.fetch(new URL(url).pathname)
    return { response, body: await response.text() }
  })

layer(Harness.layer({ publicUrl: BASE }))("Guide links", (it) => {
  it.effect("an owner gets a link to the Project guide, which lists the Project's facts", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({ name: "Bird site", environments: ["dev"] })
      const [production, dev] = project.environments
      const link = yield* h.client.guideLinks.getOrCreate({ params: { projectId: project.id } })
      assert.match(link.url, new RegExp(`^${BASE}/docs/[A-Za-z0-9_-]{22,}$`))

      const { body, response } = yield* fetchGuide(h, link.url)
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers.get("content-type"), "text/markdown; charset=utf-8")
      assert.strictEqual(response.headers.get("cache-control"), "no-store")
      assert.match(body, /^## This Project$/m)
      assert.include(body, "Bird site")
      assert.include(body, production!.key)
      assert.include(body, dev!.key)
      assert.include(body, "cookieless")
      assert.match(body, /^## Setup$/m)
      assert.notInclude(body, "<PRODUCTION_KEY>")
    }))

  it.effect("copying again while the link is live returns the same link, also when two owners copy at once", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      const params = { projectId: project.id }
      const links = yield* Effect.all(
        Array.from({ length: 4 }, () => h.client.guideLinks.getOrCreate({ params })),
        { concurrency: "unbounded" }
      )
      assert.strictEqual(new Set(links.map((link) => link.url)).size, 1)
      const again = yield* h.client.guideLinks.getOrCreate({ params })
      assert.deepStrictEqual(again, links[0])
      const state = yield* h.client.guideLinks.state({ params })
      assert.deepStrictEqual(state, { live: links[0]! })
    }))

  it.effect("viewers and strangers can't see or make the link, and an anonymous request is refused", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const owner = yield* signedIn("olive@example.com")
      const viewer = yield* signedIn("victor@example.com")
      const stranger = yield* signedIn("sam@example.com")
      const project = yield* h.createProject({ name: "Private", as: owner.browser })
      const params = { projectId: project.id }
      yield* owner.browser.client.projects.addMember({ params, payload: { email: "victor@example.com", role: "viewer" } })
      yield* owner.browser.client.guideLinks.getOrCreate({ params })

      const asViewer = viewer.browser.client.guideLinks
      const asStranger = stranger.browser.client.guideLinks
      assert.deepStrictEqual(
        yield* tags([asViewer.state({ params }), asViewer.getOrCreate({ params }), asViewer.revoke({ params })]),
        ["ProjectOwnerRequired", "ProjectOwnerRequired", "ProjectOwnerRequired"]
      )
      assert.deepStrictEqual(
        yield* tags([asStranger.state({ params }), asStranger.getOrCreate({ params }), asStranger.revoke({ params })]),
        ["ProjectNotFound", "ProjectNotFound", "ProjectNotFound"]
      )
      // The viewer's revoke didn't touch the live link.
      assert.isNotNull((yield* owner.browser.client.guideLinks.state({ params })).live)
      const anonymous = yield* Effect.promise(() => h.fetch(`/api/projects/${project.id}/guide-link`, { method: "POST" }))
      assert.strictEqual(anonymous.status, 401)
    }))

  it.effect("the guide is built fresh on every fetch: a new Environment, a rotated key, allowed origins and the Tracking mode show up", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      const [production] = project.environments
      const { url } = yield* h.client.guideLinks.getOrCreate({ params: { projectId: project.id } })
      const before = (yield* fetchGuide(h, url)).body
      assert.include(before, production!.key)
      assert.include(before, "`cookieless`")
      assert.include(before, "This Project has no non-production Environment")

      const staging = yield* h.client.projects.addEnvironment({ params: { projectId: project.id }, payload: { name: "staging" } })
      yield* h.client.environments.update({
        params: { environmentId: staging.id },
        payload: { allowedOrigins: ["staging.example.com", "localhost"] }
      })
      const rotated = yield* h.client.environments.rotateKey({ params: { environmentId: production!.id } })
      yield* h.client.projects.update({ params: { projectId: project.id }, payload: { trackingMode: "persistent" } })

      const after = (yield* fetchGuide(h, url)).body
      assert.notInclude(after, production!.key)
      assert.include(after, `data-key="${rotated.key}"`)
      assert.include(after, "#### staging")
      assert.include(after, staging.key)
      assert.include(after, "`staging.example.com`, `localhost`")
      assert.include(after, `data-mode="persistent"`)
      assert.notInclude(after, "This Project has no non-production Environment")
      // With no `dev` Environment, local development uses the other non-production one.
      assert.include(after, `local development, previews and staging: \`${staging.key}\``)
    }))

  it.effect("a link expires 24 hours after it was made, fetching doesn't extend it, and copying afterwards makes a new link", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      yield* TestClock.setTime(Date.parse("2026-05-01T09:00:00Z"))
      const project = yield* h.createProject({})
      const params = { projectId: project.id }
      const link = yield* h.client.guideLinks.getOrCreate({ params })
      assert.strictEqual(DateTime.formatIso(link.expiresAt), "2026-05-02T09:00:00.000Z")

      yield* TestClock.setTime(Date.parse("2026-05-02T08:59:59Z"))
      assert.strictEqual((yield* fetchGuide(h, link.url)).response.status, 200)
      assert.deepStrictEqual(yield* h.client.guideLinks.state({ params }), { live: link })

      yield* TestClock.setTime(Date.parse("2026-05-02T09:00:00Z"))
      const expired = yield* fetchGuide(h, link.url)
      assert.strictEqual(expired.response.status, 410)
      assert.strictEqual(expired.response.headers.get("content-type"), "text/markdown; charset=utf-8")
      assert.strictEqual(expired.response.headers.get("cache-control"), "no-store")
      assert.deepStrictEqual(yield* h.client.guideLinks.state({ params }), {
        live: null,
        lastExpiredAt: link.expiresAt,
        lastRevokedAt: null
      })

      const fresh = yield* h.client.guideLinks.getOrCreate({ params })
      assert.notStrictEqual(fresh.url, link.url)
      assert.strictEqual(DateTime.formatIso(fresh.expiresAt), "2026-05-03T09:00:00.000Z")
      assert.strictEqual((yield* fetchGuide(h, fresh.url)).response.status, 200)
      assert.strictEqual((yield* fetchGuide(h, link.url)).response.status, 410)
    }))

  it.effect("revoking kills the live link right away, the state reports when, and copying afterwards makes a new link", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00Z"))
      const project = yield* h.createProject({ name: "Leaky" })
      const params = { projectId: project.id }
      const link = yield* h.client.guideLinks.getOrCreate({ params })
      assert.strictEqual((yield* fetchGuide(h, link.url)).response.status, 200)

      yield* TestClock.setTime(Date.parse("2026-07-01T10:30:00Z"))
      yield* h.client.guideLinks.revoke({ params })
      const revoked = yield* fetchGuide(h, link.url)
      assert.strictEqual(revoked.response.status, 410)
      assert.notInclude(revoked.body, "Leaky")
      const unknown = yield* fetchGuide(h, `${BASE}/docs/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`)
      assert.strictEqual(revoked.body, unknown.body)
      const state = yield* h.client.guideLinks.state({ params })
      assert.deepStrictEqual(state, {
        live: null,
        lastExpiredAt: null,
        lastRevokedAt: DateTime.makeUnsafe("2026-07-01T10:30:00Z")
      })

      const fresh = yield* h.client.guideLinks.getOrCreate({ params })
      assert.notStrictEqual(fresh.url, link.url)
      assert.strictEqual((yield* fetchGuide(h, fresh.url)).response.status, 200)
      assert.strictEqual((yield* fetchGuide(h, link.url)).response.status, 410)
    }))

  it.effect("revoking with no live link does nothing: a never-linked Project stays so, and an expired link stays expired", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      yield* TestClock.setTime(Date.parse("2026-08-01T09:00:00Z"))
      const project = yield* h.createProject({})
      const params = { projectId: project.id }
      yield* h.client.guideLinks.revoke({ params })
      assert.deepStrictEqual(yield* h.client.guideLinks.state({ params }), { live: null, lastExpiredAt: null, lastRevokedAt: null })

      const link = yield* h.client.guideLinks.getOrCreate({ params })
      yield* TestClock.adjust("25 hours")
      yield* h.client.guideLinks.revoke({ params })
      assert.deepStrictEqual(yield* h.client.guideLinks.state({ params }), {
        live: null,
        lastExpiredAt: link.expiresAt,
        lastRevokedAt: null
      })
    }))

  it.effect("a Project that never had a link says so", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      assert.deepStrictEqual(
        yield* h.client.guideLinks.state({ params: { projectId: project.id } }),
        { live: null, lastExpiredAt: null, lastRevokedAt: null }
      )
    }))

  it.effect("unknown and expired links get the same 410, which doesn't name the Project and points to the Integration guide", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      yield* TestClock.setTime(Date.parse("2026-06-01T09:00:00Z"))
      const project = yield* h.createProject({ name: "Secret garden" })
      const link = yield* h.client.guideLinks.getOrCreate({ params: { projectId: project.id } })
      yield* TestClock.adjust("24 hours")

      const expired = yield* fetchGuide(h, link.url)
      const unknown = yield* fetchGuide(h, `${BASE}/docs/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`)
      assert.strictEqual(unknown.response.status, 410)
      assert.strictEqual(unknown.body, expired.body)
      assert.notInclude(expired.body, "Secret garden")
      assert.match(expired.body, /expired/)
      assert.match(expired.body, /setup prompt/)
      assert.include(expired.body, `${BASE}/docs`)
    }))

  it.effect("the Project guide's curl example, pasted as it is, sends an Event that is accepted", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      const { url } = yield* h.client.guideLinks.getOrCreate({ params: { projectId: project.id } })
      const { body } = yield* fetchGuide(h, url)
      const command = /```sh\n(curl [\s\S]*?)\n```/.exec(body)?.[1]?.replaceAll("\\\n", " ")
      assert.isDefined(command)
      const target = /curl -X POST (\S+)/.exec(command!)?.[1]
      const header = /-H '([^:]+): ([^']+)'/.exec(command!)
      const data = /-d '([^']+)'/.exec(command!)?.[1]
      assert.strictEqual(target, `${BASE}/api/ingest`)

      const response = yield* Effect.promise(() =>
        h.fetch(new URL(target!).pathname, { method: "POST", headers: { [header![1]!]: header![2]! }, body: data! })
      )
      assert.strictEqual(response.status, 200)
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), { accepted: 1, rejected: [] })
    }))

  it.effect("the guide lists every Form, private ones included, and a Form added or changed shows up on the next fetch", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      const projectId = project.id
      const { url } = yield* h.client.guideLinks.getOrCreate({ params: { projectId } })
      assert.include((yield* fetchGuide(h, url)).body, "This Project has no Forms yet")

      yield* h.client.forms.create({
        params: { projectId },
        payload: { name: "contact", label: "Contact", fields: [{ name: "email", type: "email", required: true }] }
      })
      const first = (yield* fetchGuide(h, url)).body
      assert.include(first, "#### contact (Contact)")
      assert.include(first, "Visibility: `private`")
      assert.include(first, "| `email` | `email` | yes | no |")

      yield* h.client.forms.create({
        params: { projectId },
        payload: {
          name: "guestbook",
          label: "Guestbook",
          visibility: "public",
          fields: [{ name: "name", type: "text", required: true }, { name: "secret", type: "text", private: true }]
        }
      })
      yield* h.client.forms.update({
        params: { projectId, formName: "contact" },
        payload: { redirectUrl: "https://example.com/thanks" }
      })
      yield* h.client.forms.removeField({ params: { projectId, formName: "guestbook", fieldName: "name" } })
      yield* h.client.forms.addField({ params: { projectId, formName: "guestbook" }, payload: { name: "message", type: "long_text" } })

      const second = (yield* fetchGuide(h, url)).body
      assert.include(second, "Redirect URL: `https://example.com/thanks`")
      assert.include(second, "#### guestbook (Guestbook)")
      assert.include(second, "Moderation: `hold`")
      assert.include(second, "| `secret` | `text`, at most 200 characters | no | **yes** |")
      assert.include(second, "| `message` | `long_text`, at most 5000 characters | no | no |")
      assert.notInclude(second, "| `name` |")
    }))

  it.effect("a Form's flock.submit call, taken from the Project guide, is accepted from an allowed origin", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      const [production] = project.environments
      yield* h.client.environments.update({ params: { environmentId: production!.id }, payload: { allowedOrigins: ["example.com"] } })
      yield* h.client.forms.create({
        params: { projectId: project.id },
        payload: {
          name: "kitchen-sink",
          label: "Every field type",
          fields: [
            { name: "title", type: "text", required: true, maxLength: 3 },
            { name: "body", type: "long_text" },
            { name: "email", type: "email", required: true },
            { name: "website", type: "url" },
            { name: "rating", type: "number" },
            { name: "agree", type: "checkbox", required: true },
            { name: "extra_data", type: "json" }
          ]
        }
      })
      const { url } = yield* h.client.guideLinks.getOrCreate({ params: { projectId: project.id } })
      const { body } = yield* fetchGuide(h, url)
      const call = /window\.flock\?\.submit\("kitchen-sink", (\{.*\})\)$/m.exec(body)
      assert.isNotNull(call)
      const values = JSON.parse(call![1]!) as Record<string, unknown>

      // What the browser script sends for flock.submit(form, values), with the tag's data-key.
      const key = /data-key="([^"]+)"/.exec(body)?.[1]
      assert.strictEqual(key, production!.key)
      const sent = yield* submit(key!, { values, pageUrl: `${SITE}/contact`, _website: "" }, { form: "kitchen-sink" })
      assert.strictEqual(sent.status, 200)
      const list = yield* h.client.forms.submissions({
        params: { environmentId: production!.id, formName: "kitchen-sink" },
        query: {}
      })
      assert.deepStrictEqual(list.submissions.map((s) => s.values), [values])
    }))

  it.effect("deleting the Project kills its link", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      const link = yield* h.client.guideLinks.getOrCreate({ params: { projectId: project.id } })
      yield* h.client.projects.delete({ params: { projectId: project.id } })
      assert.strictEqual((yield* fetchGuide(h, link.url)).response.status, 410)
    }))
})
