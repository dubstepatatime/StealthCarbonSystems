import { and, eq, ne } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { currentUser } from '@/lib/auth/session'
import { fetchCoinbaseUserId } from '@/lib/coinbase/api'
import { saveConnection } from '@/lib/coinbase/connection'
import { describeGrant, exchangeCode, revokeGrant, unexpectedScopes } from '@/lib/coinbase/oauth'
import { getDb } from '@/lib/db/client'
import { coinbaseConnections, oauthStates } from '@/lib/db/schema'
import { env } from '@/lib/env'
import { audit } from '@/lib/security/audit'
import { open, sha256 } from '@/lib/security/crypto'

export const dynamic = 'force-dynamic'

/**
 * What an audit entry says about the request to revoke a grant this callback was just given and does not keep.
 * Coinbase answers a revoke request the same whether or not it worked, so neither sentence says the grant ended.
 */
const revokingNewGrant = (accepted: boolean) =>
  accepted
    ? ' Coinbase accepted the request to revoke the permissions it just granted, but its answer does not show whether that worked: check this app\'s access in your Coinbase settings.'
    : ' The request to revoke the permissions Coinbase just granted could not be sent or was refused: check this app\'s access in your Coinbase settings.'

/** Where Coinbase sends the user back. Every failure lands on the desk with a fixed code; nothing from the query is echoed. */
export async function GET(request: Request) {
  const back = (code: string) => NextResponse.redirect(`${env.appUrl()}/desk?msg=${code}`)
  const user = await currentUser()
  if (!user) return NextResponse.redirect(`${env.appUrl()}/sign-in`)
  const params = new URL(request.url).searchParams
  const state = params.get('state') ?? ''
  const code = params.get('code') ?? ''
  if (state.length < 20 || state.length > 200 || code.length < 1 || code.length > 2000) return back('link-failed')

  const db = await getDb()
  // Single use: the row is deleted as it is read, and it must belong to the signed-in user.
  const [pending] = await db.delete(oauthStates).where(and(eq(oauthStates.stateHash, sha256(state)), eq(oauthStates.userId, user.id))).returning()
  if (!pending || pending.expiresAt < new Date()) return back('link-failed')

  try {
    const tokens = await exchangeCode(code, open(pending.codeVerifierEnc, `oauth:${user.id}`))
    const extra = unexpectedScopes(tokens.scopes)
    // Refuse when Coinbase granted more than we asked for, did not say what it granted (nothing to check), or gave no way to refresh.
    const refusal = extra.length ? 'unexpected_scopes' : !tokens.scopes.length ? 'scopes_not_stated' : !tokens.refreshToken ? 'not_refreshable' : null
    if (refusal) {
      const revokeRequestAccepted = await revokeGrant(tokens)
      const why = { unexpected_scopes: 'unexpected permissions', scopes_not_stated: 'Coinbase did not state which permissions it granted', not_refreshable: 'the link could not be renewed' }[refusal]
      await audit(db, { userId: user.id, actor: 'system', action: 'coinbase.link.refused', summary: `Coinbase link refused: ${why}.${revokingNewGrant(revokeRequestAccepted)}`, metadata: { reason: refusal, extra, revokeRequestAccepted } })
      return back('link-refused')
    }
    const coinbaseUserId = await fetchCoinbaseUserId(tokens.accessToken)
    const [taken] = await db.select({ id: coinbaseConnections.id }).from(coinbaseConnections).where(and(eq(coinbaseConnections.coinbaseUserId, coinbaseUserId), ne(coinbaseConnections.userId, user.id)))
    if (taken) {
      await revokeGrant(tokens)
      return back('link-taken')
    }
    let saved: Awaited<ReturnType<typeof saveConnection>>
    try {
      saved = await saveConnection(db, user.id, tokens, coinbaseUserId)
    } catch {
      // The unique index on the Coinbase account is the real guard; the check above only gives a nicer message.
      await revokeGrant(tokens)
      return back('link-taken')
    }
    if (saved === 'busy') {
      // A run held the agent for longer than linking waits. Nothing was stored, so Coinbase is asked to revoke the grant just made.
      const revokeRequestAccepted = await revokeGrant(tokens)
      await audit(db, { userId: user.id, actor: 'system', action: 'coinbase.link.refused', summary: `Coinbase link not saved: the agent was busy with a run. Link again in a moment.${revokingNewGrant(revokeRequestAccepted)}`, metadata: { reason: 'agent_busy', revokeRequestAccepted } })
      return back('busy')
    }
    // Every scope here passed the check above, so the list is the whole truth about what the token can do.
    const { previousRevokeRequestAccepted } = saved
    // Coinbase answers a revoke request the same whether or not it worked, so the summary never says the previous link ended.
    const replaced =
      previousRevokeRequestAccepted === null
        ? ''
        : previousRevokeRequestAccepted
          ? ' Coinbase accepted the request to revoke the previous link, but its answer does not show whether that link ended: check this app\'s access in your Coinbase settings.'
          : ' The request to revoke the previous link could not be sent or was refused: check this app\'s access in your Coinbase settings.'
    await audit(db, { userId: user.id, actor: 'user', action: 'coinbase.linked', summary: `Coinbase account linked. ${describeGrant(tokens.scopes)}${replaced}`, metadata: { scopes: tokens.scopes, previousRevokeRequestAccepted } })
    return back('linked')
  } catch {
    return back('link-failed')
  }
}
