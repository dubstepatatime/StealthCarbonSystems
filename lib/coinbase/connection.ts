/**
 * The stored Coinbase link: tokens sealed at rest, refreshed one at a time.
 *
 * Coinbase refresh tokens are single use, and replaying an old one ends the
 * link. So a refresh happens inside a transaction that holds a row lock, and
 * the new tokens are saved before anyone uses them.
 */
import 'server-only'
import { and, eq, lt, or, sql } from 'drizzle-orm'
import type { Db, DbOrTx } from '@/lib/db/client'
import { agents, coinbaseConnections, ledgers, oauthStates, orders, positions } from '@/lib/db/schema'
import { open, seal, sha256 } from '@/lib/security/crypto'
import { audit } from '@/lib/security/audit'
import { acquireLease, releaseLease } from '@/lib/trading/lease'
import { canTrade, OAuthError, refreshTokens, REQUESTED_SCOPES, revokeGrant, startAuthorization, type TokenSet } from './oauth'

const aad = (userId: string, kind: 'access' | 'refresh') => `coinbase:${kind}:${userId}`

/** A stored token in the clear, or null when it cannot be decrypted (the key changed, or the row was tampered with). */
function unseal(sealed: string, userId: string, kind: 'access' | 'refresh'): string | null {
  try {
    return open(sealed, aad(userId, kind))
  } catch {
    return null
  }
}

type StoredTokens = Pick<typeof coinbaseConnections.$inferSelect, 'accessTokenEnc' | 'refreshTokenEnc' | 'accessExpiresAt'>

/**
 * Ask Coinbase to revoke a stored link. The refresh token is what matters: the
 * stored access token has usually expired, and is only sent while it is still
 * live. True when Coinbase accepted the request, which is not proof the grant
 * ended (Coinbase answers 200 whether or not a revoke worked). False when the
 * refresh token could not be read or the request could not be sent or was
 * refused; the caller removes the local tokens either way.
 */
async function revokeStored(userId: string, row: StoredTokens): Promise<boolean> {
  const refreshToken = row.refreshTokenEnc ? unseal(row.refreshTokenEnc, userId, 'refresh') : null
  const accessToken = row.accessExpiresAt.getTime() > Date.now() ? unseal(row.accessTokenEnc, userId, 'access') : null
  if (row.refreshTokenEnc && !refreshToken) {
    // The long-lived credential is unreadable, so the grant cannot be ended from here.
    if (accessToken) await revokeGrant({ accessToken, refreshToken: null })
    return false
  }
  return revokeGrant({ accessToken, refreshToken })
}

/**
 * Why a link needs renewing, as a fixed code: 'undecryptable' when the stored token can no longer be read
 * (the encryption key changed), 'expired' when Coinbase stopped accepting it. Never the stored error text.
 */
export type LinkRenewal = 'undecryptable' | 'expired'

export interface ConnectionView {
  linked: boolean
  canTrade: boolean
  needsReauth: boolean
  /** Why the link needs renewing; null while it does not. */
  renewal: LinkRenewal | null
  scopes: string[]
}

export async function getConnectionView(db: Db, userId: string): Promise<ConnectionView> {
  const [row] = await db.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
  if (!row) return { linked: false, canTrade: false, needsReauth: false, renewal: null, scopes: [] }
  const scopes = row.scopes.split(' ').filter(Boolean)
  const needsReauth = row.status !== 'active'
  const renewal: LinkRenewal | null = !needsReauth ? null : row.lastError === UNDECRYPTABLE ? 'undecryptable' : 'expired'
  return { linked: true, canTrade: !needsReauth && canTrade(scopes), needsReauth, renewal, scopes }
}

/** Kept on a live order still unsettled when the link it was sent through is removed. */
const CLOSED_ON_UNLINK = 'Closed when the Coinbase link was removed; check that Coinbase account for the outcome.'
/** Kept on a live proposal still waiting when the link is removed. */
const EXPIRED_ON_UNLINK = 'Expired when the Coinbase link was removed.'

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * Forget the live book and return the agent to paper mode. The live book
 * records what the agent bought in one specific Coinbase account; it means
 * nothing for a different account, or once the link is gone.
 *
 * Live orders still unsettled were sent through the link being removed, so the agent can no longer
 * find out what became of them: they are closed, with a reason that points the owner to that account,
 * and so never block a later live run. Live proposals still waiting are expired.
 *
 * The caller holds the agent's lease, inside the transaction that changes the link.
 */
