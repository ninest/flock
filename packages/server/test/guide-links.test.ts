// Guide links (GLOSSARY.md): secret addresses for a Project guide that expire a day after an
// owner makes one by copying the setup prompt (ADR 0007).
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { Harness } from "./harness.ts"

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

      assert.deepStrictEqual(
        yield* tags([viewer.browser.client.guideLinks.state({ params }), viewer.browser.client.guideLinks.getOrCreate({ params })]),
        ["ProjectOwnerRequired", "ProjectOwnerRequired"]
      )
      assert.deepStrictEqual(
        yield* tags([stranger.browser.client.guideLinks.state({ params }), stranger.browser.client.guideLinks.getOrCreate({ params })]),
        ["ProjectNotFound", "ProjectNotFound"]
      )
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
})
