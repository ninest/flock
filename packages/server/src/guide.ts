// The guide for coding agents (GLOSSARY.md: Integration guide, Project guide). Its content is
// Markdown in `guide/`, one file per section, with `{{NAME}}` markers for the Instance's base URL
// and the Project's facts. Rendering is pure: content plus a description in, Markdown out.
import { currentFields, exampleValues, type Form, type FormField, htmlSnippet } from "@flock/shared"
import { readFileSync } from "node:fs"

/** One Environment of the Project a Project guide is for. */
export interface GuideEnvironment {
  readonly name: string
  readonly key: string
  readonly allowedOrigins: ReadonlyArray<string>
}

/** One Form of the Project a Project guide is for, private ones included. */
export type GuideForm = Pick<Form, "name" | "label" | "visibility" | "moderation" | "fields" | "redirectUrl">

/**
 * The Project a Project guide describes: its facts fill the This Project section and the snippets.
 * Environments come production first; Forms by URL name.
 */
export interface GuideProject {
  readonly name: string
  readonly trackingMode: "cookieless" | "persistent"
  readonly environments: ReadonlyArray<GuideEnvironment>
  readonly forms: ReadonlyArray<GuideForm>
}

export interface GuideInput {
  /** The Instance's base URL, e.g. `https://flock.example.com` (no trailing slash). Every URL is built from it. */
  readonly baseUrl: string
  /** The Project to fill in. Without it, the guide is the Integration guide, with placeholders. */
  readonly project?: GuideProject
}

/** The guide's sections, in order, as Markdown with `{{NAME}}` markers. */
export interface GuideContent {
  readonly setup: string
  readonly events: string
  readonly forms: string
  readonly finish: string
}

const section = (name: string) => readFileSync(new URL(`./guide/${name}.md`, import.meta.url), "utf8")

/** The guide content kept in the repo, read once when the server starts. */
export const guideContent: GuideContent = { setup: section("setup"), events: section("events"), forms: section("forms"), finish: section("finish") }

const INTRO = `# Adding Flock to a site or app

This guide is for coding agents. It covers setting Flock up on a site or app, sending Events, and sending Submissions to Forms.`

const PLACEHOLDER_NOTE = `This is the Integration guide, which is the same for every Project. Values in angle brackets, such as \`<PRODUCTION_KEY>\`, \`<DEV_KEY>\` and \`<TRACKING_MODE>\`, stand for one Project's details. A Project guide fills them in: ask a Project owner for a setup prompt, which they copy from the Flock Project's Settings.`

/** Placeholders the Integration guide shows where a Project's facts would go. */
const placeholders = {
  PRODUCTION_KEY: "<PRODUCTION_KEY>",
  DEV_KEY: "<DEV_KEY>",
  TRACKING_MODE: "<TRACKING_MODE>"
}

const fill = (markdown: string, values: Record<string, string>) =>
  markdown.replace(/\{\{([A-Z_]+)\}\}/g, (marker, name: string) => {
    const value = values[name]
    if (value === undefined) throw new Error(`Guide content uses an unknown marker ${marker}`)
    return value
  })

const PRODUCTION = "production"

/**
 * The key a Project guide gives for local development: the `dev` Environment's, else the first
 * other non-production one by name. A Project with none keeps the placeholder, and This Project
 * says to ask for one. Every Environment's key is listed in This Project either way.
 */
const devEnvironment = (project: GuideProject) => {
  const others = project.environments.filter((environment) => environment.name !== PRODUCTION)
  return others.find((environment) => environment.name === "dev") ?? others[0]
}

const allowedOrigins = (environment: GuideEnvironment) =>
  environment.allowedOrigins.length === 0
    ? "none listed, so any public host is accepted, and localhost and private addresses are refused"
    : environment.allowedOrigins.map((origin) => `\`${origin}\``).join(", ")

/** One line, so a Project's name can't add Markdown structure to the guide. */
const inline = (text: string) => text.replace(/\s+/g, " ").trim()

const thisProject = (project: GuideProject, baseUrl: string) => {
  const environments = project.environments.map((environment) =>
    `#### ${inline(environment.name)}${environment.name === PRODUCTION ? " (for production builds)" : ""}

- Key: \`${environment.key}\`
- Allowed origins: ${allowedOrigins(environment)}${
      environment.allowedOrigins.length === 0
        ? "\n- Forms accept no Submissions with this key until an allowed origin is listed (see Forms)"
        : ""
    }`
  )
  const noDev = devEnvironment(project) === undefined
    ? "\n\nThis Project has no non-production Environment yet, so there's no key for local development. Ask a Project owner to add one (for example `dev`) in the Flock Project's Settings, then to copy a new setup prompt."
    : ""
  return `## This Project

This is the Project guide for **${inline(project.name)}**: the Integration guide below with this Project's details filled in. It's built fresh on every fetch. Don't save this guide or its link in the repo: the link expires, and a Project owner can copy a new setup prompt from the Flock Project's Settings.

- Tracking mode: \`${project.trackingMode}\`

### Environments

Each Environment has its own key and allowed origins.

${environments.join("\n\n")}${noDev}

### Forms

${thisProjectForms(project, baseUrl)}`
}

