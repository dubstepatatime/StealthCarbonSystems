import { and, eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { auditEvents, coinbaseConnections, oauthStates } from '@/lib/db/schema'
import { freshDb, seedUser } from '../db/helpers'

const KEY = 'test-only-token-key-0123456789abcdefghij'
const OTHER_KEY = 'a-different-token-key-0123456789abcdefghij'
vi.stubEnv('COINBASE_CLIENT_ID', 'client_test_only')
vi.stubEnv('COINBASE_CLIENT_SECRET', 'client_secret_test_only')
vi.stubEnv('TOKEN_ENCRYPTION_KEY', KEY)

const h = vi.hoisted(() => ({ db: undefined as unknown, user: null as { id: string } | null }))
vi.mock('@/lib/db/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db/client')>()), getDb: async () => h.db }))
// The callback only needs to know who is signed in; the session itself is Better Auth's business.
vi.mock('@/lib/auth/session', () => ({ currentUser: async () => h.user }))

import { GET } from '@/app/api/coinbase/callback/route'
import { beginLink, disconnect, getAccessToken, getConnectionView, markNeedsReauth, saveConnection } from '@/lib/coinbase/connection'
import { REQUESTED_SCOPES, type TokenSet } from '@/lib/coinbase/oauth'
import { seal, sha256 } from '@/lib/security/crypto'

const TOKEN_URL = 'https://login.coinbase.com/oauth2/token'
const REVOKE_URL = 'https://login.coinbase.com/oauth2/revoke'
const USER_URL = 'https://api.coinbase.com/v2/user'

/** Coinbase, as far as this app talks to it. There is no network here. */
const coinbase = {
  /** What the token endpoint answers next. */
  tokenResponse: {} as Record<string, unknown>,
  /** How the revoke endpoint behaves: an HTTP status, or 'down' for a connection that fails. */
  revoke: 200 as number | 'down',
  accountId: 'cb_account_1',
  tokenCalls: 0,
  revoked: [] as { token: string | null; authorization: string | null; clientId: string | null }[],
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input)
  if (url === TOKEN_URL) {
    coinbase.tokenCalls++
    return json(coinbase.tokenResponse)
  }
  if (url === REVOKE_URL) {
    const body = new URLSearchParams(String(init?.body))
    coinbase.revoked.push({ token: body.get('token'), authorization: new Headers(init?.headers).get('Authorization'), clientId: body.get('client_id') })
    if (coinbase.revoke === 'down') throw new TypeError('fetch failed')
    return new Response(null, { status: coinbase.revoke })
  }
  if (url === USER_URL) return json({ data: { id: coinbase.accountId } })
  throw new Error(`Unexpected request to ${url}`)
}

let db: Db
let seq = 0
beforeAll(async () => {
  db = await freshDb()
  h.db = db
})
beforeEach(() => {
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', KEY)
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
  Object.assign(coinbase, { tokenResponse: {}, revoke: 200, accountId: `cb_account_${++seq}`, tokenCalls: 0, revoked: [] })
})

const HOUR = 3_600_000
const tokenSet = (name: string, expiresInMs: number, scopes: readonly string[] = REQUESTED_SCOPES): TokenSet => ({ accessToken: `access_${name}`, refreshToken: `refresh_${name}`, expiresAt: new Date(Date.now() + expiresInMs), scopes: [...scopes] })
const linkRow = async (userId: string) => (await db.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId)))[0]
const auditRows = (userId: string, action: string) => db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.action, action))).orderBy(auditEvents.id)

/** Come back from Coinbase's consent screen as `userId`, with the token endpoint answering `tokenResponse`. */
async function finishLink(userId: string, tokenResponse: Record<string, unknown>): Promise<string> {
  const state = `state_${++seq}_${'x'.repeat(24)}`
  await db.insert(oauthStates).values({ stateHash: sha256(state), userId, codeVerifierEnc: seal('verifier', `oauth:${userId}`), scopes: REQUESTED_SCOPES.join(' '), expiresAt: new Date(Date.now() + 60_000) })
  h.user = { id: userId }
  coinbase.tokenResponse = tokenResponse
  const res = await GET(new Request(`http://localhost:3000/api/coinbase/callback?state=${state}&code=code_1`))
  return new URL(res.headers.get('Location') ?? '').searchParams.get('msg') ?? ''
}

