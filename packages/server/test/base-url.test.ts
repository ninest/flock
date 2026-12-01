// The Instance's base URL: X-Forwarded-Proto counts only when the request came through a proxy
// FLOCK_TRUSTED_PROXIES trusts, by the same rules as the client IP.
import { assert, describe, it } from "@effect/vitest"
import { Option } from "effect"
import { HttpServerRequest } from "effect/http"
import { baseUrl } from "../src/base-url.ts"
import { parseTrustedProxies, type TrustedProxies } from "../src/client-ip.ts"

const trust = (value: string): TrustedProxies => {
  const parsed = parseTrustedProxies(value)
  if (typeof parsed === "string") throw new Error(parsed)
  return parsed
}

/** A request to flock.example.org over plain HTTP, saying it was HTTPS, from `peer`. */
const viaProxy = (peer: string | null) =>
  HttpServerRequest.fromWeb(
    new Request("http://flock.example.org/docs", { headers: { "x-forwarded-proto": "https" } })
  ).modify({ remoteAddress: Option.fromNullishOr(peer) })

const base = (peer: string | null, trusted: string) => baseUrl(viaProxy(peer), Option.none(), trust(trusted))

describe("baseUrl", () => {
  it("ignores X-Forwarded-Proto when no proxy is trusted", () => {
    assert.strictEqual(base("10.0.0.1", ""), "http://flock.example.org")
  })

  it("takes the scheme from X-Forwarded-Proto behind a trusted hop", () => {
    assert.strictEqual(base("10.0.0.1", "1"), "https://flock.example.org")
  })

  it("takes the scheme from X-Forwarded-Proto when the peer is in a trusted range", () => {
    assert.strictEqual(base("10.0.0.1", "10.0.0.0/8"), "https://flock.example.org")
  })

  it("ignores X-Forwarded-Proto when the peer is outside the trusted ranges", () => {
    assert.strictEqual(base("203.0.113.9", "10.0.0.0/8"), "http://flock.example.org")
  })

  it("ignores X-Forwarded-Proto with trusted ranges when the peer is unknown", () => {
    assert.strictEqual(base(null, "10.0.0.0/8"), "http://flock.example.org")
  })

  it("prefers FLOCK_PUBLIC_URL, without a trailing slash", () => {
    assert.strictEqual(
      baseUrl(viaProxy("10.0.0.1"), Option.some("https://stats.example.org/"), trust("1")),
      "https://stats.example.org"
    )
  })
})
