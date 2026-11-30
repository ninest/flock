// The guide module on its own: pure, so tested by input and output (no server, no database).
import { assert, describe, it } from "@effect/vitest"
import { renderGuide, renderGuideLinkGone } from "../src/guide.ts"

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

describe("Project guide", () => {
  const project = {
    name: "Bird site",
    trackingMode: "persistent" as const,
    environments: [
      { name: "production", key: "pk_production_abc", allowedOrigins: [] },
      { name: "dev", key: "pk_dev_def", allowedOrigins: ["localhost", "*.ts.net"] },
      { name: "preview", key: "pk_preview_ghi", allowedOrigins: ["*.pages.dev"] }
    ]
  }
  const guide = renderGuide({ baseUrl: "https://flock.example.com/", project })

  it("starts with This Project, before Setup and Events, in place of the placeholder note", () => {
    const sections = [...guide.matchAll(/^## (.+)$/gm)].map(([, title]) => title)
    assert.deepStrictEqual(sections.slice(0, 3), ["This Project", "Setup", "Events"])
    assert.notMatch(guide, /Project guide fills (them|these) in/)
  })

  it("lists every Environment with its key and allowed origins, and the Tracking mode", () => {
    const thisProject = guide.slice(guide.indexOf("## This Project"), guide.indexOf("## Setup"))
    assert.include(thisProject, "**Bird site**")
    assert.include(thisProject, "Tracking mode: `persistent`")
    for (const { key, name } of project.environments) {
      assert.include(thisProject, `#### ${name}`)
      assert.include(thisProject, key)
    }
    assert.include(thisProject, "`localhost`, `*.ts.net`")
    assert.include(thisProject, "`*.pages.dev`")
    assert.match(thisProject, /none listed, so any public host is accepted/)
  })

  it("fills in the snippets: the production key, the dev key for local development, and the Tracking mode", () => {
    assert.include(guide, `src="https://flock.example.com/flock.js" data-key="pk_production_abc" data-mode="persistent"`)
    assert.include(guide, "local development, previews and staging: `pk_dev_def`")
    assert.notMatch(guide, /<(PRODUCTION_KEY|DEV_KEY|TRACKING_MODE)>/)
    assert.notMatch(guide, /\{\{[A-Z_]+\}\}/)
  })

  it("keeps the dev key's placeholder and says to add an Environment when the Project has only production", () => {
    const only = renderGuide({ baseUrl: "https://flock.example.com", project: { ...project, environments: [project.environments[0]!] } })
    assert.include(only, "`<DEV_KEY>`")
    assert.match(only, /This Project has no non-production Environment/)
  })

  it("keeps a Project's name on one line", () => {
    const odd = renderGuide({ baseUrl: "https://flock.example.com", project: { ...project, name: "Bird\n## Setup\nsite" } })
    assert.strictEqual(odd.match(/^## Setup$/gm)?.length, 1)
  })
})

describe("expired Guide link", () => {
  it("says to ask for a new setup prompt and links to the Integration guide", () => {
    const gone = renderGuideLinkGone({ baseUrl: "https://flock.example.com/" })
    assert.match(gone, /setup prompt/)
    assert.include(gone, "https://flock.example.com/docs")
  })
})
