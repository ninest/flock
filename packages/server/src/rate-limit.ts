// A fixed-window rate limit kept in memory: at most `limit` hits per key in each window of
// `windowMs`. Flock runs as one process, so memory is enough; a restart forgets the counts.

export interface RateLimit {
  /** Counts a hit for `key` at `now` (ms); false when the key is already over the limit for this window. */
  readonly take: (key: string, now: number) => boolean
}

export const makeRateLimit = (options: { readonly limit: number; readonly windowMs: number }): RateLimit => {
  const windows = new Map<string, { start: number; count: number }>()
  let lastSweep = 0
  return {
    take: (key, now) => {
      // Forget finished windows now and then, so idle keys don't pile up.
      if (now - lastSweep >= options.windowMs) {
        for (const [k, w] of windows) if (now - w.start >= options.windowMs) windows.delete(k)
        lastSweep = now
      }
      const window = windows.get(key)
      if (window === undefined || now - window.start >= options.windowMs) {
        windows.set(key, { start: now, count: 1 })
        return true
      }
      window.count++
      return window.count <= options.limit
    }
  }
}
