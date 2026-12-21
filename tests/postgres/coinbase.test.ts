import { eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAccessToken, saveConnection } from '@/lib/coinbase/connection'
import { REQUESTED_SCOPES } from '@/lib/coinbase/oauth'
import type { Db } from '@/lib/db/client'
import { coinbaseConnections } from '@/lib/db/schema'
import { open } from '@/lib/security/crypto'
import { seedUser } from '../db/helpers'
import { serverInstance } from './instances'

vi.stubEnv('COINBASE_CLIENT_ID', 'client_test_only')
vi.stubEnv('COINBASE_CLIENT_SECRET', 'client_secret_test_only')
vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'test-only-token-key-0123456789abcdefghij')

const TOKEN_URL = 'https://login.coinbase.com/oauth2/token'

/**
 * Coinbase's token endpoint, as far as a refresh needs it. There is no network here. Each refresh gets
 * its own new tokens, as Coinbase rotates the refresh token on every refresh. A request waits until a
 * second one arrives (or half a second passes), so two refreshes that are not kept apart always overlap.
 */
const coinbase = { refreshes: [] as (string | null)[] }
let arrived: (() => void) | null = null
async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input)
  if (url !== TOKEN_URL) throw new Error(`Unexpected request to ${url}`)
  const n = coinbase.refreshes.push(new URLSearchParams(String(init?.body)).get('refresh_token'))
  if (arrived) arrived()
  else await new Promise<void>((resolve) => {
    arrived = resolve
    setTimeout(resolve, 500)
  })
  return new Response(JSON.stringify({ access_token: `access_new_${n}`, refresh_token: `refresh_new_${n}`, expires_in: 3600, scope: REQUESTED_SCOPES.join(' ') }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

let a: Db
let b: Db
beforeAll(() => {
  a = serverInstance()
  b = serverInstance()
})
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
  coinbase.refreshes = []
  arrived = null
})

describe('Coinbase access tokens on Postgres, across server instances', () => {
  it('refreshes an expired access token once when two instances ask for it at the same time, and both get the new token', async () => {
    const userId = await seedUser(a, 'u_pg_refresh_race')
    await saveConnection(a, userId, { accessToken: 'access_old', refreshToken: 'refresh_old', expiresAt: new Date(Date.now() - 60_000), scopes: [...REQUESTED_SCOPES] }, 'cb_pg_refresh_race')

    const tokens = await Promise.all([getAccessToken(a, userId), getAccessToken(b, userId)])

    // A second refresh would spend the refresh token the first one had just rotated, and could break the link.
    expect(coinbase.refreshes).toEqual(['refresh_old'])
    expect(tokens).toEqual(['access_new_1', 'access_new_1'])
    const [row] = await a.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
    expect(row).toMatchObject({ status: 'active', lastError: null })
    expect(open(row!.refreshTokenEnc!, `coinbase:refresh:${userId}`)).toBe('refresh_new_1')
  })
})
