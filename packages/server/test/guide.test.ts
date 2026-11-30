// The guide module on its own: pure, so tested by input and output (no server, no database).
import { assert, describe, it } from "@effect/vitest"
import { renderGuide } from "../src/guide.ts"

describe("Integration guide", () => {
  const guide = renderGuide({ baseUrl: "https://flock.example.com" })

  it("has the Setup and Events sections", () => {
    assert.match(guide, /^## Setup$/m)
    assert.match(guide, /^## Events$/m)
  })

  it("shows keys and Project facts as marked placeholders, with a note that a Project guide fills them in", () => {
    assert.include(guide, "<PRODUCTION_KEY>")
    assert.include(guide, "<DEV_KEY>")
    assert.include(guide, "<TRACKING_MODE>")
    assert.match(guide, /Project guide fills (them|these) in/)
    assert.notMatch(guide, /pk_(production|dev)_[A-Za-z0-9]/, "no real key")
  })

  it("leaves no unfilled template markers", () => {
    assert.notMatch(guide, /\{\{[A-Z_]+\}\}/)
  })

  it("builds every URL from the base URL", () => {
    assert.include(guide, `src="https://flock.example.com/flock.js"`)
    assert.include(guide, "https://flock.example.com/api/ingest")
    const others = [...guide.matchAll(/https?:\/\/[^\s"'`)<>]+/g)].map(([url]) => url)
      .filter((url) => !url.startsWith("https://flock.example.com/"))
    assert.deepStrictEqual(others, [])
  })

  it("links once to the API reference, and asks the agent to leave a note in the repo's agent docs", () => {
    assert.strictEqual(guide.split("https://flock.example.com/api/docs").length - 1, 1)
    assert.match(guide, /agent docs/)
    assert.match(guide, /setup prompt/)
  })
})
