// The guide for coding agents (GLOSSARY.md: Integration guide, Project guide). Its content is
// Markdown in `guide/`, one file per section, with `{{NAME}}` markers for the Instance's base URL
// and the Project's facts. Rendering is pure: content plus a description in, Markdown out.
import { readFileSync } from "node:fs"

/** One Environment of the Project a Project guide is for. */
export interface GuideEnvironment {
  readonly name: string
  readonly key: string
  readonly allowedOrigins: ReadonlyArray<string>
}

/**
 * The Project a Project guide describes. Not rendered yet: the Project guide (This Project section,
 * filled-in keys) and its Forms are later work, and add their fields here.
 */
export interface GuideProject {
  readonly name: string
  readonly trackingMode: "cookieless" | "persistent"
  readonly environments: ReadonlyArray<GuideEnvironment>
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
  readonly finish: string
}

const section = (name: string) => readFileSync(new URL(`./guide/${name}.md`, import.meta.url), "utf8")

/** The guide content kept in the repo, read once when the server starts. */
export const guideContent: GuideContent = { setup: section("setup"), events: section("events"), finish: section("finish") }

const INTRO = `# Adding Flock to a site or app

This guide is for coding agents. It covers setting Flock up on a site or app and sending Events.`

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

/** The guide as Markdown: the Integration guide, or (later) a Project guide when `input.project` is given. */
export const renderGuide = (input: GuideInput, content: GuideContent = guideContent): string => {
  const values = { BASE_URL: input.baseUrl.replace(/\/+$/, ""), ...placeholders }
  return [INTRO, PLACEHOLDER_NOTE, content.setup, content.events, content.finish]
    .map((part) => fill(part.trim(), values))
    .join("\n\n") + "\n"
}
