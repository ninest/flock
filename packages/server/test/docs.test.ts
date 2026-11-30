// The Integration guide at /docs: public Markdown for coding agents (GLOSSARY.md).
import { assert, layer } from "@effect/vitest"
import type { IngestResult } from "@flock/shared"
import { Effect } from "effect"
import { Harness } from "./harness.ts"

const getDocs = (h: Harness["Service"], headers: Record<string, string> = {}) =>
  Effect.promise(async () => {
    const response = await h.fetch("/docs", { headers })
    return { response, body: await response.text() }
  })

layer(Harness.layer({ publicUrl: "https://flock.example.com" }))("Integration guide", (it) => {
  it.effect("is served as Markdown to anyone, without a session, and never cached", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { body, response } = yield* getDocs(h)
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers.get("content-type"), "text/markdown; charset=utf-8")
      assert.strictEqual(response.headers.get("cache-control"), "no-store")
      assert.match(body, /^## Setup$/m)
      assert.match(body, /^## Events$/m)
    }))

  it.effect("isn't swallowed by the dashboard when a browser asks for HTML", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { body, response } = yield* getDocs(h, { accept: "text/html" })
      assert.strictEqual(response.status, 200)
      assert.notInclude(body, `<div id="root">`)
      assert.match(body, /^## Setup$/m)
    }))

  it.effect("builds its URLs from FLOCK_PUBLIC_URL", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { body } = yield* getDocs(h)
      assert.include(body, `src="https://flock.example.com/flock.js"`)
      assert.include(body, "https://flock.example.com/api/ingest")
      assert.include(body, "https://flock.example.com/api/docs")
      assert.notInclude(body, "flock.test")
    }))

  it.effect("its curl example, with a real key, sends an Event that is accepted", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const { environments: [production] } = yield* h.createProject({})
      const { body } = yield* getDocs(h)
      const curl = /```sh\n(curl [\s\S]*?)\n```/.exec(body)?.[1]
      assert.isDefined(curl)
      const command = curl!.replaceAll("\\\n", " ")
      const url = /curl -X POST (\S+)/.exec(command)?.[1]
      const header = /-H '([^:]+): ([^']+)'/.exec(command)
      const data = /-d '([^']+)'/.exec(command)?.[1]
      assert.strictEqual(url, "https://flock.example.com/api/ingest")
      assert.include(data, "<PRODUCTION_KEY>")

      const response = yield* Effect.promise(() =>
        h.fetch(new URL(url!).pathname, {
          method: "POST",
          headers: { [header![1]!]: header![2]! },
          body: data!.replace("<PRODUCTION_KEY>", production!.key)
        })
      )
      assert.strictEqual(response.status, 200)
      const result = (yield* Effect.promise(() => response.json())) as IngestResult
      assert.deepStrictEqual(result, { accepted: 1, rejected: [] })
    }))
})

layer(Harness.layer({ zeroConfig: true }))("Integration guide without FLOCK_PUBLIC_URL", (it) => {
  it.effect("builds its URLs from the request's host", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const response = yield* Effect.promise(() => h.fetch("http://flock.internal:8080/docs"))
      const body = yield* Effect.promise(() => response.text())
      assert.include(body, `src="http://flock.internal:8080/flock.js"`)
      assert.include(body, "http://flock.internal:8080/api/docs")
    }))

  it.effect("takes the scheme from X-Forwarded-Proto when a proxy is trusted", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const response = yield* Effect.promise(() =>
        h.fetch("http://flock.example.org/docs", { headers: { "x-forwarded-proto": "https" } })
      )
      assert.include(yield* Effect.promise(() => response.text()), "https://flock.example.org/api/docs")
    }))
})

layer(Harness.layer({ zeroConfig: true, trustedProxies: "" }))("Integration guide with no trusted proxy", (it) => {
  it.effect("ignores X-Forwarded-Proto", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const response = yield* Effect.promise(() =>
        h.fetch("http://flock.example.org/docs", { headers: { "x-forwarded-proto": "https" } })
      )
      assert.include(yield* Effect.promise(() => response.text()), "http://flock.example.org/api/docs")
    }))
})