async function resetLiveBook(tx: DbOrTx, agentId: string, userId: string, now = new Date()): Promise<void> {
  const live = and(eq(orders.agentId, agentId), eq(orders.ledger, 'live'))
  const closed = await tx.update(orders).set({ status: 'cancelled', error: CLOSED_ON_UNLINK, completedAt: now }).where(and(live, eq(orders.status, 'submitted'))).returning({ id: orders.id })
  const expired = await tx.update(orders).set({ status: 'expired', error: EXPIRED_ON_UNLINK, completedAt: now }).where(and(live, eq(orders.status, 'awaiting_approval'))).returning({ id: orders.id })
  await tx.delete(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live')))
  await tx.delete(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
  await tx.update(agents).set({ mode: 'paper' }).where(eq(agents.id, agentId))
  if (!closed.length && !expired.length) return
  const said = ['The Coinbase link was removed.']
  if (closed.length) said.push(`Closed ${counted(closed.length, 'live order', 'live orders')} the agent can no longer settle; check that Coinbase account for the outcome.`)
  if (expired.length) said.push(`Expired ${counted(expired.length, 'live proposal', 'live proposals')}.`)
  await audit(tx, { userId, actor: 'system', action: 'agent.orders.closed', targetType: 'agent', targetId: agentId, summary: said.join(' '), metadata: { closedOrders: closed.length, expiredProposals: expired.length } })
}

/**
 * How long saving a new link over an existing one waits for the agent's lease, which a run, an approval or
 * a settings change holds for seconds at most: a try every half second, about ten seconds in all.
 */
const LEASE_TRIES = 20
const LEASE_PAUSE_MS = 500

async function waitForLease(db: Db, agentId: string): Promise<boolean> {
  for (let attempt = 1; attempt <= LEASE_TRIES; attempt++) {
    if (await acquireLease(db, agentId)) return true
    if (attempt < LEASE_TRIES) await new Promise((resolve) => setTimeout(resolve, LEASE_PAUSE_MS))
  }
  return false
}

/** How long the user has to finish an authorization at Coinbase. */
const AUTHORIZATION_TTL_MS = 10 * 60_000

/**
 * Start linking: record a new authorization for `userId` and return the Coinbase URL to send them to.
 * Only the newest authorization of a user can complete, so their other pending ones are deleted, and so is
 * every expired one, whoever started it. Authorizations that were abandoned or refused at Coinbase, which
 * never come back to the callback, therefore do not pile up.
 */
export async function beginLink(db: Db, userId: string, now = new Date()): Promise<string> {
  const { url, state, codeVerifier } = startAuthorization()
  await db.transaction(async (tx) => {
    await tx.delete(oauthStates).where(or(eq(oauthStates.userId, userId), lt(oauthStates.expiresAt, now)))
    await tx.insert(oauthStates).values({ stateHash: sha256(state), userId, codeVerifierEnc: seal(codeVerifier, `oauth:${userId}`), scopes: REQUESTED_SCOPES.join(' '), expiresAt: new Date(now.getTime() + AUTHORIZATION_TTL_MS) })
  })
  return url
}

/**
 * Store a new link, replacing any earlier one. Coinbase is asked to revoke the
 * earlier grant once the new tokens are safely stored (a failed save must not
 * cost the user the link they had). `previousRevokeRequestAccepted` says
 * whether Coinbase accepted that request, and is null when there was nothing
 * to replace.
 *
 * Replacing a link ends the grant a run may be using, and a link to a different
 * Coinbase account resets the live book. So it waits, about ten seconds at most,
 * for the agent's lease, and holds it while it saves. 'busy' when the lease was
 * still taken: nothing was stored, and the earlier link is as it was.
 */
export async function saveConnection(db: Db, userId: string, tokens: TokenSet, coinbaseUserId: string): Promise<{ previousRevokeRequestAccepted: boolean | null } | 'busy'> {
  if (!tokens.refreshToken) throw new OAuthError('no_refresh_token')
  const [agent] = await db.select({ id: agents.id }).from(agents).where(eq(agents.userId, userId))
  const stored = async () => (await db.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId)))[0]
  let previous = await stored()
  const leased = agent && previous ? agent : null
  if (leased) {
    if (!(await waitForLease(db, leased.id))) return 'busy'
    // Read again under the lease: the link may have been removed while this waited.
    previous = await stored()
  }
  try {
    const values = {
      userId,
      coinbaseUserId,
      scopes: tokens.scopes.join(' '),
      accessTokenEnc: seal(tokens.accessToken, aad(userId, 'access')),
      refreshTokenEnc: seal(tokens.refreshToken, aad(userId, 'refresh')),
      accessExpiresAt: tokens.expiresAt,
      status: 'active' as const,
      lastError: null,
    }
    // One transaction: a save that fails (the account is linked to someone else) leaves the live book as it was.
    await db.transaction(async (tx) => {
      if (leased && previous && previous.coinbaseUserId !== coinbaseUserId) await resetLiveBook(tx, leased.id, userId)
      await tx.insert(coinbaseConnections).values(values).onConflictDoUpdate({ target: coinbaseConnections.userId, set: values })
    })
    return { previousRevokeRequestAccepted: previous ? await revokeStored(userId, previous) : null }
  } finally {
    if (leased) await releaseLease(db, leased.id)
  }
}

