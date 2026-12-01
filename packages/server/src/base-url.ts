// The Instance's base URL, for URLs Flock hands out (the guide's script, ingest and API URLs).
import { Option } from "effect"
import type { HttpServerRequest } from "effect/http"
import { type TrustedProxies, trustsPeer } from "./client-ip.ts"

/** `url` without trailing slashes. */
export const trimSlash = (url: string) => url.replace(/\/+$/, "")

/**
 * FLOCK_PUBLIC_URL when set; otherwise the origin the request was sent to: its Host header and
 * scheme. `X-Forwarded-Proto` sets the scheme only when the request came from a proxy
 * FLOCK_TRUSTED_PROXIES trusts, by the same rules as the client IP.
 * Never ends with a slash.
 */
export const baseUrl = (
  request: HttpServerRequest.HttpServerRequest,
  publicUrl: Option.Option<string>,
  trusted: TrustedProxies
): string => {
  if (Option.isSome(publicUrl)) return trimSlash(publicUrl.value)
  // Behind a Node server the URL is a path; a Web handler gets the absolute URL.
  const absolute = URL.canParse(request.originalUrl) ? new URL(request.originalUrl) : undefined
  const host = request.headers.host ?? absolute?.host ?? "localhost"
  const forwarded = !trustsPeer(trusted, Option.getOrNull(request.remoteAddress)) ? undefined : request.headers["x-forwarded-proto"]?.split(",")[0]?.trim().toLowerCase()
  const scheme = forwarded === "https" || forwarded === "http" ? forwarded : absolute?.protocol.replace(":", "") ?? "http"
  return `${scheme}://${host}`
}
