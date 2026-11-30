import { describe, expect, it } from "vitest"
import { barWidth, formatClock, formatDuration, formatFrom, formatPercent, formatShare, formatTimeAgo, formatTimeLeft } from "./format.ts"

describe("formatDuration", () => {
  it("shows seconds under a minute", () => expect(formatDuration(42.4)).toBe("42s"))
  it("shows minutes and seconds under an hour", () => expect(formatDuration(185)).toBe("3m 5s"))
  it("shows hours and minutes from an hour", () => expect(formatDuration(3720)).toBe("1h 2m"))
  it("never goes below zero", () => expect(formatDuration(-3)).toBe("0s"))
})

describe("formatClock", () => {
  it("reads minutes and seconds", () => expect(formatClock(242)).toBe("4:02"))
  it("adds hours when there are any", () => expect(formatClock(3909)).toBe("1:05:09"))
})

describe("formatPercent", () => {
  it("rounds a share to a whole percent", () => expect(formatPercent(0.436)).toBe("44%"))
})

describe("formatShare", () => {
  it("shows a share as a whole percent", () => expect(formatShare(2 / 3)).toBe("67%"))
  it("shows a dash when nothing counts", () => {
    expect(formatShare(null)).toBe("–")
    expect(formatShare(undefined)).toBe("–")
  })
})

describe("barWidth", () => {
  it("sizes a row against the largest", () => expect(barWidth(25, 100)).toBe("25%"))
  it("keeps a sliver for tiny rows", () => expect(barWidth(1, 10_000)).toBe("1%"))
  it("copes with an empty report", () => expect(barWidth(0, 0)).toBe("1%"))
})

describe("formatFrom", () => {
  it("is the Source alone without UTM tags", () => {
    expect(formatFrom("news.ycombinator.com", [null])).toBe("news.ycombinator.com")
    expect(formatFrom(null, [null, null, null])).toBe("Direct")
    expect(formatFrom(null, [""])).toBe("Direct")
  })

  it("puts UTM tags in brackets after the Source, never instead of it", () => {
    expect(formatFrom(null, ["fnf"])).toBe("Direct (fnf)")
    expect(formatFrom("mail.google.com", ["newsletter", "email", "launch"])).toBe("mail.google.com (newsletter, email, launch)")
    expect(formatFrom(null, [null, null, "launch"])).toBe("Direct (launch)")
  })
})

describe("formatTimeLeft", () => {
  it("rounds down to whole hours, then minutes, never below a minute", () => {
    expect(formatTimeLeft(17.9 * 3_600_000)).toBe("17h")
    expect(formatTimeLeft(60 * 60_000)).toBe("1h")
    expect(formatTimeLeft(59.5 * 60_000)).toBe("59m")
    expect(formatTimeLeft(10_000)).toBe("1m")
  })
})

describe("formatTimeAgo", () => {
  it("rounds down to whole days, hours or minutes, and says just now under a minute", () => {
    expect(formatTimeAgo(3.9 * 3_600_000)).toBe("3 hours ago")
    expect(formatTimeAgo(60 * 60_000)).toBe("1 hour ago")
    expect(formatTimeAgo(59.5 * 60_000)).toBe("59 minutes ago")
    expect(formatTimeAgo(60_000)).toBe("1 minute ago")
    expect(formatTimeAgo(30_000)).toBe("just now")
    expect(formatTimeAgo(-5_000)).toBe("just now")
    expect(formatTimeAgo(24 * 3_600_000)).toBe("1 day ago")
    expect(formatTimeAgo(50 * 3_600_000)).toBe("2 days ago")
  })
})
