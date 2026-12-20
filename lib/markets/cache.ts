/**
 * A small in-process cache with single-flight loading, failure back-off and
 * stale-if-error.
 *
 * Each server instance keeps its own copy. That is deliberate: it needs no
 * shared infrastructure, and the worst case is one upstream call per instance
 * per TTL. A source that is failing is asked again at most once per back-off
 * period, however many requests arrive. A value that could not be refreshed is
 * served stale for a bounded time and reported as stale, never silently.
 */
interface Entry<T> {
  value?: T
  storedAt?: number
  inflight?: Promise<T>
  /** When the most recent load failed. Cleared by the next load that succeeds. */
  failedAt?: number
  error?: unknown
}

const globalStore = globalThis as unknown as { __scCache?: Map<string, Entry<unknown>> }
const store: Map<string, Entry<unknown>> = (globalStore.__scCache ??= new Map())

/** After a failed load the loader is left alone for this long, or for the entry's TTL if that is shorter. */
const MAX_BACKOFF_MS = 30_000
/** How long a caller that could be given an older value waits for a refresh from a source not known to be failing. */
const REFRESH_WAIT_MS = 1_500

export interface Cached<T> {
  value: T
  /** True when an older value was returned because the loader failed or has not answered yet. */
  stale: boolean
  ageMs: number
}

export interface CacheOptions {
  ttlMs: number
  /** Serve an expired value for this long when the loader fails. Default: do not. */
  staleIfErrorMs?: number
  /** Overrides how long to wait for a refresh before falling back to an older value. */
  refreshWaitMs?: number
  now?: () => number
}

/** Resolves with the loaded value, or with null when the load has not settled within `ms`. Rejects if the load does. */
function settledWithin<T>(load: Promise<T>, ms: number): Promise<{ value: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([load.then((value) => ({ value })), waited]).finally(() => clearTimeout(timer))
}

export async function cached<T>(
  key: string,
  load: () => Promise<T>,
  { ttlMs, staleIfErrorMs = 0, refreshWaitMs = REFRESH_WAIT_MS, now = Date.now }: CacheOptions,
): Promise<Cached<T>> {
  const entry = (store.get(key) ?? {}) as Entry<T>
  store.set(key, entry as Entry<unknown>)
  const age = entry.storedAt === undefined ? Number.POSITIVE_INFINITY : now() - entry.storedAt
  if (entry.value !== undefined && age < ttlMs) return { value: entry.value, stale: false, ageMs: age }

  // The only older value a caller may be given. Entries with staleIfErrorMs: 0 never have one.
  const older: Cached<T> | null = entry.value !== undefined && age < ttlMs + staleIfErrorMs ? { value: entry.value, stale: true, ageMs: age } : null
  const failing = entry.failedAt !== undefined

  // Back-off: the last load failed a moment ago, so do not ask the source again yet.
  if (entry.failedAt !== undefined && now() - entry.failedAt < Math.min(ttlMs, MAX_BACKOFF_MS)) {
    if (older) return older
    throw entry.error
  }

  if (!entry.inflight) {
    entry.inflight = load()
      .then(
        (value) => {
          entry.value = value
          entry.storedAt = now()
          entry.failedAt = undefined
          entry.error = undefined
          return value
        },
        (err: unknown) => {
          entry.failedAt = now()
          entry.error = err
          throw err
        },
      )
      .finally(() => {
        entry.inflight = undefined
      })
    // A refresh nobody waits for must not surface as an unhandled rejection.
    entry.inflight.catch(() => {})
  }
  const inflight = entry.inflight

  if (!older) return { value: await inflight, stale: false, ageMs: 0 }
  // The source is known to be failing: hand back the older value now and let the one refresh run in the background.
  if (failing) return older
  // Otherwise prefer a fresh value, but never hold the caller on a slow source.
  try {
    const loaded = await settledWithin(inflight, refreshWaitMs)
    return loaded ? { value: loaded.value, stale: false, ageMs: 0 } : older
  } catch {
    return older
  }
}

/** Tests only. */
export function clearCache(): void {
  store.clear()
}
