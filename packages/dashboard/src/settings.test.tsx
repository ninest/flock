// @vitest-environment happy-dom
import { type BotTally, EnvironmentId } from "@flock/shared"
import { beforeEach, describe, expect, it } from "vitest"
import { BotsFiltered } from "./settings.tsx"
import { json, renderRouted, stubApi } from "./test-support.tsx"

const environmentId = EnvironmentId.make("env_dev")

const api = stubApi()

/** The paths the component requested. */
let requests: Array<string> = []

/** Thirty UTC days ending 2026-03-11, with Events dropped on the days given. */
const tally = (dropped: Record<string, Partial<BotTally["totals"]>> = {}): BotTally => {
  const days = Array.from({ length: 30 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 2, 11 - 29 + i)).toISOString().slice(0, 10)
    return { date, reasons: { known_bot: 0, no_user_agent: 0, datacenter: 0, ...dropped[date] } }
  })
  const totals = { known_bot: 0, no_user_agent: 0, datacenter: 0 }
  for (const { reasons } of days) {
    for (const reason of Object.keys(totals) as Array<keyof typeof totals>) totals[reason] += reasons[reason]
  }
  return { days, totals }
}

const answer = (body: BotTally) => {
  api.respond = (url) => {
    requests.push(url.pathname)
    return url.pathname === `/api/environments/${environmentId}/bots` ? json(200, body) : json(404, {})
  }
}

beforeEach(() => {
  requests = []
})

const section = (page: HTMLElement) => page.querySelector<HTMLElement>("[data-testid=bots-filtered]")!

describe("Project settings: Bots filtered", () => {
  it("shows the Environment's total over the last 30 days, split by reason, and a per-day view", async () => {
    answer(tally({ "2026-03-01": { known_bot: 1200 }, "2026-03-10": { known_bot: 30, no_user_agent: 4 } }))
    const page = await renderRouted(() => <BotsFiltered environmentId={environmentId} environmentName="dev" />)

    expect(requests).toContain(`/api/environments/${environmentId}/bots`)
    const text = section(page).textContent
    expect(text).toContain("Bots filtered in the last 30 days")
    expect(text).toContain("1,234 Events dropped from dev")
    const reasons = [...section(page).querySelectorAll("[data-testid=bot-reason]")].map((row) => row.textContent)
    expect(reasons).toEqual(["Known bots1,230", "No user agent4", "Datacenter network0"])
    const perDay = section(page).querySelector("[role=img]")!.getAttribute("aria-label")!
    expect(perDay).toBe(`Bot Events dropped per day: ${[...Array(19).fill(0), 1200, ...Array(8).fill(0), 34, 0].join(", ")}`)
  })

  it("says so when nothing was filtered, without a per-day view", async () => {
    answer(tally())
    const page = await renderRouted(() => <BotsFiltered environmentId={environmentId} environmentName="dev" />)

    expect(section(page).textContent).toContain("No Bots were filtered from dev in the last 30 days.")
    expect(section(page).querySelector("[role=img]")).toBeNull()
    expect(section(page).querySelector("[data-testid=bot-reason]")).toBeNull()
  })
})
