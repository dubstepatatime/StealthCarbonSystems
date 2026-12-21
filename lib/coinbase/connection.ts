/**
 * The stored Coinbase link: tokens sealed at rest, refreshed one at a time.
 *
 * Coinbase refresh tokens are single use, and replaying an old one ends the
 * link. So a refresh happens inside a transaction that holds a row lock, and
 * the new tokens are saved before anyone uses them.
 */
import 'server-only'
import { and, eq, lt, or, sql } from 'drizzle-orm'
import type { Db } from '@/lib/db/client'
import { agents, coinbaseConnections, ledgers, oauthStates, positions } from '@/lib/db/schema'
import { open, seal, sha256 } from '@/lib/security/crypto'
import { audit } from '@/lib/security/audit'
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
 * Revoke a stored link at Coinbase. The refresh token is what matters: the
 * stored access token has usually expired, and is only sent while it is still
 * live. False when the refresh token could not be read or Coinbase did not
 * accept the request; the caller removes the local tokens either way.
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

/**
 * Forget the live book and return the agent to paper mode. The live book
 * records what the agent bought in one specific Coinbase account; it means
 * nothing for a different account, or once the link is gone.
 */
export async function resetLiveBook(db: Db, userId: string): Promise<void> {
  const [agent] = await db.select({ id: agents.id }).from(agents).where(eq(agents.userId, userId))
  if (!agent) return
  await db.transaction(async (tx) => {
    await tx.delete(positions).where(and(eq(positions.agentId, agent.id), eq(positions.ledger, 'live')))
    await tx.delete(ledgers).where(and(eq(ledgers.agentId, agent.id), eq(ledgers.ledger, 'live')))
    await tx.update(agents).set({ mode: 'paper' }).where(eq(agents.id, agent.id))
  })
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
 * Store a new link, replacing any earlier one. The earlier grant is revoked at
 * Coinbase once the new tokens are safely stored (a failed save must not cost
 * the user the link they had). `previousRevoked` is null when there was
 * nothing to replace.
 */
export async function saveConnection(db: Db, userId: string, tokens: TokenSet, coinbaseUserId: string): Promise<{ previousRevoked: boolean | null }> {
  if (!tokens.refreshToken) throw new OAuthError('no_refresh_token')
  const [previous] = await db.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
  if (previous && previous.coinbaseUserId !== coinbaseUserId) await resetLiveBook(db, userId)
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
  await db.insert(coinbaseConnections).values(values).onConflictDoUpdate({ target: coinbaseConnections.userId, set: values })
  return { previousRevoked: previous ? await revokeStored(userId, previous) : null }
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

export async function disconnect(db: Db, userId: string): Promise<void> {
  const [row] = await db.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
  if (!row) return
  const revoked = await revokeStored(userId, row)
  await db.delete(coinbaseConnections).where(eq(coinbaseConnections.userId, userId))
  await resetLiveBook(db, userId)
  await audit(db, {
    userId,
    actor: 'user',
    action: 'coinbase.unlinked',
    summary: revoked
      ? 'Coinbase account unlinked and tokens deleted. Coinbase accepted the request to revoke this app\'s access.'
      : 'Coinbase account unlinked and tokens deleted. Coinbase did not confirm the revoke: remove this app in your Coinbase settings to be sure.',
    metadata: { revoked },
  })
}
