// @vitest-environment happy-dom
import { Project, ProjectId, type ProjectRole } from "@flock/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SetupPrompt } from "./setup-prompt.tsx"
import { json, renderRouted, settle, stubApi } from "./test-support.tsx"

const projectId = ProjectId.make("prj_1")
const project = (role: ProjectRole) =>
  new Project({ id: projectId, name: "Bird site", timeZone: "UTC", trackingMode: "cookieless", role, environments: [] })

const URL_ = "https://flock.example.com/docs/abcdefghijklmnopqrstuvwxyz012345"
const NOW = Date.parse("2026-05-01T09:00:00Z")
const hoursFromNow = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString()

const api = stubApi()

/** The requests the component made, as `METHOD /path`. */
let requests: Array<string> = []

/** What the API answers: the link state, and what get-or-create returns. */
const answer = (state: unknown, created?: { url: string; expiresAt: string }) => {
  api.respond = (url, { method }) => {
    requests.push(`${method} ${url.pathname}`)
    if (url.pathname !== `/api/projects/${projectId}/guide-link`) return json(404, {})
    if (method === "POST") {
      state = { live: created }
      return json(200, created)
    }
    if (method === "DELETE") {
      state = { live: null, lastExpiredAt: null, lastRevokedAt: new Date(NOW).toISOString() }
      return new Response(null, { status: 204 })
    }
    return json(200, state)
  }
}

const writeText = vi.fn<(text: string) => Promise<void>>()

beforeEach(() => {
  requests = []
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] })
})
afterEach(() => {
  vi.useRealTimers()
})

const section = (page: HTMLElement) => page.querySelector<HTMLElement>("[data-testid=setup-prompt]")
const button = (page: HTMLElement, text: string) =>
  [...page.querySelectorAll("button")].find((button) => button.textContent === text)
const copyButton = (page: HTMLElement) => button(page, "Copy setup prompt")
const revokeButton = (page: HTMLElement) => button(page, "Revoke")

describe("Setup prompt", () => {
  it("shows when the live Guide link expires, and offers to revoke it", async () => {
    answer({ live: { url: URL_, expiresAt: hoursFromNow(17.5) } })
    const page = await renderRouted(() => <SetupPrompt project={project("owner")} />)
    expect(section(page)?.textContent).toContain("Guide link live, expires in 17h")
    expect(copyButton(page)).toBeDefined()
    expect(revokeButton(page)).toBeDefined()
  })

  it("revoking the live link says it's down, and copying is still offered", async () => {
    answer({ live: { url: URL_, expiresAt: hoursFromNow(17) } })
    const page = await renderRouted(() => <SetupPrompt project={project("owner")} />)
    revokeButton(page)!.click()
    await settle()
    expect(requests).toContain(`DELETE /api/projects/${projectId}/guide-link`)
    expect(section(page)?.textContent).toContain("The guide link was revoked just now. Agents can't read it.")
    expect(section(page)?.textContent).not.toContain("Guide link live")
    expect(revokeButton(page)).toBeUndefined()
    expect(copyButton(page)).toBeDefined()
  })

  it("says when the link expired and that agents can't read it, with no Revoke", async () => {
    answer({ live: null, lastExpiredAt: hoursFromNow(-3.2), lastRevokedAt: null })
    const page = await renderRouted(() => <SetupPrompt project={project("owner")} />)
    expect(section(page)?.textContent).toContain("The guide link expired 3 hours ago. Agents can't read it.")
    expect(revokeButton(page)).toBeUndefined()
    expect(copyButton(page)).toBeDefined()
  })

  it("says when the link was revoked", async () => {
    answer({ live: null, lastExpiredAt: null, lastRevokedAt: hoursFromNow(-0.5) })
    const page = await renderRouted(() => <SetupPrompt project={project("owner")} />)
    expect(section(page)?.textContent).toContain("The guide link was revoked 30 minutes ago. Agents can't read it.")
  })

  it("copies a prompt with the Guide link and its expiry in local time, then shows the link as live", async () => {
    const created = { url: URL_, expiresAt: hoursFromNow(24) }
    answer({ live: null, lastExpiredAt: null, lastRevokedAt: null }, created)
    const page = await renderRouted(() => <SetupPrompt project={project("owner")} />)
    expect(section(page)?.textContent).not.toContain("Guide link live")
    // A Project that never had a link has nothing to say about one being down.
    expect(section(page)?.textContent).not.toContain("Agents can't read it")

    copyButton(page)!.click()
    await settle()
    expect(requests).toContain(`POST /api/projects/${projectId}/guide-link`)
    expect(writeText).toHaveBeenCalledTimes(1)
    const prompt = writeText.mock.calls[0]![0]
    const localExpiry = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
      .format(new Date(created.expiresAt))
    expect(prompt).toContain(URL_)
    expect(prompt).toContain(localExpiry)
    expect(prompt).toMatch(/don't save it in the repo/)
    expect(section(page)?.textContent).toContain("Guide link live, expires in 24h")
    expect(section(page)?.textContent).toContain("Copied")
  })

  it("shows the prompt to copy by hand when the browser won't copy it", async () => {
    writeText.mockRejectedValue(new Error("Not allowed"))
    answer({ live: null, lastExpiredAt: null, lastRevokedAt: null }, { url: URL_, expiresAt: hoursFromNow(24) })
    const page = await renderRouted(() => <SetupPrompt project={project("owner")} />)
    copyButton(page)!.click()
    await settle()
    expect(section(page)?.querySelector("pre")?.textContent).toContain(URL_)
    expect(section(page)?.textContent).not.toContain("Copied")
  })

  it("is hidden from viewers, and asks nothing of the API", async () => {
    answer({ live: { url: URL_, expiresAt: hoursFromNow(17) } })
    const page = await renderRouted(() => <SetupPrompt project={project("viewer")} />)
    expect(section(page)).toBeNull()
    expect(page.textContent).not.toContain(URL_)
    expect(revokeButton(page)).toBeUndefined()
    expect(requests).toEqual([])
  })
})
