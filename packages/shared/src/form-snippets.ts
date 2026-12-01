// Copy-paste snippets for sending a Form's Submissions: a plain HTML <form> (no JavaScript) and
// flock.submit from the browser script. Field names are URL-name safe, so they need no escaping.
import { currentFields, type FieldType, type Form, type FormField, HONEYPOT_FIELD } from "./forms.ts"

type FormShape = Pick<Form, "name" | "fields">

const attributes = (field: FormField) =>
  `${field.required ? " required" : ""}${field.maxLength === null ? "" : ` maxlength="${field.maxLength}"`}`

const INPUT_TYPE: Record<Exclude<FormField["type"], "long_text" | "json" | "checkbox">, string> = {
  text: "text",
  email: "email",
  url: "url",
  number: "number"
}

const control = (field: FormField) => {
  const { name, type } = field
  switch (type) {
    case "checkbox":
      return `<label><input type="checkbox" name="${name}"${attributes(field)}> ${name}</label>`
    case "long_text":
    case "json":
      return `<label>${name} <textarea name="${name}"${attributes(field)}></textarea></label>`
    default:
      return `<label>${name} <input type="${INPUT_TYPE[type]}" name="${name}"${attributes(field)}${type === "number" ? ` step="any"` : ""}></label>`
  }
}

/** A plain HTML `<form>` with the Form's current fields that posts to the Form with an Environment's key, from the Flock server at `origin`. */
export const htmlSnippet = (form: FormShape, { origin, key }: { origin: string; key: string }) =>
  [
    `<form method="post" action="${origin}/api/forms/${key}/${form.name}/submissions">`,
    ...currentFields(form.fields).map((field) => `  ${control(field)}`),
    // The honeypot: hidden from people (and screen readers), so only bots fill it in.
    `  <div hidden aria-hidden="true"><input type="text" name="${HONEYPOT_FIELD}" tabindex="-1" autocomplete="off"></div>`,
    `  <button type="submit">Send</button>`,
    `</form>`
  ].join("\n")

/** A `flock.submit` call with every current field, for a page that already loads the browser script. */
export const scriptSnippet = (form: FormShape) =>
  [
    `flock.submit("${form.name}", { ${currentFields(form.fields).map((f) => f.name).join(", ")} })`,
    `  .then(() => { /* sent */ })`,
    `  .catch((error) => { /* error.code and error.field say what to fix */ })`
  ].join("\n")

const EXAMPLE: Readonly<Record<FieldType, unknown>> = {
  text: "Hello",
  long_text: "Hello",
  email: "ada@example.com",
  url: "https://example.com",
  number: 1,
  checkbox: true,
  json: {}
}

/** A valid value for each of the Form's current fields, as `flock.submit` would send it. */
export const exampleValues = (form: FormShape): Record<string, unknown> =>
  Object.fromEntries(currentFields(form.fields).map((field) => {
    const value = EXAMPLE[field.type]
    return [field.name, typeof value === "string" && field.maxLength !== null ? value.slice(0, field.maxLength) : value]
  }))
