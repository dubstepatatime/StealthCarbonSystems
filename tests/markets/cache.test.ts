import { beforeEach, describe, expect, it } from 'vitest'
import { cached, clearCache } from '@/lib/markets/cache'

const SECOND = 1_000

/** A clock the test moves by hand, so nothing here depends on real time passing. */
function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms: number) => void (t += ms) }
}

/** Fails the test quickly if `promise` is still pending after `ms`, where a bug would otherwise hang it. */
async function within<T>(promise: Promise<T>, ms = 500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${ms}ms`)), ms)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

beforeEach(() => clearCache())

describe('cached: failure back-off', () => {
  it('asks a failing source once per back-off period, however often it is called', async () => {
    const time = clock()
    let calls = 0
    const load = async (): Promise<string> => {
      calls += 1
      throw new Error('upstream down')
    }
    const options = { ttlMs: 30 * 60 * SECOND, now: time.now }

    for (let i = 0; i < 5; i += 1) {
      await expect(cached('k', load, options)).rejects.toThrow('upstream down')
      time.advance(SECOND)
    }
    expect(calls).toBe(1)

    time.advance(30 * SECOND)
    await expect(cached('k', load, options)).rejects.toThrow('upstream down')
    expect(calls).toBe(2)
  })

  it('backs off for the TTL when that is shorter than 30 seconds', async () => {
    const time = clock()
    let calls = 0
    const load = async (): Promise<string> => {
      calls += 1
      throw new Error('upstream down')
    }
    const options = { ttlMs: 10 * SECOND, now: time.now }

    await expect(cached('k', load, options)).rejects.toThrow()
    time.advance(9 * SECOND)
    await expect(cached('k', load, options)).rejects.toThrow()
    expect(calls).toBe(1)
    time.advance(2 * SECOND)
    await expect(cached('k', load, options)).rejects.toThrow()
    expect(calls).toBe(2)
  })

  it('never returns an expired value from an entry that forbids stale use, during back-off or after it', async () => {
    const time = clock()
    let calls = 0
    let healthy = true
    const load = async (): Promise<string> => {
      calls += 1
      if (!healthy) throw new Error('upstream down')
      return 'history'
    }
    const options = { ttlMs: 10 * SECOND, staleIfErrorMs: 0, now: time.now }

    expect(await cached('k', load, options)).toMatchObject({ value: 'history', stale: false })
    healthy = false
    time.advance(11 * SECOND)
    await expect(cached('k', load, options)).rejects.toThrow('upstream down')
    time.advance(SECOND)
    await expect(cached('k', load, options)).rejects.toThrow('upstream down')
    expect(calls).toBe(2)
    time.advance(10 * SECOND)
    await expect(cached('k', load, options)).rejects.toThrow('upstream down')
    expect(calls).toBe(3)
  })

  it('goes back to the source as soon as a load succeeds', async () => {
    const time = clock()
    let calls = 0
    let healthy = false
    const load = async (): Promise<string> => {
      calls += 1
      if (!healthy) throw new Error('upstream down')
      return `v${calls}`
    }
    const options = { ttlMs: 10 * SECOND, now: time.now }

    await expect(cached('k', load, options)).rejects.toThrow()
    healthy = true
    time.advance(10 * SECOND)
    expect(await cached('k', load, options)).toEqual({ value: 'v2', stale: false, ageMs: 0 })
    time.advance(10 * SECOND)
    expect(await cached('k', load, options)).toEqual({ value: 'v3', stale: false, ageMs: 0 })
  })
})

describe('cached: serving an older value', () => {
  it('returns the older value at once while a source is failing, with one refresh in flight', async () => {
    const time = clock()
    let calls = 0
    let mode: 'ok' | 'fail' | 'hang' = 'ok'
    const hung = deferred<string>()
    const load = (): Promise<string> => {
      calls += 1
      if (mode === 'fail') return Promise.reject(new Error('upstream down'))
      if (mode === 'hang') return hung.promise
      return Promise.resolve('first')
    }
    // A long refresh wait proves the immediate answers below do not come from that timer.
    const options = { ttlMs: 10 * SECOND, staleIfErrorMs: 120 * SECOND, refreshWaitMs: 60 * SECOND, now: time.now }

    expect(await cached('k', load, options)).toMatchObject({ value: 'first', stale: false })

    mode = 'fail'
    time.advance(11 * SECOND)
    expect(await within(cached('k', load, options))).toEqual({ value: 'first', stale: true, ageMs: 11 * SECOND })
    expect(calls).toBe(2)

    // Inside the back-off: the older value, and the source is left alone.
    time.advance(5 * SECOND)
    expect(await within(cached('k', load, options))).toMatchObject({ value: 'first', stale: true })
    expect(calls).toBe(2)

    // Back-off over and the source now hangs: nobody waits for it, and it is asked once.
    mode = 'hang'
    time.advance(6 * SECOND)
    for (let i = 0; i < 3; i += 1) {
      expect(await within(cached('k', load, options))).toMatchObject({ value: 'first', stale: true })
    }
    expect(calls).toBe(3)

    hung.resolve('second')
    await hung.promise
    await Promise.resolve()
    expect(await cached('k', load, options)).toEqual({ value: 'second', stale: false, ageMs: 0 })
    expect(calls).toBe(3)
  })

  it('does not hold the caller on a slow source that is not yet known to be failing', async () => {
    const time = clock()
    let calls = 0
    const slow = deferred<string>()
    const load = (): Promise<string> => {
      calls += 1
      return calls === 1 ? Promise.resolve('first') : slow.promise
    }
    const options = { ttlMs: 10 * SECOND, staleIfErrorMs: 120 * SECOND, refreshWaitMs: 20, now: time.now }

    await cached('k', load, options)
    time.advance(11 * SECOND)
    expect(await within(cached('k', load, options))).toEqual({ value: 'first', stale: true, ageMs: 11 * SECOND })
    expect(await within(cached('k', load, options))).toMatchObject({ value: 'first', stale: true })
    expect(calls).toBe(2)

    slow.resolve('second')
    await slow.promise
    await Promise.resolve()
    expect(await cached('k', load, options)).toMatchObject({ value: 'second', stale: false })
  })

  it('waits for a prompt source and returns the fresh value, not the older one', async () => {
    const time = clock()
    let calls = 0
    const load = async (): Promise<string> => `v${(calls += 1)}`
    const options = { ttlMs: 10 * SECOND, staleIfErrorMs: 120 * SECOND, now: time.now }

    await cached('k', load, options)
    time.advance(11 * SECOND)
    expect(await cached('k', load, options)).toEqual({ value: 'v2', stale: false, ageMs: 0 })
  })

  it('stops serving the older value once its stale window has passed', async () => {
    const time = clock()
    let healthy = true
    const load = async (): Promise<string> => {
      if (!healthy) throw new Error('upstream down')
      return 'first'
    }
    const options = { ttlMs: 10 * SECOND, staleIfErrorMs: 20 * SECOND, now: time.now }

    await cached('k', load, options)
    healthy = false
    time.advance(25 * SECOND)
    expect(await cached('k', load, options)).toMatchObject({ value: 'first', stale: true })
    time.advance(6 * SECOND)
    await expect(cached('k', load, options)).rejects.toThrow('upstream down')
  })
})
