// The Ingest pipeline's rules, as pure steps (see ingest.ts for the order):
// origin check, Bot rules, per-Event validation and limits, and the Event time.
import { type BotReason, IngestEvent, IngestLimits } from "@flock/shared"
import { DateTime, Duration, Option, Result, Schema } from "effect"
import { AUDIENCE_PROPERTIES } from "./enrichment.ts"

// --- Origins -----------------------------------------------------------------

const isPrivateIpv4 = (host: string) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) // 100.64/10: carrier-grade NAT, Tailscale
}

/** The eight 16-bit groups of an IPv6 address as URL hostnames serialize it (compressed, hex only). */
const ipv6Groups = (ip: string): ReadonlyArray<number> | undefined => {
  const [head, tail, ...rest] = ip.split("::")
  if (rest.length > 0) return undefined
  const parse = (part: string | undefined) => (part ? part.split(":") : [])
  const left = parse(head)
  const right = parse(tail)
  const zeros = 8 - left.length - right.length
  // Without "::" all eight groups are written out; with it, it stands for at least one.
  if (tail === undefined ? zeros !== 0 : zeros < 1) return undefined
  const groups = [...left, ...Array<string>(zeros).fill("0"), ...right]
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map((g) => parseInt(g, 16)) : undefined
}

type Ipv6Groups = readonly [number, number, number, number, number, number, number, number]

/** The IPv4 address written into two neighbouring groups, in dotted form. */
const dotted = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")

/** The IPv4 address an IPv6 address stands for, when it is one of the forms that carry one. */
const embeddedIpv4 = ([a, b, c, d, e, f, g, h]: Ipv6Groups): string | undefined => {
  if (a === 0x2002) return dotted(b, c) // 2002::/16, 6to4
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return dotted(g, h) // 64:ff9b::/96, NAT64
  if (a !== 0 || b !== 0 || c !== 0 || d !== 0) return undefined
  // ::/96 (IPv4-compatible; also :: and ::1), ::ffff:0:0/96 (IPv4-mapped), ::ffff:0:0:0/96 (IPv4-translated)
  return (e === 0 && (f === 0 || f === 0xffff)) || (e === 0xffff && f === 0) ? dotted(g, h) : undefined
}

/**
 * A bracketed host that isn't a publicly routable IPv6 address, which includes one that isn't
 * an IPv6 address at all. An address that carries an IPv4 address is judged as that address.
 */
const isNotPublicIpv6 = (host: string) => {
  const groups = ipv6Groups(host.slice(1, -1)) as Ipv6Groups | undefined
  if (groups === undefined) return true
  const ipv4 = embeddedIpv4(groups)
  if (ipv4 !== undefined) return isPrivateIpv4(ipv4)
  const [first, second, third] = groups
  return (first & 0xfe00) === 0xfc00 || // fc00::/7, unique local
    (first & 0xff80) === 0xfe80 || // fe80::/10, link-local, and fec0::/10, site-local
    (first & 0xff00) === 0xff00 || // ff00::/8, multicast
    (first === 0x64 && second === 0xff9b && third === 1) // 64:ff9b:1::/48, local-use NAT64
}

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".ts.net"]

/** localhost, private-network addresses (IPv4 and IPv6) and names, and single-label intranet names such as `hel`. */
export const isPrivateHost = (host: string) =>
  host.startsWith("[")
    ? isNotPublicIpv6(host)
    : host === "localhost" || !host.includes(".") || isPrivateIpv4(host) ||
      PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))

const matches = (host: string, pattern: string) => {
  const p = pattern.toLowerCase()
  if (p === "*") return true
  if (p.startsWith("*.")) return host.endsWith(p.slice(1))
  return host === p
}

/**
 * Whether a browser request from `origin` may send Events to an Environment with these
 * allowed origins (see AllowedOrigins). Requests without an Origin aren't browser requests.
 */
export const originAllowed = (origin: string | undefined, allowedOrigins: ReadonlyArray<string>): boolean => {
  if (origin === undefined) return true
  if (allowedOrigins.includes("*")) return true
  let host: string
  try {
    host = new URL(origin).hostname.toLowerCase()
  } catch {
    return false // "null" (sandboxed pages, file://) and garbage
  }
  if (host === "") return false
  if (allowedOrigins.length === 0) return !isPrivateHost(host)
  return allowedOrigins.some((pattern) => matches(host, pattern))
}

// --- Bots --------------------------------------------------------------------