describe('unlinking (cb-05)', () => {
  it('revokes the refresh token at Coinbase, not the expired access token, and records that Coinbase accepted', async () => {
    const userId = await seedUser(db, 'u_unlink')
    await saveConnection(db, userId, tokenSet('unlink', -HOUR), coinbase.accountId)

    await disconnect(db, userId)

    expect(coinbase.revoked).toEqual([{ token: 'refresh_unlink', authorization: null, clientId: 'client_test_only' }])
    expect(await linkRow(userId)).toBeUndefined()
    const [entry] = await auditRows(userId, 'coinbase.unlinked')
    expect(entry.metadata).toEqual({ revoked: true })
    expect(entry.summary).toMatch(/Coinbase accepted/)
  })

  it('also revokes the access token while it is still live', async () => {
    const userId = await seedUser(db, 'u_unlink_live')
    await saveConnection(db, userId, tokenSet('live', HOUR), coinbase.accountId)

    await disconnect(db, userId)

    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_live', 'access_live'])
  })

  it.each([['an error status', 503 as const], ['no connection', 'down' as const]])('still deletes the local tokens when the revoke meets %s, and the audit entry says it was not confirmed', async (_name, behaviour) => {
    const userId = await seedUser(db, `u_unlink_${behaviour}`)
    await saveConnection(db, userId, tokenSet('fail', -HOUR), coinbase.accountId)
    coinbase.revoke = behaviour

    await disconnect(db, userId)

    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_fail'])
    expect(await linkRow(userId)).toBeUndefined()
    const [entry] = await auditRows(userId, 'coinbase.unlinked')
    expect(entry.metadata).toEqual({ revoked: false })
    expect(entry.summary).toMatch(/did not confirm/)
  })
})

describe('linking (cb-05, cb-06)', () => {
  const granted = (name: string, scope?: string) => ({ access_token: `access_${name}`, refresh_token: `refresh_${name}`, expires_in: 3600, ...(scope === undefined ? {} : { scope }) })

  it.each([['no scope field', undefined], ['an empty scope', ''], ['a blank scope', '  ']])('refuses a token response with %s: revoked, nothing stored', async (_name, scope) => {
    const userId = await seedUser(db, `u_noscope_${seq}`)

    expect(await finishLink(userId, granted('noscope', scope))).toBe('link-refused')

    expect(await linkRow(userId)).toBeUndefined()
    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_noscope', 'access_noscope'])
    expect(await auditRows(userId, 'coinbase.linked')).toHaveLength(0)
    const [entry] = await auditRows(userId, 'coinbase.link.refused')
    expect(entry.metadata).toMatchObject({ reason: 'scopes_not_stated', revoked: true })
  })

  it('still refuses a scope outside the list this app asks for', async () => {
    const userId = await seedUser(db, 'u_overscope')

    expect(await finishLink(userId, granted('over', `${REQUESTED_SCOPES.join(' ')} wallet:withdrawals:create`))).toBe('link-refused')

    expect(await linkRow(userId)).toBeUndefined()
    const [entry] = await auditRows(userId, 'coinbase.link.refused')
    expect(entry.metadata).toMatchObject({ reason: 'unexpected_scopes', extra: ['wallet:withdrawals:create'] })
  })

  it('stores a link granted exactly the requested scopes, and the audit entry lists them', async () => {
    const userId = await seedUser(db, 'u_exact')

    expect(await finishLink(userId, granted('exact', REQUESTED_SCOPES.join(' ')))).toBe('linked')

    expect((await linkRow(userId)).scopes.split(' ')).toEqual([...REQUESTED_SCOPES])
    expect(await getConnectionView(db, userId)).toMatchObject({ linked: true, canTrade: true, needsReauth: false })
    expect(coinbase.revoked).toEqual([])
    const [entry] = await auditRows(userId, 'coinbase.linked')
    for (const scope of REQUESTED_SCOPES) expect(entry.summary).toContain(scope)
    expect(entry.summary).toMatch(/can place buy and sell orders/)
    expect(entry.metadata).toEqual({ scopes: [...REQUESTED_SCOPES], previousRevoked: null })
  })

  it('describes a read-only grant as one that cannot trade', async () => {
    const userId = await seedUser(db, 'u_readonly')
    const scopes = ['wallet:user:read', 'wallet:accounts:read', 'offline_access']

    expect(await finishLink(userId, granted('readonly', scopes.join(' ')))).toBe('linked')

    const [entry] = await auditRows(userId, 'coinbase.linked')
    for (const scope of scopes) expect(entry.summary).toContain(scope)
    expect(entry.summary).not.toContain('wallet:buys:create')
    expect(entry.summary).toMatch(/cannot place orders/)
  })

  it('revokes the refresh token of the link it replaces, and says so', async () => {
    const userId = await seedUser(db, 'u_relink')
    await saveConnection(db, userId, tokenSet('old', -HOUR), coinbase.accountId)

    expect(await finishLink(userId, granted('new', REQUESTED_SCOPES.join(' ')))).toBe('linked')

    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_old'])
    expect(await getAccessToken(db, userId)).toBe('access_new')
    const [entry] = await auditRows(userId, 'coinbase.linked')
    expect(entry.metadata).toMatchObject({ previousRevoked: true })
    expect(entry.summary).toMatch(/previous link was revoked/)
  })
})

