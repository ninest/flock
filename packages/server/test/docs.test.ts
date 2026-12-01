// The Integration guide at /docs: public Markdown for coding agents (GLOSSARY.md).
import { assert, layer } from "@effect/vitest"
import { type IngestResult, SUBMIT_RATE_LIMIT } from "@flock/shared"
import { Effect } from "effect"
import { Harness, post, submit, type SubmitOptions } from "./harness.ts"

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
      assert.match(body, /^## Forms$/m)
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

  it.effect("its Forms error table and redirect markers match what the server answers, code for code", () =>
    Effect.gen(function*() {
      const h = yield* Harness
      const project = yield* h.createProject({})
      const [production] = project.environments
      yield* h.client.environments.update({ params: { environmentId: production!.id }, payload: { allowedOrigins: ["example.com"] } })
      yield* h.client.forms.create({
        params: { projectId: project.id },
        payload: {
          name: "subscribers",
          label: "Subscribers",
          fields: [{ name: "email", type: "email", required: true }, { name: "reason", type: "text", maxLength: 5 }]
        }
      })
      const key = production!.key
      const ok = { email: "ada@example.com" }
      let ip = 0
      const fresh = () => ({ ip: `198.51.100.${++ip}` })
      /** For each code: the options and values that make the server answer with it. */
      const scenarios: Record<string, () => { readonly key: string; readonly values: Record<string, string>; readonly options: SubmitOptions }> = {
        unknown_field: () => ({ key, values: { ...ok, nickname: "ada" }, options: fresh() }),
        required: () => ({ key, values: { reason: "hi" }, options: fresh() }),
        wrong_type: () => ({ key, values: { email: "not an address" }, options: fresh() }),
        too_long: () => ({ key, values: { ...ok, reason: "far too long" }, options: fresh() }),
        origin_not_allowed: () => ({ key, values: ok, options: { ...fresh(), origin: "https://elsewhere.example.net" } }),
        too_many_submissions: () => ({ key, values: ok, options: { ip: "198.51.100.250" } }),
        unknown_key: () => ({ key: "pk_production_nope", values: ok, options: fresh() }),
        form_not_found: () => ({ key, values: ok, options: { ...fresh(), form: "nope" } })
      }
      for (let i = 0; i < SUBMIT_RATE_LIMIT; i++) yield* submit(key, { values: ok }, { ip: "198.51.100.250" })

      const { body } = yield* getDocs(h)
      const forms = body.slice(body.indexOf("## Forms"))
      const rows = [...forms.matchAll(/^\| `([a-z_]+)` \| (\d{3}) \| `(\w+)` \| `(\w+)` \|/gm)]
        .map(([, code, status, tag, errorCode]) => ({ code: code!, status: Number(status), tag: tag!, errorCode: errorCode! }))
      assert.deepStrictEqual(rows.map((row) => row.code).sort(), Object.keys(scenarios).sort(), "every code is documented, and only those")

      for (const row of rows) {
        const scenario = scenarios[row.code]!()
        const json = yield* submit(scenario.key, { values: scenario.values }, scenario.options)
        // flock.submit's error.code is the body's `code`, else its `_tag`.
        assert.deepStrictEqual(
          { status: json.status, tag: json.body["_tag"], errorCode: json.body["code"] ?? json.body["_tag"] },
          { status: row.status, tag: row.tag, errorCode: row.errorCode },
          row.code
        )
        const html = yield* post(scenario.key, scenario.values, scenario.options)
        assert.strictEqual(html.status, 303)
        const marker = new URL(html.location!).searchParams
        assert.strictEqual(marker.get("flock"), "error", row.code)
        assert.strictEqual(marker.get("flock_code"), row.code)
        if (json.body["field"] !== undefined) {
          assert.strictEqual(marker.get("flock_field"), json.body["field"])
          assert.include(forms, "&flock_field=<field>")
        }
      }

      const sent = yield* post(key, ok, fresh())
      assert.strictEqual(new URL(sent.location!).search, "?flock=success")
      assert.include(forms, "`flock=success`")
      assert.include(forms, "`flock=error&flock_code=<code>`")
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
