import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { fetchJson, UpstreamError } from '@/lib/markets/http'

const URL_OK = 'https://api.coinbase.com/api/v3/brokerage/market/products'
const CAP = 3 * 1024 * 1024
const CHUNK = 256 * 1024

const fetchReturning = (body: BodyInit, headers: Record<string, string> = {}) => (async () => new Response(body, { status: 200, headers })) as unknown as typeof fetch

describe('fetchJson: response-size cap', () => {
  it('rejects a body with no declared length as soon as it passes the cap, without reading the rest', async () => {
    let sent = 0
    let cancelled = false
    // Would go on for ever. The safety limit only bounds memory when the cap is not enforced
    // during the read: past it the stream stalls open, which is what a hung upstream looks like.
    const SAFETY_CHUNKS = 64
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= SAFETY_CHUNKS) return new Promise<void>(() => {})
        sent += 1
        controller.enqueue(new Uint8Array(CHUNK).fill(0x20))
      },
      cancel() {
        cancelled = true
      },
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      fetchJson(URL_OK, { schema: z.unknown(), fetchImpl: fetchReturning(endless) }).then(
        () => 'resolved' as const,
        (err: unknown) => err,
      ),
      new Promise<'hung'>((resolve) => {
        timer = setTimeout(() => resolve('hung'), 2_000)
      }),
    ])
    clearTimeout(timer)

    expect(outcome).toBeInstanceOf(UpstreamError)
    expect((outcome as UpstreamError).message).toBe('api.coinbase.com response too large')
    expect(cancelled).toBe(true)
    // 13 chunks pass the cap; allow the one the stream queues ahead of the reader.
    expect(sent * CHUNK).toBeLessThan(CAP + 3 * CHUNK)
  })

  it('counts bytes, not characters', async () => {
    // Three bytes each in UTF-8, one UTF-16 code unit each: under the cap in characters, over it in bytes.
    const body = JSON.stringify('\u20ac'.repeat(CAP / 2))
    expect(body.length).toBeLessThan(CAP)
    await expect(fetchJson(URL_OK, { schema: z.unknown(), fetchImpl: fetchReturning(body) })).rejects.toThrow('response too large')
  })

  it('still reads and validates a body under the cap, including characters split across chunks', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ name: 'Gold \u20ac 10', price: 1 }))
    const split = new ReadableStream<Uint8Array>({
      start(controller) {
        // One byte at a time, so every multi-byte character straddles a chunk boundary.
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    const schema = z.object({ name: z.string(), price: z.number() })
    expect(await fetchJson(URL_OK, { schema, fetchImpl: fetchReturning(split) })).toEqual({ name: 'Gold \u20ac 10', price: 1 })
  })

  it('reports a body that is not JSON, and an empty one, as an upstream error', async () => {
    await expect(fetchJson(URL_OK, { schema: z.unknown(), fetchImpl: fetchReturning('<html>') })).rejects.toThrow('did not return JSON')
    const empty = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch
    await expect(fetchJson(URL_OK, { schema: z.unknown(), fetchImpl: empty })).rejects.toThrow('did not return JSON')
  })
})
