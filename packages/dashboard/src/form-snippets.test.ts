import type { Form } from "@flock/shared"
import { describe, expect, it } from "vitest"
import { htmlSnippet, scriptSnippet } from "./form-snippets.ts"

const field = (
  name: string,
  type: Form["fields"][number]["type"],
  required = false,
  maxLength: number | null = null,
  removed = false
) => ({ name, type, required, maxLength, private: false, removed })

const subscribers = {
  name: "subscribers",
  fields: [field("email", "email", true), field("reason", "text", false, 200), field("rating", "number"), field("agree", "checkbox")]
}
const site = { origin: "https://flock.example.com", key: "pk_production_abc" }

describe("htmlSnippet", () => {
  it("posts every field to the Form's submit URL with matching input types and limits, and a hidden, empty honeypot field", () =>
    expect(htmlSnippet(subscribers, site)).toBe(`<form method="post" action="https://flock.example.com/api/forms/pk_production_abc/subscribers/submissions">
  <label>email <input type="email" name="email" required></label>
  <label>reason <input type="text" name="reason" maxlength="200"></label>
  <label>rating <input type="number" name="rating" step="any"></label>
  <label><input type="checkbox" name="agree"> agree</label>
  <div hidden aria-hidden="true"><input type="text" name="_website" tabindex="-1" autocomplete="off"></div>
  <button type="submit">Send</button>
</form>`))

  it("uses a textarea for long text and JSON", () =>
    expect(htmlSnippet({ name: "notes", fields: [field("body", "long_text", true, 5000), field("data", "json")] }, site)).toBe(
      `<form method="post" action="https://flock.example.com/api/forms/pk_production_abc/notes/submissions">
  <label>body <textarea name="body" required maxlength="5000"></textarea></label>
  <label>data <textarea name="data"></textarea></label>
  <div hidden aria-hidden="true"><input type="text" name="_website" tabindex="-1" autocomplete="off"></div>
  <button type="submit">Send</button>
</form>`
    ))
})

const withRemoved = { name: "subscribers", fields: [field("email", "email", true), field("old", "text", true, 200, true)] }

describe("removed fields", () => {
  it("are left out of both snippets", () => {
    expect(htmlSnippet(withRemoved, site)).not.toContain(`name="old"`)
    expect(scriptSnippet(withRemoved)).toBe(`flock.submit("subscribers", { email })
  .then(() => { /* sent */ })
  .catch((error) => { /* error.code and error.field say what to fix */ })`)
  })
})

describe("scriptSnippet", () => {
  it("calls flock.submit with every field and handles the field-naming error", () =>
    expect(scriptSnippet(subscribers)).toBe(`flock.submit("subscribers", { email, reason, rating, agree })
  .then(() => { /* sent */ })
  .catch((error) => { /* error.code and error.field say what to fix */ })`))
})