describe('starting a link (cb-09)', () => {
  const pendingOf = async (userId: string) => (await db.select().from(oauthStates).where(eq(oauthStates.userId, userId))).map((r) => r.stateHash)
  const stateOf = (url: string) => sha256(new URL(url).searchParams.get('state')!)

  it('leaves one pending authorization per user, the newest, and clears every expired one', async () => {
    const userId = await seedUser(db, 'u_start_twice')
    const otherId = await seedUser(db, 'u_start_other')
    const row = (state: string, expiresAt: Date) => ({ stateHash: sha256(state), userId: otherId, codeVerifierEnc: seal('verifier', `oauth:${otherId}`), scopes: REQUESTED_SCOPES.join(' '), expiresAt })
    // Another user has one authorization still in flight, and one abandoned at Coinbase an hour ago.
    await db.insert(oauthStates).values([row('other_in_flight', new Date(Date.now() + 60_000)), row('other_abandoned', new Date(Date.now() - HOUR))])

    const first = await beginLink(db, userId)
    const second = await beginLink(db, userId)

    expect(stateOf(first)).not.toBe(stateOf(second))
    expect(await pendingOf(userId)).toEqual([stateOf(second)])
    expect(await pendingOf(otherId)).toEqual([sha256('other_in_flight')])
  })
})

describe('a stored token that cannot be decrypted (cb-08)', () => {
  it.each([['the access token is still fresh', HOUR], ['the access token is due for a refresh', -HOUR]])('asks for a new link instead of throwing when %s', async (_name, expiresInMs) => {
    const userId = await seedUser(db, `u_rotated_${expiresInMs > 0 ? 'fresh' : 'stale'}`)
    await saveConnection(db, userId, tokenSet('rotated', expiresInMs), coinbase.accountId)
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', OTHER_KEY)

    expect(await getAccessToken(db, userId)).toBeNull()

    expect(await linkRow(userId)).toMatchObject({ status: 'needs_reauth', lastError: 'undecryptable' })
    expect(await getConnectionView(db, userId)).toMatchObject({ linked: true, canTrade: false, needsReauth: true, renewal: 'undecryptable' })
    // Nothing was sent to Coinbase: there was no readable token to send.
    expect(coinbase.tokenCalls).toBe(0)

    // Unlinking such a row still removes it, and does not claim a revoke that could not happen.
    await disconnect(db, userId)
    expect(await linkRow(userId)).toBeUndefined()
    expect((await auditRows(userId, 'coinbase.unlinked'))[0].metadata).toEqual({ revoked: false })
  })

  it('leaves a readable link alone', async () => {
    const userId = await seedUser(db, 'u_readable')
    await saveConnection(db, userId, tokenSet('readable', HOUR), coinbase.accountId)

    expect(await getAccessToken(db, userId)).toBe('access_readable')
    expect(await linkRow(userId)).toMatchObject({ status: 'active', lastError: null })
    expect(await getConnectionView(db, userId)).toMatchObject({ needsReauth: false, renewal: null })
  })

  it('names why any other link needs renewing with a fixed code, never the stored text', async () => {
    const userId = await seedUser(db, 'u_refused_link')
    await saveConnection(db, userId, tokenSet('refused', HOUR), coinbase.accountId)
    await markNeedsReauth(db, userId, 'Coinbase said: <b>token revoked</b>')

    const view = await getConnectionView(db, userId)
    expect(view).toMatchObject({ linked: true, canTrade: false, needsReauth: true, renewal: 'expired' })
    expect(JSON.stringify(view)).not.toContain('Coinbase said')
  })
})
