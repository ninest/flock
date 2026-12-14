import { Context, Effect, Layer } from "effect"
import { type AsnResponse, Reader } from "mmdb-lib"
import { readFile } from "node:fs/promises"

/**
 * IP address -> the network owner's ASN (autonomous system number), or null when unknown.
 * Ingest uses it to find web pages sent from hosting providers' networks (ADR 0009). Its own
 * service, like GeoIp, so tests can swap in a fixed table.
 */
export class NetworkOwners extends Context.Service<NetworkOwners, {
  readonly lookup: (ip: string) => Effect.Effect<number | null>
}>()("flock/NetworkOwners") {
  /** Every IP has an unknown owner, so no request is judged by its network. */
  static readonly layerUnknown = Layer.succeed(NetworkOwners, NetworkOwners.of({ lookup: () => Effect.succeed(null) }))

  /**
   * Reads a MaxMind-format ASN database (`.mmdb`), such as the bundled DB-IP IP to ASN Lite.
   * When the file can't be read, every owner is unknown and a warning is logged, so a missing
   * database turns the datacenter rule off and never stops ingest.
   */
  static readonly layerMmdb = (path: string) =>
    Layer.effect(
      NetworkOwners,
      Effect.tryPromise(() => readFile(path)).pipe(
        Effect.map((buffer) => {
          const reader = new Reader<AsnResponse>(buffer)
          return NetworkOwners.of({
            lookup: (ip) =>
              Effect.sync(() => {
                try {
                  return reader.get(ip)?.autonomous_system_number ?? null
                } catch {
                  return null // not an IP address
                }
              })
          })
        }),
        Effect.tap(() => Effect.logInfo(`ASN database loaded from ${path}`)),
        Effect.catch(() =>
          Effect.logWarning(`No ASN database at ${path}; web pages from datacenter networks won't be dropped as Bots`).pipe(
            Effect.as(NetworkOwners.of({ lookup: () => Effect.succeed(null) }))
          )
        )
      )
    )

  /** Test layer: looks IPs up in a fixed table of ASNs; any other IP is unknown. */
  static readonly layerFixed = (table: Record<string, number>) =>
    Layer.succeed(NetworkOwners, NetworkOwners.of({ lookup: (ip) => Effect.sync(() => table[ip] ?? null) }))
}
