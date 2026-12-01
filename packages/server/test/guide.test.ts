// The guide module on its own: pure, so tested by input and output (no server, no database).
import { assert, describe, it } from "@effect/vitest"
import type { FormField } from "@flock/shared"
import { renderGuide, renderGuideLinkGone } from "../src/guide.ts"

const field = (name: string, type: FormField["type"], extra: Partial<FormField> = {}): FormField => ({
  name,
  type,
  required: false,
  maxLength: type === "text" ? 200 : type === "long_text" ? 5000 : null,
  private: false,
  removed: false,
  ...extra
})

describe("Integration guide", () => {
  const guide = renderGuide({ baseUrl: "https://flock.example.com" })

  it("has the Setup, Events and Forms sections", () => {
    assert.match(guide, /^## Setup$/m)
    assert.match(guide, /^## Events$/m)
    assert.match(guide, /^## Forms$/m)
  })

  it("explains Forms with placeholders: flock.submit, plain HTML posts to the base URL, and that Submissions are not Events", () => {
    const forms = guide.slice(guide.indexOf("## Forms"))
    assert.include(forms, `window.flock?.submit("<FORM_NAME>"`)
    assert.include(forms, `action="https://flock.example.com/api/forms/<PRODUCTION_KEY>/<FORM_NAME>/submissions"`)
    assert.match(forms, /Submissions are not Events/)
    assert.include(forms, `name="_website"`)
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
    ],
    forms: [
      {
        name: "subscribers",
        label: "Subscribers",
        visibility: "private" as const,
        moderation: "hold" as const,
        redirectUrl: null,
        fields: [field("email", "email", { required: true }), field("reason", "text", { maxLength: 50 })]
      },
      {
        name: "guestbook",
        label: "Guest book",
        visibility: "public" as const,
        moderation: "show" as const,
        redirectUrl: "https://bird.example.com/thanks",
        fields: [
          field("name", "text", { required: true }),
          field("contact-email", "email", { private: true }),
          field("rating", "number"),
          field("agree", "checkbox", { required: true }),
          field("extra", "json"),
          field("old", "text", { removed: true })
        ]
      }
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

  it("lists every Form, private ones included, with its fields, visibility, Moderation and redirect URL, marking Private fields", () => {
    const forms = guide.slice(guide.indexOf("### Forms"), guide.indexOf("## Setup"))
    assert.include(forms, "#### subscribers (Subscribers)")
    assert.include(forms, "#### guestbook (Guest book)")
    assert.include(forms, "| `email` | `email` | yes | no |")
    assert.include(forms, "| `reason` | `text`, at most 50 characters | no | no |")
    assert.include(forms, "| `contact-email` | `email` | no | **yes** |")
    assert.include(forms, "| `agree` | `checkbox` | yes | no |")
    assert.notInclude(forms, "`old`", "removed fields aren't listed")
    const [subscribers, guestbook] = forms.split("#### guestbook")
    assert.match(subscribers!, /Visibility: `private`/)
    assert.match(subscribers!, /Redirect URL: none/)
    assert.match(guestbook!, /Visibility: `public`/)
    assert.match(guestbook!, /Moderation: `show`/)
    assert.include(guestbook!, "Redirect URL: `https://bird.example.com/thanks`")
  })

  it("has a ready-made flock.submit call and plain HTML form for each Form, with the production key", () => {
    const forms = guide.slice(guide.indexOf("### Forms"), guide.indexOf("## Setup"))
    assert.include(forms, `window.flock?.submit("subscribers", {"email":"ada@example.com","reason":"Hello"})`)
    assert.include(forms, `window.flock?.submit("guestbook", {"name":"Hello","contact-email":"ada@example.com","rating":1,"agree":true,"extra":{}})`)
    assert.include(forms, `<form method="post" action="https://flock.example.com/api/forms/pk_production_abc/guestbook/submissions">`)
    assert.include(forms, `<input type="email" name="contact-email">`)
    assert.include(forms, `name="_website"`)
  })

  it("says when a Project has no Forms yet", () => {
    const none = renderGuide({ baseUrl: "https://flock.example.com", project: { ...project, forms: [] } })
    assert.match(none, /This Project has no Forms yet/)
  })

  it("says an Environment without allowed origins takes no Submissions", () => {
    const thisProject = guide.slice(guide.indexOf("## This Project"), guide.indexOf("### Forms"))
    const production = thisProject.slice(thisProject.indexOf("#### production"), thisProject.indexOf("#### dev"))
    assert.match(production, /Forms accept no Submissions/)
    assert.notMatch(thisProject.slice(thisProject.indexOf("#### dev")), /Forms accept no Submissions/)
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
