import { and, eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, auditEvents, coinbaseConnections, ledgers, oauthStates, positions } from '@/lib/db/schema'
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
import { acquireLease, ensureAgent, releaseLease } from '@/lib/trading/engine'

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
/** Coinbase answers a revoke request the same whether or not it worked, so every summary about one ends with this advice. */
const CHECK_COINBASE = /check this app's access in your Coinbase settings/
/** Wording that would claim a revoke worked, which no answer from Coinbase can show. */
const CLAIMS_REVOKED = /was revoked|revoked at Coinbase|access (was )?removed/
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
  it('asks Coinbase to revoke the refresh token, not the expired access token, and records that Coinbase accepted the request', async () => {
    const userId = await seedUser(db, 'u_unlink')
    await saveConnection(db, userId, tokenSet('unlink', -HOUR), coinbase.accountId)

    await disconnect(db, userId)

    expect(coinbase.revoked).toEqual([{ token: 'refresh_unlink', authorization: null, clientId: 'client_test_only' }])
    expect(await linkRow(userId)).toBeUndefined()
    const [entry] = await auditRows(userId, 'coinbase.unlinked')
    expect(entry.metadata).toEqual({ revokeRequestAccepted: true })
    expect(entry.summary).toMatch(/Coinbase accepted the request to revoke this app's access/)
  })

  it('still tells the owner to check Coinbase when Coinbase accepted the request, and never says access was removed', async () => {
    const userId = await seedUser(db, 'u_unlink_check')
    await saveConnection(db, userId, tokenSet('check', -HOUR), coinbase.accountId)

    await disconnect(db, userId)

    const [entry] = await auditRows(userId, 'coinbase.unlinked')
    expect(entry.metadata).toEqual({ revokeRequestAccepted: true })
    expect(entry.summary).toMatch(CHECK_COINBASE)
    expect(entry.summary).not.toMatch(CLAIMS_REVOKED)
  })

  it('also revokes the access token while it is still live', async () => {
    const userId = await seedUser(db, 'u_unlink_live')
    await saveConnection(db, userId, tokenSet('live', HOUR), coinbase.accountId)

    await disconnect(db, userId)

    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_live', 'access_live'])
  })

  it.each([['an error status', 503 as const], ['no connection', 'down' as const]])('still deletes the local tokens when the revoke request meets %s, and the audit entry says the request did not go through', async (_name, behaviour) => {
    const userId = await seedUser(db, `u_unlink_${behaviour}`)
    await saveConnection(db, userId, tokenSet('fail', -HOUR), coinbase.accountId)
    coinbase.revoke = behaviour

    await disconnect(db, userId)

    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_fail'])
    expect(await linkRow(userId)).toBeUndefined()
    const [entry] = await auditRows(userId, 'coinbase.unlinked')
    expect(entry.metadata).toEqual({ revokeRequestAccepted: false })
    expect(entry.summary).toMatch(/request to revoke this app's access could not be sent or was refused/)
    expect(entry.summary).toMatch(CHECK_COINBASE)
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
    expect(entry.metadata).toMatchObject({ reason: 'scopes_not_stated', revokeRequestAccepted: true })
  })

  it('says in the refusal that Coinbase was asked to revoke what it just granted, and never that it was revoked', async () => {
    const userId = await seedUser(db, 'u_refused_revoke_ok')

    expect(await finishLink(userId, granted('refused_ok'))).toBe('link-refused')

    const [entry] = await auditRows(userId, 'coinbase.link.refused')
    expect(entry.metadata).toMatchObject({ reason: 'scopes_not_stated', revokeRequestAccepted: true })
    expect(entry.summary).toBe(
      "Coinbase link refused: Coinbase did not state which permissions it granted. Coinbase accepted the request to revoke the permissions it just granted, but its answer does not show whether that worked: check this app's access in your Coinbase settings.",
    )
    expect(entry.summary).not.toMatch(CLAIMS_REVOKED)
  })

  it.each([['an error status', 503 as const], ['no connection', 'down' as const]])('says so in the refusal, with the same advice, when the request to revoke what Coinbase just granted meets %s', async (_name, behaviour) => {
    const userId = await seedUser(db, `u_refused_revoke_fail_${seq}`)
    coinbase.revoke = behaviour

    expect(await finishLink(userId, granted('refused_fail'))).toBe('link-refused')

    expect(coinbase.revoked.length).toBeGreaterThan(0)
    const [entry] = await auditRows(userId, 'coinbase.link.refused')
    expect(entry.metadata).toMatchObject({ reason: 'scopes_not_stated', revokeRequestAccepted: false })
    expect(entry.summary).toBe(
      "Coinbase link refused: Coinbase did not state which permissions it granted. The request to revoke the permissions Coinbase just granted could not be sent or was refused: check this app's access in your Coinbase settings.",
    )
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
    expect(entry.metadata).toEqual({ scopes: [...REQUESTED_SCOPES], previousRevokeRequestAccepted: null })
    expect(entry.summary).not.toMatch(/revoke/i)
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

  it('asks Coinbase to revoke the refresh token of the link it replaces, says it asked, and still tells the owner to check Coinbase', async () => {
    const userId = await seedUser(db, 'u_relink')
    await saveConnection(db, userId, tokenSet('old', -HOUR), coinbase.accountId)

    expect(await finishLink(userId, granted('new', REQUESTED_SCOPES.join(' ')))).toBe('linked')

    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_old'])
    expect(await getAccessToken(db, userId)).toBe('access_new')
    const [entry] = await auditRows(userId, 'coinbase.linked')
    expect(entry.metadata).toMatchObject({ previousRevokeRequestAccepted: true })
    expect(entry.summary).toMatch(/Coinbase accepted the request to revoke the previous link/)
    expect(entry.summary).toMatch(CHECK_COINBASE)
    expect(entry.summary).not.toMatch(CLAIMS_REVOKED)
  })

  it('says so, with the same advice, when the request to revoke the link it replaces was refused', async () => {
    const userId = await seedUser(db, 'u_relink_refused')
    await saveConnection(db, userId, tokenSet('old_refused', -HOUR), coinbase.accountId)
    coinbase.revoke = 503

    expect(await finishLink(userId, granted('new_refused', REQUESTED_SCOPES.join(' ')))).toBe('linked')

    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_old_refused'])
    const [entry] = await auditRows(userId, 'coinbase.linked')
    expect(entry.metadata).toMatchObject({ previousRevokeRequestAccepted: false })
    expect(entry.summary).toMatch(/request to revoke the previous link could not be sent or was refused/)
    expect(entry.summary).toMatch(CHECK_COINBASE)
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

describe('unlinking or relinking while a run holds the agent (lease-01)', () => {
  const granted = (name: string) => ({ access_token: `access_${name}`, refresh_token: `refresh_${name}`, expires_in: 3600, scope: REQUESTED_SCOPES.join(' ') })

  /** A user whose agent trades live through a link to Coinbase account `account`, with a live book holding BTC. */
  async function tradingLive(id: string, account: string) {
    const userId = await seedUser(db, id)
    await saveConnection(db, userId, tokenSet(id, HOUR), account)
    const agent = await ensureAgent(db, userId)
    await db.update(agents).set({ mode: 'auto' }).where(eq(agents.id, agent.id))
    await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: '940', capitalUsd: '1000', peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: '2026-12-21' })
    await db.insert(positions).values({ agentId: agent.id, ledger: 'live', productId: 'BTC-USD', qty: '0.001', costUsd: '60' })
    return { userId, agentId: agent.id }
  }
  /** The live book, and the agent row with its mode and lease. */
  const liveState = async (agentId: string) => ({
    book: await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live'))),
    positions: await db.select().from(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live'))),
    agent: (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!,
  })
  /** Settle `pending` with fake timers, firing each pause it takes as soon as it takes it. */
  async function fastForward<T>(pending: Promise<T>): Promise<T> {
    let settled = false
    const result = pending.finally(() => (settled = true))
    while (!settled) await vi.advanceTimersToNextTimerAsync()
    return result
  }

  it('unlinking answers busy and changes nothing: no revoke, and the link, the live book and the mode stay', async () => {
    const { userId, agentId } = await tradingLive('u_unlink_busy', 'cb_unlink_busy')
    expect(await acquireLease(db, agentId)).toBe(true) // a run holds the agent
    const link = await linkRow(userId)
    const before = await liveState(agentId)

    expect(await disconnect(db, userId)).toBe('busy')

    expect(coinbase.revoked).toEqual([])
    expect(await linkRow(userId)).toEqual(link)
    // The run's lease included: it is still the run's.
    expect(await liveState(agentId)).toEqual(before)
    expect(await auditRows(userId, 'coinbase.unlinked')).toHaveLength(0)
  })

  it('the callback waits about ten seconds, then stores nothing and revokes the grant it was just given', async () => {
    const { userId, agentId } = await tradingLive('u_relink_busy', 'cb_relink_busy_old')
    expect(await acquireLease(db, agentId)).toBe(true)
    const link = await linkRow(userId)
    const before = await liveState(agentId)

    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      const started = Date.now()
      expect(await fastForward(finishLink(userId, granted('busy')))).toBe('busy')
      expect(Date.now() - started).toBeGreaterThanOrEqual(9_000)
      expect(Date.now() - started).toBeLessThanOrEqual(11_000)
    } finally {
      vi.useRealTimers()
    }

    // Only the grant just made was revoked; the earlier link, and the live book it trades, are untouched.
    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_busy', 'access_busy'])
    expect(await linkRow(userId)).toEqual(link)
    expect(await liveState(agentId)).toEqual(before)
    expect(await auditRows(userId, 'coinbase.linked')).toHaveLength(0)
    const [entry] = await auditRows(userId, 'coinbase.link.refused')
    expect(entry.metadata).toEqual({ reason: 'agent_busy', revokeRequestAccepted: true })
    expect(entry.summary).toBe(
      "Coinbase link not saved: the agent was busy with a run. Link again in a moment. Coinbase accepted the request to revoke the permissions it just granted, but its answer does not show whether that worked: check this app's access in your Coinbase settings.",
    )
    expect(entry.summary).not.toMatch(CLAIMS_REVOKED)
  })

  it.each([['an error status', 503 as const], ['no connection', 'down' as const]])('when the agent is busy and the request to revoke the grant just made meets %s, the audit entry says so, with the same advice', async (_name, behaviour) => {
    const { userId, agentId } = await tradingLive(`u_relink_busy_fail_${seq}`, `cb_relink_busy_fail_${seq}`)
    expect(await acquireLease(db, agentId)).toBe(true)
    coinbase.revoke = behaviour

    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      expect(await fastForward(finishLink(userId, granted('busy_fail')))).toBe('busy')
    } finally {
      vi.useRealTimers()
    }

    expect(coinbase.revoked.length).toBeGreaterThan(0)
    const [entry] = await auditRows(userId, 'coinbase.link.refused')
    expect(entry.metadata).toEqual({ reason: 'agent_busy', revokeRequestAccepted: false })
    expect(entry.summary).toBe(
      "Coinbase link not saved: the agent was busy with a run. Link again in a moment. The request to revoke the permissions Coinbase just granted could not be sent or was refused: check this app's access in your Coinbase settings.",
    )
  })

  it('the callback saves the link once the run lets go of the agent, and only then resets the live book for the new account', async () => {
    const { userId, agentId } = await tradingLive('u_relink_wait', 'cb_relink_wait_old')
    expect(await acquireLease(db, agentId)).toBe(true)

    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      let settled = false
      const pending = finishLink(userId, granted('wait')).finally(() => (settled = true))
      // The callback found the agent busy and is pausing before it tries again.
      while (!settled && vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      expect(await linkRow(userId)).toMatchObject({ coinbaseUserId: 'cb_relink_wait_old' })
      expect((await liveState(agentId)).book).toHaveLength(1)
      await releaseLease(db, agentId) // the run finishes
      expect(await fastForward(pending)).toBe('linked')
    } finally {
      vi.useRealTimers()
    }

    expect(await linkRow(userId)).toMatchObject({ coinbaseUserId: coinbase.accountId })
    expect(await getAccessToken(db, userId)).toBe('access_wait')
    expect(coinbase.revoked.map((r) => r.token)).toEqual(['refresh_u_relink_wait', 'access_u_relink_wait'])
    const after = await liveState(agentId)
    expect(after.book).toEqual([])
    expect(after.positions).toEqual([])
    expect(after.agent).toMatchObject({ mode: 'paper', leaseUntil: null })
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

    // Unlinking such a row still removes it, and does not claim a revoke request that could not be sent.
    await disconnect(db, userId)
    expect(await linkRow(userId)).toBeUndefined()
    const [entry] = await auditRows(userId, 'coinbase.unlinked')
    expect(entry.metadata).toEqual({ revokeRequestAccepted: false })
    expect(entry.summary).toMatch(CHECK_COINBASE)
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
