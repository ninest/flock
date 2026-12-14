// Bots: the Bot tally, a daily count of the Events Ingest dropped as Bots (ADR 0009), per
// Environment, UTC day and reason. Only the count is kept: Bot Events are never stored. Which
// requests are Bots is decided by `botReason` in ingest-rules.ts.
import { PgClient } from "@effect/sql-pg"
import { BOT_REASONS, BOT_TALLY_DAYS, type BotCounts, BotReason, type BotTally, type EnvironmentId } from "@flock/shared"
import { Context, DateTime, Effect, Layer, Schema } from "effect"

/** Events dropped now as Bots, for one reason, from one Environment. */
export interface DroppedBots {
  readonly environmentId: EnvironmentId
  readonly reason: BotReason
  readonly events: number
}

const isBotReason = Schema.is(BotReason)

const noBots = (): Record<BotReason, number> =>
  Object.fromEntries(BOT_REASONS.map((reason) => [reason, 0])) as Record<BotReason, number>

/** `YYYY-MM-DD` of a UTC day. */
const utcDate = (at: DateTime.Utc) => DateTime.formatIsoDateUtc(at)

export class Bots extends Context.Service<Bots, {
  /** Adds `events` dropped now, for this reason, to the Environment's tally for today (UTC). */
  readonly tallyDropped: (input: DroppedBots) => Effect.Effect<void>
  /** The Environment's tally over the last `BOT_TALLY_DAYS` UTC days. No access check: callers make it. */
  readonly tally: (environmentId: EnvironmentId) => Effect.Effect<BotTally>
}>()("flock/Bots") {
  static readonly layer = Layer.effect(
    Bots,
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient

      const tallyDropped = Effect.fn("Bots.tallyDropped")(function*(input: DroppedBots) {
        if (input.events <= 0) return
        const day = utcDate(yield* DateTime.now)
        yield* sql`
          INSERT INTO bot_tally (environment_id, day, reason, events)
          VALUES (${input.environmentId}, ${day}, ${input.reason}, ${input.events})
          ON CONFLICT (environment_id, day, reason) DO UPDATE SET events = bot_tally.events + EXCLUDED.events`
      }, Effect.orDie)

      const tally = Effect.fn("Bots.tally")(function*(environmentId: EnvironmentId) {
        const today = yield* DateTime.now
        const dates = Array.from({ length: BOT_TALLY_DAYS }, (_, i) =>
          utcDate(DateTime.subtract(today, { days: BOT_TALLY_DAYS - 1 - i })))
        const rows = yield* sql<{ day: string; reason: string; events: number }>`
          SELECT to_char(day, 'YYYY-MM-DD') AS day, reason, events FROM bot_tally
          WHERE environment_id = ${environmentId} AND day >= ${dates[0]!}::date AND day <= ${dates.at(-1)!}::date`
        const byDate = new Map(dates.map((date) => [date, noBots()]))
        const totals = noBots()
        for (const { day, events, reason } of rows) {
          // A reason this release doesn't know (written by a newer one) is left out.
          if (!isBotReason(reason)) continue
          byDate.get(day)![reason] += events
          totals[reason] += events
        }
        return {
          days: dates.map((date) => ({ date, reasons: byDate.get(date)! as BotCounts })),
          totals: totals as BotCounts
        }
      }, Effect.orDie)

      return Bots.of({ tallyDropped, tally })
    })
  )
}