// Crawlers, link previewers, monitors and headless or automated browsers. Generic HTTP
// libraries (curl, python-requests…) are allowed: servers send Events through them too.
const BOT =
  /(?<!cu)bot\b|bot\/|crawl|spider|slurp|headless|phantomjs|puppeteer|playwright|selenium|webdriver|lighthouse|pagespeed|gtmetrix|pingdom|uptime|externalhit|embedly|preview|archiver|scraper/i

/** No user agent at all, or only whitespace. */
const isMissing = (userAgent: string | undefined) => userAgent === undefined || userAgent.trim() === ""

/**
 * Known bots and headless browsers, by user agent. A missing or empty user agent isn't one here:
 * servers and native apps often send none. Only a web page with none is a Bot (see `botReason`).
 */
export const isBot = (userAgent: string | undefined) => !isMissing(userAgent) && BOT.test(userAgent ?? "")

/**
 * Whether a request comes from a web page: it has an `Origin` header, as every browser adds to a
 * web page's cross-origin request. An empty Origin counts too: browsers never send one, so it is
 * forged, and `originAllowed` judges it as a web page's (refused unless any origin is allowed).
 * Servers and native apps send none.
 */
export const isFromWebPage = (origin: string | null | undefined) => origin !== undefined && origin !== null

/** What Ingest knows about a request when it judges whether it is a Bot. */
export interface BotSignals {
  readonly userAgent: string | undefined
  /** Whether the request comes from a web page (`isFromWebPage`), such as the browser script's. */
  readonly fromWebPage: boolean
  /** Whether the client IP belongs to a datacenter network (datacenter-networks.ts). */
  readonly datacenter: boolean
}

/**
 * Why a request is a Bot (ADR 0009), judged by how it arrives and never by what it does, or
 * undefined when it isn't one. Each rule is a line here, returning its reason.
 */
export const botReason = (request: BotSignals): BotReason | undefined => {
  if (isBot(request.userAgent)) return "known_bot"
  // Every browser sends a user agent; servers needn't.
  if (request.fromWebPage && isMissing(request.userAgent)) return "no_user_agent"
  if (request.fromWebPage && request.datacenter) return "datacenter"
  return undefined
}

// --- Events ------------------------------------------------------------------

/** Built-in events a client may send. Every other name starting with `$` is reserved. */
export const BUILT_IN_EVENTS: ReadonlySet<string> = new Set(["$pageview", "$identify", "$engagement"])

/** The Pageview: the browser script sends it the first time a page is visible. */
export const PAGEVIEW = "$pageview"

/**
 * Engaged time (ADR 0008): the browser script sends this Built-in event when a page is hidden or
 * left, and before an SPA route's next Pageview.
 */
export const ENGAGEMENT = "$engagement"
/** On a `$engagement`: the UUID of the Pageview it measures. */
export const PAGEVIEW_ID = "$pageview_id"
/** On a `$engagement`: the whole milliseconds its Pageview was visible since the last `$engagement` for it. */
export const ENGAGED_MS = "$engaged_ms"

/** One `$engagement` carries at most a day of Engaged time. */
export const MAX_ENGAGED_MS = 24 * 60 * 60 * 1000

const isUuid = Schema.is(IngestEvent.fields.uuid)

/**
 * Identify (persistent Tracking mode): the browser script's `identify(id, { name })` sends this
 * Built-in event with `distinct_id` set to `id`, `$anon_distinct_id` set to the device's own
 * Visitor ID and, when given, `$name` set to the Display name.
 */
export const IDENTIFY = "$identify"
export const ANON_DISTINCT_ID = "$anon_distinct_id"
export const DISPLAY_NAME = "$name"

/** Display names are cut to this many characters. */
export const MAX_DISPLAY_NAME_LENGTH = 200

/**
 * The Display name an Identify carries: `$name` trimmed and cut to `MAX_DISPLAY_NAME_LENGTH`. Undefined when it
 * is missing, blank or not text, which counts as no name sent and never refuses the Identify.
 */
export const displayNameOf = (event: IngestEvent): string | undefined => {
  const name = event.properties?.[DISPLAY_NAME]
  if (typeof name !== "string") return undefined
  const trimmed = name.trim()
  return trimmed === "" ? undefined : trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH)
}

/**
 * Flock-defined Event properties a client may send on any Event: the URLs the browser
 * script adds, and the audience properties (which Enrichment replaces anyway). Every
 * other property name starting with `$` is reserved.
 */
export const CLIENT_FLOCK_PROPERTIES: ReadonlySet<string> = new Set(["$url", "$referrer", ...AUDIENCE_PROPERTIES])

const decodeEvent = Schema.decodeUnknownResult(IngestEvent)

