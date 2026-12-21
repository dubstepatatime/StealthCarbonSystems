/**
 * auth-web-01: the client address that keys the sign-in rate limit and marks the audit trail comes only from a
 * header the hosting edge sets. On Vercel that is x-vercel-forwarded-for, which the edge overwrites; anywhere
 * else a client can send any forwarding header, so none is trusted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freshDb } from '../db/helpers'

const h = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('@/lib/db/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db/client')>()), getDb: async () => h.db }))

import { getAuth } from '@/lib/auth/server'
import { clientIp } from '@/lib/security/request'

/** The auth instance is built once per process, and reads the platform as it is built. Each test builds its own. */
const cached = globalThis as unknown as { __scAuth?: unknown }

beforeEach(async () => {
  h.db = await freshDb()
  cached.__scAuth = undefined
})
afterEach(() => {
  vi.unstubAllEnvs()
  cached.__scAuth = undefined
})

/** One sign-in with a wrong password, posted as the sign-in form posts it, carrying the given forwarding headers. */
async function signIn(forwarded: Record<string, string>): Promise<number> {
  const auth = await getAuth()
  const res = await auth.handler(
    new Request('http://localhost:3000/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', ...forwarded },
      body: JSON.stringify({ email: 'nobody@example.test', password: 'not-the-password-0' }),
    }),
  )
  return res.status
}

describe('the sign-in rate limit (auth-web-01)', () => {
  it('on Vercel, counts attempts by the address the edge sets, whatever X-Forwarded-For each one carries', async () => {
    // Rate limiting is on in every environment (lib/auth/server.ts sets `enabled: true`): five sign-ins a minute per address.
    vi.stubEnv('VERCEL', '1')
    const statuses: number[] = []
    for (let i = 1; i <= 6; i++) statuses.push(await signIn({ 'x-vercel-forwarded-for': '203.0.113.7', 'x-forwarded-for': `198.51.100.${i}` }))
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])

    // Another visitor, as the edge reports them, has an allowance of their own.
    expect(await signIn({ 'x-vercel-forwarded-for': '203.0.113.99', 'x-forwarded-for': '198.51.100.7' })).toBe(401)
  })

  it('anywhere else, trusts no forwarding header: a new address in any of them gets no new allowance', async () => {
    vi.stubEnv('VERCEL', undefined)
    const statuses: number[] = []
    for (let i = 1; i <= 6; i++) statuses.push(await signIn({ 'x-forwarded-for': `198.51.100.${i}`, 'x-vercel-forwarded-for': `203.0.113.${i}`, 'x-real-ip': `192.0.2.${i}` }))
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  })
})

describe('the address on the audit trail (auth-web-01)', () => {
  const headers = () => new Headers({ 'x-vercel-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.8', 'x-forwarded-for': '198.51.100.1' })

  it('ignores every forwarding header off Vercel, where a client can set them', () => {
    vi.stubEnv('VERCEL', undefined)
    expect(clientIp(headers())).toBe('unknown')
  })

  it('uses x-vercel-forwarded-for on Vercel, then x-real-ip', () => {
    vi.stubEnv('VERCEL', '1')
    expect(clientIp(headers())).toBe('203.0.113.7')
    expect(clientIp(new Headers({ 'x-real-ip': '203.0.113.8', 'x-forwarded-for': '198.51.100.1' }))).toBe('203.0.113.8')
  })
})