/** Stored as `lastError` when a token no longer decrypts, e.g. after TOKEN_ENCRYPTION_KEY changed. Only linking again recovers. */
const UNDECRYPTABLE = 'undecryptable'

/** A valid access token for this user, refreshing if it is about to expire. Null when there is no usable link. */
export async function getAccessToken(db: Db, userId: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select 1 from ${coinbaseConnections} where ${coinbaseConnections.userId} = ${userId} for update`)
    const [row] = await tx.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
    if (!row || row.status !== 'active') return null
    // A token that will not decrypt never will: say so on the row, so the desk asks for a new link instead of every run failing.
    const undecryptable = async (): Promise<null> => {
      await tx.update(coinbaseConnections).set({ status: 'needs_reauth', lastError: UNDECRYPTABLE }).where(eq(coinbaseConnections.userId, userId))
      return null
    }
    if (row.accessExpiresAt.getTime() - Date.now() > 90_000) return unseal(row.accessTokenEnc, userId, 'access') ?? undecryptable()
    if (!row.refreshTokenEnc) return null
    const refreshToken = unseal(row.refreshTokenEnc, userId, 'refresh')
    if (!refreshToken) return undecryptable()
    try {
      const next = await refreshTokens(refreshToken)
      await tx
        .update(coinbaseConnections)
        .set({
          accessTokenEnc: seal(next.accessToken, aad(userId, 'access')),
          refreshTokenEnc: next.refreshToken ? seal(next.refreshToken, aad(userId, 'refresh')) : row.refreshTokenEnc,
          accessExpiresAt: next.expiresAt,
          lastRefreshedAt: new Date(),
          lastError: null,
        })
        .where(eq(coinbaseConnections.userId, userId))
      return next.accessToken
    } catch (err) {
      const code = err instanceof OAuthError ? err.code : 'refresh_failed'
      // invalid_grant means the link is over; anything else may be transient.
      if (code === 'invalid_grant') await tx.update(coinbaseConnections).set({ status: 'needs_reauth', lastError: code }).where(eq(coinbaseConnections.userId, userId))
      return null
    }
  })
}

export async function markNeedsReauth(db: Db, userId: string, reason: string): Promise<void> {
  await db.update(coinbaseConnections).set({ status: 'needs_reauth', lastError: reason.slice(0, 200) }).where(eq(coinbaseConnections.userId, userId))
}

/**
 * Unlink: ask Coinbase to revoke the grant, delete the tokens and reset the live book. It holds the agent's
 * lease throughout, so no run is using the link meanwhile; 'busy' when the lease is taken, and then
 * nothing was changed.
 */
export async function disconnect(db: Db, userId: string): Promise<'unlinked' | 'busy'> {
  const [agent] = await db.select({ id: agents.id }).from(agents).where(eq(agents.userId, userId))
  if (agent && !(await acquireLease(db, agent.id))) return 'busy'
  try {
    const [row] = await db.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
    if (!row) return 'unlinked'
    const revokeRequestAccepted = await revokeStored(userId, row)
    await db.transaction(async (tx) => {
      await tx.delete(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
      if (agent) await resetLiveBook(tx, agent.id, userId)
      await audit(tx, {
        userId,
        actor: 'user',
        action: 'coinbase.unlinked',
        // Coinbase answers a revoke request the same whether or not it worked, so the summary never says access ended.
        summary: revokeRequestAccepted
          ? 'Coinbase account unlinked and tokens deleted. Coinbase accepted the request to revoke this app\'s access, but its answer does not show whether access ended: check this app\'s access in your Coinbase settings.'
          : 'Coinbase account unlinked and tokens deleted. The request to revoke this app\'s access could not be sent or was refused: check this app\'s access in your Coinbase settings.',
        metadata: { revokeRequestAccepted },
      })
    })
    return 'unlinked'
  } finally {
    if (agent) await releaseLease(db, agent.id)
  }
}
