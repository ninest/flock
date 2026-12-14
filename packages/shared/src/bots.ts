// The Bot tally: how many Events Ingest dropped as Bots (ADR 0009), per Environment, UTC day and
// reason. Bot Events themselves are never stored; this count is all that is kept of them.
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { EnvironmentId, EnvironmentNotFound } from "./domain.ts"
import { MemberAuth } from "./members.ts"

/** Every reason a request is a Bot, in the order the dashboard lists them. */
export const BOT_REASONS = [
  /** Its user agent matches a known bot or automated browser. */
  "known_bot",
  /** A web page (it has an Origin header) with no user agent. */
  "no_user_agent",
  /** A web page whose IP belongs to a datacenter network. */
  "datacenter"
] as const

/** The Bot tally covers this many UTC days, today included. */
export const BOT_TALLY_DAYS = 30

/** Why a request was dropped as a Bot. */
export const BotReason = Schema.Literals(BOT_REASONS)
export type BotReason = typeof BotReason.Type

/** A number of dropped Events for every Bot reason. */
export const BotCounts = Schema.Record(BotReason, Schema.Number)
export type BotCounts = typeof BotCounts.Type

/** How many Events were dropped as Bots on one UTC day, by reason. */
export const BotDay = Schema.Struct({ date: Schema.String, reasons: BotCounts })
export type BotDay = typeof BotDay.Type

/** The last `BOT_TALLY_DAYS` UTC days of an Environment's Bot tally. */
export const BotTally = Schema.Struct({
  /** Every one of the `BOT_TALLY_DAYS` UTC days, oldest first, ending today; days with nothing dropped count zero. */
  days: Schema.Array(BotDay),
  /** The Events dropped over those days, by reason. */
  totals: BotCounts
})
export type BotTally = typeof BotTally.Type

/** Bots filtered from an Environment. Project owners and viewers can read it. */
export class BotsGroup extends HttpApiGroup.make("bots")
  .add(
    HttpApiEndpoint.get("tally", "/:environmentId/bots", {
      params: { environmentId: EnvironmentId },
      success: BotTally,
      error: EnvironmentNotFound
    })
  )
  .middleware(MemberAuth)
  .prefix("/api/environments")
  .annotateMerge(OpenApi.annotations({ title: "Bots" })) {}
