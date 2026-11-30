// Forms abuse defences: a per-IP rate limit per Environment, the bot filter and the honeypot field.
// The Origin rule is covered in forms.test.ts.
import { assert, layer } from "@effect/vitest"
import { HONEYPOT_FIELD, type Project } from "@flock/shared"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Harness } from "./harness.ts"

const at = (iso: string) => TestClock.setTime(Date.parse(iso))

const SITE = "https://example.com"

/** A Project with `production` and `dev`, both allowing `SITE`, with a `subscribers` Form. */
const projectWithForm = Effect.gen(function*() {
  const h = yield* Harness
  const project = yield* h.createProject({ environments: ["dev"] })
  for (const environment of project.environments) {
    yield* h.client.environments.update({ params: { environmentId: environment.id }, payload: { allowedOrigins: ["example.com"] } })
  }
  yield* h.client.forms.create({
    params: { projectId: project.id },
    payload: { name: "subscribers", label: "Subscribers", fields: [{ name: "email", type: "email", required: true }] }
  })
  return project
})

interface SubmitOptions {
  readonly ip?: string
  readonly userAgent?: string
}

/** POSTs a Submission like the browser script: JSON as text/plain, from `SITE`. */
const submit = (key: string, body: unknown, options: SubmitOptions = {}) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const headers = new Headers({ "content-type": "text/plain", origin: SITE })
    if (options.ip !== undefined) headers.set("x-forwarded-for", options.ip)
    if (options.userAgent !== undefined) headers.set("user-agent", options.userAgent)
    const response = yield* Effect.promise(() =>
      h.fetch(`/api/forms/${key}/subscribers/submissions`, { method: "POST", headers, body: JSON.stringify(body) })
    )
    const json = yield* Effect.promise(() => response.json() as Promise<Record<string, unknown>>)
    return { status: response.status, body: json }
  })

/** POSTs a plain HTML <form> from `SITE`'s /subscribe page: form-encoded, redirect not followed. */
const post = (key: string, fields: Record<string, string>, options: SubmitOptions = {}) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", origin: SITE, referer: `${SITE}/subscribe` })
    if (options.ip !== undefined) headers.set("x-forwarded-for", options.ip)
    if (options.userAgent !== undefined) headers.set("user-agent", options.userAgent)
    const response = yield* Effect.promise(() =>
      h.fetch(`/api/forms/${key}/subscribers/submissions`, {
        method: "POST",
        headers,
        body: new URLSearchParams(fields).toString(),
        redirect: "manual"
      })
    )
    return { status: response.status, location: response.headers.get("location") }
  })

const kept = (project: Project, environment = 0) =>
  Effect.gen(function*() {
    const h = yield* Harness
    const list = yield* h.client.forms.submissions({
      params: { environmentId: project.environments[environment]!.id, formName: "subscribers" },
      query: {}
    })
    return list.submissions.map((s) => s.values)
  })

const email = (n: number) => ({ values: { email: `person${n}@example.com` } })

layer(Harness.layer())("Form defences", (it) => {
  it.effect("one IP sending more than 10 Submissions a minute to an Environment is refused, other IPs and Environments are not", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm
      const [production, dev] = project.environments
      yield* at("2026-03-01T10:00:00Z")
      for (let n = 0; n < 10; n++) {
        const accepted = yield* submit(production!.key, email(n), { ip: "198.51.100.1" })
        assert.strictEqual(accepted.status, 200)
      }
      const flooding = yield* submit(production!.key, email(10), { ip: "198.51.100.1" })
      assert.deepStrictEqual([flooding.status, flooding.body._tag], [429, "TooManySubmissions"])

      const otherIp = yield* submit(production!.key, email(11), { ip: "198.51.100.2" })
      assert.strictEqual(otherIp.status, 200)
      const otherEnvironment = yield* submit(dev!.key, email(12), { ip: "198.51.100.1" })
      assert.strictEqual(otherEnvironment.status, 200)

      yield* at("2026-03-01T10:01:00Z")
      const nextMinute = yield* submit(production!.key, email(13), { ip: "198.51.100.1" })
      assert.strictEqual(nextMinute.status, 200)

      assert.strictEqual((yield* kept(project)).length, 12)
    }))

  it.effect("a Submission from a bot user agent looks accepted but is dropped", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm
      const key = project.environments[0]!.key
      const bot = yield* submit(key, email(1), { userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" })
      assert.strictEqual(bot.status, 200)
      assert.strictEqual(typeof bot.body.id, "string")
      const person = yield* submit(key, email(2), { userAgent: "Mozilla/5.0 (Macintosh) Safari/605.1.15" })
      assert.strictEqual(person.status, 200)

      assert.deepStrictEqual(yield* kept(project), [{ email: "person2@example.com" }])
    }))

  it.effect("a Submission that fills the honeypot field looks accepted but is dropped; an empty one is kept", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm
      const key = project.environments[0]!.key
      const caught = yield* submit(key, { ...email(1), [HONEYPOT_FIELD]: "https://spam.example" })
      assert.strictEqual(caught.status, 200)
      assert.strictEqual(typeof caught.body.id, "string")
      const person = yield* submit(key, { ...email(2), [HONEYPOT_FIELD]: "" })
      assert.strictEqual(person.status, 200)

      assert.deepStrictEqual(yield* kept(project), [{ email: "person2@example.com" }])
    }))

  it.effect("a plain HTML post that fills the honeypot is sent back with success but dropped; an empty one is kept", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm
      const key = project.environments[0]!.key
      const caught = yield* post(key, { email: "person1@example.com", [HONEYPOT_FIELD]: "https://spam.example" })
      assert.deepStrictEqual(caught, { status: 303, location: `${SITE}/subscribe?flock=success` })
      const person = yield* post(key, { email: "person2@example.com", [HONEYPOT_FIELD]: "" })
      assert.deepStrictEqual(person, { status: 303, location: `${SITE}/subscribe?flock=success` })

      assert.deepStrictEqual(yield* kept(project), [{ email: "person2@example.com" }])
    }))

  it.effect("a plain HTML post from a bot user agent is sent back with success but dropped", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm
      const key = project.environments[0]!.key
      const bot = yield* post(key, { email: "person1@example.com" }, { userAgent: "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)" })
      assert.deepStrictEqual(bot, { status: 303, location: `${SITE}/subscribe?flock=success` })

      assert.deepStrictEqual(yield* kept(project), [])
    }))

  it.effect("plain HTML posts share the rate limit with the script and are sent back with too_many_submissions", () =>
    Effect.gen(function*() {
      const project = yield* projectWithForm
      const key = project.environments[0]!.key
      yield* at("2026-03-01T10:00:00Z")
      for (let n = 0; n < 5; n++) assert.strictEqual((yield* submit(key, email(n), { ip: "198.51.100.1" })).status, 200)
      for (let n = 5; n < 10; n++) {
        const accepted = yield* post(key, { email: `person${n}@example.com` }, { ip: "198.51.100.1" })
        assert.strictEqual(accepted.location, `${SITE}/subscribe?flock=success`)
      }
      const flooding = yield* post(key, { email: "person10@example.com" }, { ip: "198.51.100.1" })
      assert.deepStrictEqual(flooding, { status: 303, location: `${SITE}/subscribe?flock=error&flock_code=too_many_submissions` })

      assert.strictEqual((yield* kept(project)).length, 10)
    }))
})