const fieldType = (field: FormField) =>
  `\`${field.type}\`${field.maxLength === null ? "" : `, at most ${field.maxLength} characters`}`

const yesNo = (value: boolean, strong = false) => value ? (strong ? "**yes**" : "yes") : "no"

const formSection = (form: GuideForm, productionKey: string, baseUrl: string) => {
  const fields = currentFields(form.fields).map((field) =>
    `| \`${field.name}\` | ${fieldType(field)} | ${yesNo(field.required)} | ${yesNo(field.private, true)} |`
  )
  const visibility = form.visibility === "public"
    ? "`public`: anyone can read its visible Submissions, without Private fields, through the read API"
    : "`private`: only the Project's Members see its Submissions"
  const moderation = form.visibility === "private"
    ? `\`${form.moderation}\` (only matters once the Form is public)`
    : form.moderation === "hold"
    ? "`hold`: new Submissions are held until an owner approves them, so they don't show on the site straight away"
    : "`show`: new Submissions are visible straight away"
  const redirect = form.redirectUrl === null
    ? "none: plain HTML posts go back to the page they came from"
    : `\`${form.redirectUrl}\``
  const submit = [
    `window.flock?.submit("${form.name}", ${JSON.stringify(exampleValues(form))})`,
    `  .then(({ id }) => { /* show a thank-you message */ })`,
    `  .catch((error) => { /* error.code, error.field and error.message say what went wrong */ })`
  ].join("\n")
  return `#### ${form.name} (${inline(form.label)})

- Visibility: ${visibility}
- Moderation: ${moderation}
- Redirect URL: ${redirect}

| Field | Type | Required | Private |
| --- | --- | --- | --- |
${fields.length === 0 ? "| (none) | | | |" : fields.join("\n")}

With the browser script (example values: send the visitor's input instead):

\`\`\`js
${submit}
\`\`\`

As a plain HTML form:

\`\`\`html
${htmlSnippet(form, { origin: baseUrl, key: productionKey })}
\`\`\``
}

const thisProjectForms = (project: GuideProject, baseUrl: string) => {
  if (project.forms.length === 0) {
    return "This Project has no Forms yet. A Project owner creates them in the Flock Project's Forms tab, then copies a new setup prompt."
  }
  const productionKey = projectValues(project).PRODUCTION_KEY
  return `Every Form of this Project, with its fields, settings and ready-made snippets. The snippets use the production key: pick the key per build environment, as in Setup. Forms below explains sending, errors and Moderation.

${project.forms.map((form) => formSection(form, productionKey, baseUrl)).join("\n\n")}`
}

const projectValues = (project: GuideProject) => ({
  PRODUCTION_KEY: project.environments.find((environment) => environment.name === PRODUCTION)?.key ?? placeholders.PRODUCTION_KEY,
  DEV_KEY: devEnvironment(project)?.key ?? placeholders.DEV_KEY,
  TRACKING_MODE: project.trackingMode
})

const trimSlash = (url: string) => url.replace(/\/+$/, "")

/** The guide as Markdown: a Project guide when `input.project` is given, otherwise the Integration guide. */
export const renderGuide = (input: GuideInput, content: GuideContent = guideContent): string => {
  const baseUrl = trimSlash(input.baseUrl)
  const values = { BASE_URL: baseUrl, ...(input.project ? projectValues(input.project) : placeholders) }
  // The preface is built from the Project's own text (names, labels), so it isn't searched for markers.
  const preface = input.project ? thisProject(input.project, baseUrl) : PLACEHOLDER_NOTE
  return [INTRO, preface, ...[content.setup, content.events, content.forms, content.finish].map((part) => fill(part.trim(), values))]
    .map((part) => part.trim())
    .join("\n\n") + "\n"
}

/**
 * What an unknown, expired or revoked Guide link gets. It's the same for all three and never names
 * a Project, so guessing links teaches nobody anything.
 */
export const renderGuideLinkGone = (input: { readonly baseUrl: string }): string =>
  `# This guide link has expired

Guide links expire a day after they're made. Ask a Project owner for a new setup prompt: they copy it from the Flock Project's Settings.

How Flock works in general, the same for every Project, is in the Integration guide at ${trimSlash(input.baseUrl)}/docs.
`