const describeShapeError = (raw: unknown) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "An Event must be a JSON object"
  const e = raw as Record<string, unknown>
  if (typeof e.uuid !== "string" || !isUuid(e.uuid)) return "`uuid` must be a UUID"
  if (typeof e.name !== "string") return "`name` must be a string"
  if ("timestamp" in e && e.timestamp !== undefined && typeof e.timestamp !== "string") return "`timestamp` must be an ISO 8601 string"
  if ("distinct_id" in e && e.distinct_id !== undefined && typeof e.distinct_id !== "string") return "`distinct_id` must be a string"
  return "`properties` must be a JSON object"
}

/** A raw Event checked against the Ingest contract: the Event, or why it was rejected. */
export const validateEvent = (raw: unknown): Result.Result<IngestEvent, string> => {
  const decoded = decodeEvent(raw)
  if (Result.isFailure(decoded)) return Result.fail(describeShapeError(raw))
  const event = decoded.success
  const { maxEventBytes, maxNameLength, maxProperties } = IngestLimits
  const properties = Object.keys(event.properties ?? {})

  if (event.name === "") return Result.fail("`name` must not be empty")
  if (event.name.length > maxNameLength) return Result.fail(`Event names are limited to ${maxNameLength} characters`)
  if (event.name.startsWith("$") && !BUILT_IN_EVENTS.has(event.name)) {
    return Result.fail("Event names starting with $ are reserved for Built-in events")
  }
  if (properties.length > maxProperties) return Result.fail(`Events are limited to ${maxProperties} Event properties`)
  if (properties.some((name) => name.length > maxNameLength)) {
    return Result.fail(`Event property names are limited to ${maxNameLength} characters`)
  }
  if (event.name === IDENTIFY && (event.distinct_id === undefined || typeof event.properties?.[ANON_DISTINCT_ID] !== "string")) {
    return Result.fail(`${IDENTIFY} needs \`distinct_id\` and a string \`${ANON_DISTINCT_ID}\` property`)
  }
  if (event.name === ENGAGEMENT) {
    const pageviewId = event.properties?.[PAGEVIEW_ID]
    const engagedMs = event.properties?.[ENGAGED_MS]
    if (typeof pageviewId !== "string" || !isUuid(pageviewId)) return Result.fail(`${ENGAGEMENT} needs a \`${PAGEVIEW_ID}\` property: its Pageview's UUID`)
    if (typeof engagedMs !== "number" || !Number.isInteger(engagedMs) || engagedMs < 0 || engagedMs > MAX_ENGAGED_MS) {
      return Result.fail(`${ENGAGEMENT} needs an \`${ENGAGED_MS}\` property: whole milliseconds from 0 to ${MAX_ENGAGED_MS}`)
    }
  }
  const isClientProperty = (name: string) =>
    CLIENT_FLOCK_PROPERTIES.has(name) ||
    (event.name === IDENTIFY && (name === ANON_DISTINCT_ID || name === DISPLAY_NAME)) ||
    (event.name === ENGAGEMENT && (name === PAGEVIEW_ID || name === ENGAGED_MS))
  if (properties.some((name) => name.startsWith("$") && !isClientProperty(name))) {
    return Result.fail("Event property names starting with $ are reserved for Flock")
  }
  if (Buffer.byteLength(JSON.stringify(raw)) > maxEventBytes) {
    return Result.fail(`Events are limited to ${maxEventBytes / 1024} KB of JSON`)
  }
  return Result.succeed(event)
}

/** The `uuid` of a raw Event as sent, for rejection reports. */
export const rawUuid = (raw: unknown) =>
  typeof raw === "object" && raw !== null && typeof (raw as { uuid?: unknown }).uuid === "string"
    ? (raw as { uuid: string }).uuid
    : ""

// --- Time ----------------------------------------------------------------------

const MAX_CLIENT_AGE = Duration.hours(24)

/** The client timestamp when it is at most 24 hours old (and not in the future), else the receive time. */
export const eventTime = (timestamp: string | undefined, receivedAt: DateTime.Utc): DateTime.Utc => {
  if (timestamp === undefined) return receivedAt
  return Option.match(DateTime.make(timestamp), {
    onNone: () => receivedAt,
    onSome: (client) => {
      const utc = DateTime.toUtc(client)
      const oldest = DateTime.subtractDuration(receivedAt, MAX_CLIENT_AGE)
      return DateTime.isLessThan(utc, oldest) || DateTime.isGreaterThan(utc, receivedAt) ? receivedAt : utc
    }
  })
}
