import { Context, Effect, Layer } from "effect"
import type { AsnResponse } from "mmdb-lib"
import { loadMmdb, unknownLookup } from "./mmdb.ts"

/**
 * IP address -> the network owner's ASN (autonomous system number), or null when unknown.
 * Ingest uses it to find web pages sent from datacenter networks (ADR 0009). Its own service,
 * like GeoIp, so tests can swap in a fixed table.
 */
export class NetworkOwners extends Context.Service<NetworkOwners, {
  readonly lookup: (ip: string) => Effect.Effect<number | null>
}>()("flock/NetworkOwners") {
  /** Every IP has an unknown owner, so no request is judged by its network. */
  static readonly layerUnknown = Layer.succeed(NetworkOwners, NetworkOwners.of({ lookup: unknownLookup(null) }))

  /**
   * Reads a MaxMind-format ASN database (`.mmdb`), such as the bundled DB-IP IP to ASN Lite.
   * When the file can't be read, every owner is unknown and a warning is logged, so a missing
   * database turns the datacenter rule off and never stops ingest.
   */
  static readonly layerMmdb = (path: string) =>
    Layer.effect(
      NetworkOwners,
      loadMmdb<AsnResponse, number | null>({
        path,
        name: "ASN",
        whenMissing: "web pages from datacenter networks won't be dropped as Bots",
        unknown: null,
        answer: (record) => record.autonomous_system_number ?? null
      }).pipe(Effect.map((lookup) => NetworkOwners.of({ lookup })))
    )

  /** Test layer: looks IPs up in a fixed table of ASNs; any other IP is unknown. */
  static readonly layerFixed = (table: Record<string, number>) =>
    Layer.succeed(NetworkOwners, NetworkOwners.of({ lookup: (ip) => Effect.sync(() => table[ip] ?? null) }))
}
