import { describe, expect, it, vi } from 'vitest'

const getMarketSnapshot = vi.hoisted(() => vi.fn())
vi.mock('@/lib/markets/service', () => ({ getMarketSnapshot }))

import { GET } from '@/app/api/markets/route'

describe('GET /api/markets', () => {
  it('lets a shared cache absorb a burst: a few seconds fresh, then stale-while-revalidate', async () => {
    getMarketSnapshot.mockResolvedValueOnce({ generatedAt: '2026-01-01T00:00:00.000Z', sources: [] })
    const res = await GET()

    expect(res.status).toBe(200)
    for (const name of ['Cache-Control', 'CDN-Cache-Control']) {
      const value = res.headers.get(name) ?? ''
      expect(value).toMatch(/\bpublic\b/)
      const sMaxAge = Number(/\bs-maxage=(\d+)/.exec(value)?.[1])
      expect(sMaxAge).toBeGreaterThanOrEqual(1)
      expect(sMaxAge).toBeLessThanOrEqual(10)
      expect(value).toMatch(/\bstale-while-revalidate=\d+/)
      expect(value).not.toMatch(/no-store|private/)
    }
    // Nothing that would make the response differ per caller.
    expect(res.headers.get('Set-Cookie')).toBeNull()
    expect(res.headers.get('Vary')).toBeNull()
  })

  it('does not let a failure be cached', async () => {
    getMarketSnapshot.mockRejectedValueOnce(new Error('boom'))
    const res = await GET()

    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.headers.get('CDN-Cache-Control')).toBe('no-store')
  })
})
