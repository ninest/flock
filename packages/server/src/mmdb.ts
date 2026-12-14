// IP lookups in a MaxMind-format database (`.mmdb`), shared by GeoIp and NetworkOwners.
import { Effect } from "effect"
import { Reader, type Response } from "mmdb-lib"
import { readFile } from "node:fs/promises"

/** Looks an IP address up, never failing. */
export type IpLookup<A> = (ip: string) => Effect.Effect<A>

/** A lookup that knows no IP: every one gives `unknown`. */
export const unknownLookup = <A>(unknown: A): IpLookup<A> => () => Effect.succeed(unknown)

/**
 * Reads the database at `path` and looks IPs up in it, turning each record into an answer with
 * `answer`; an IP the database doesn't have, or something that isn't an IP address, gives `unknown`.
 * When the file can't be read, `whenMissing` is logged as a warning and every lookup gives `unknown`,
 * so a missing database never stops ingest.
 */
export const loadMmdb = <R extends Response, A>(options: {
  readonly path: string
  /** What the database is, for the log: "GeoIP", "ASN". */
  readonly name: string
  readonly whenMissing: string
  readonly unknown: A
  readonly answer: (record: R) => A
}): Effect.Effect<IpLookup<A>> =>
  Effect.tryPromise(() => readFile(options.path)).pipe(
    Effect.map((buffer): IpLookup<A> => {
      const reader = new Reader<R>(buffer)
      return (ip) =>
        Effect.sync(() => {
          try {
            const record = reader.get(ip)
            return record === null ? options.unknown : options.answer(record)
          } catch {
            return options.unknown // not an IP address
          }
        })
    }),
    Effect.tap(() => Effect.logInfo(`${options.name} database loaded from ${options.path}`)),
    Effect.catch(() =>
      Effect.logWarning(`No ${options.name} database at ${options.path}; ${options.whenMissing}`).pipe(
        Effect.as(unknownLookup(options.unknown))
      )
    )
  )
