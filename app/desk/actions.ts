'use server'

/**
 * Every state change on the desk. Each action re-checks who is asking,
 * validates its input, acts only on that person's rows, and writes an audit
 * event. Outcomes are reported with fixed message codes, never echoed input.
 */
import { and, eq } from 'drizzle-orm'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { getAuth } from '@/lib/auth/server'
import { requireUser } from '@/lib/auth/session'
import { effectivePlan } from '@/lib/billing/plans'
import { createCheckout, createPortal } from '@/lib/billing/stripe'
import { disconnect, getConnectionView } from '@/lib/coinbase/connection'
import { REQUESTED_SCOPES, startAuthorization } from '@/lib/coinbase/oauth'
import { getDb } from '@/lib/db/client'
import { agents, oauthStates, subscriptions } from '@/lib/db/schema'
import { env } from '@/lib/env'
import { seal, sha256 } from '@/lib/security/crypto'
import { rateLimit } from '@/lib/security/rate-limit'
import { ipHash } from '@/lib/security/request'
import { saveAgentSettings, setAgentStatus } from '@/lib/trading/controls'
import { getDeskReport } from '@/lib/trading/desk'
import { acquireLease, decideOrder, ensureAgent, releaseLease, runAgentTick } from '@/lib/trading/engine'
import { defaultPolicy, parseRiskPolicy, PolicyError, RISK_PROFILES } from '@/lib/trading/limits'
import { decisionMessage, runMessageCode } from '@/lib/trading/reporting'

const RISK_DISCLOSURE_VERSION = '2026-11'

/**
 * Back to the desk with a fixed message code. `orderId` is the validated id of an order the user just
 * decided: the page reads the reason stored on that order, and shows nothing taken from the query string.
 */
const done = (code: string, orderId?: string): never => redirect(`/desk?msg=${code}${orderId ? `&order=${orderId}` : ''}`)

async function context() {
  const user = await requireUser()
  const db = await getDb()
  const h = await headers()
  const limit = await rateLimit(db, `action:${user.id}`, 60, 60)
  if (!limit.ok) done('slow')
  return { user, db, ip: ipHash(h), agent: await ensureAgent(db, user.id) }
}

export async function setStatus(formData: FormData) {
  const { user, db, agent, ip } = await context()
  const to = z.enum(['active', 'paused']).parse(formData.get('to'))
  await setAgentStatus(db, { userId: user.id, agentId: agent.id, to, ipHash: ip })
  done(to === 'active' ? 'resumed' : 'paused')
}

const settingsSchema = z.object({
  profile: z.enum(RISK_PROFILES as [string, ...string[]]),
  capital: z.string().trim().regex(/^\d{1,7}(\.\d{1,2})?$/),
  mode: z.enum(['paper', 'approval', 'auto']),
  acknowledge: z.literal('on').optional(),
})

export async function saveSettings(formData: FormData) {
  const { user, db, agent, ip } = await context()
  const parsed = settingsSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) done('invalid')
  const input = parsed.data!
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.userId, user.id))
  const plan = effectivePlan(sub)

  let policy
  try {
    policy = parseRiskPolicy(defaultPolicy(input.profile as (typeof RISK_PROFILES)[number], input.capital), plan.maxCapitalUsd)
  } catch (err) {
    done(err instanceof PolicyError && err.field === 'capitalUsd' ? 'capital' : 'invalid')
  }

  const acknowledgedAt = agent.riskAcknowledgedAt ?? (input.acknowledge ? new Date() : null)
  if (input.mode !== 'paper') {
    // Going live changes what the agent can do with real money: require a recent sign-in and every prerequisite.
    if (!user.fresh) done('reauth')
    const link = await getConnectionView(db, user.id)
    if (!plan.liveTrading) done('need-plan')
    if (!link.canTrade) done('need-link')
    if (!user.twoFactorEnabled) done('need-2fa')
    if (!acknowledgedAt) done('need-ack')
  }

  // The books, the policy and the audit event change together, under the agent's execution lock.
  const profile = input.profile as (typeof RISK_PROFILES)[number]
  done(await saveAgentSettings(db, user.id, agent.id, { policy: policy!, riskProfile: profile, mode: input.mode, cadenceMinutes: plan.minCadenceMinutes, riskAcknowledgedAt: acknowledgedAt, riskDisclosureVersion: acknowledgedAt ? RISK_DISCLOSURE_VERSION : null, ipHash: ip }))
}

export async function runNow() {
  const { user, db, agent } = await context()
  const limit = await rateLimit(db, `run:${user.id}`, 6, 3600)
  if (!limit.ok) done('slow')
  if (agent.status !== 'active') done('not-active')
  const desk = await getDeskReport(db).catch(() => null)
  if (!desk) done('no-data')
  if (!(await acquireLease(db, agent.id))) done('busy')
  const result = await runAgentTick(db, agent.id, desk!, 'manual') // releases the lease when it finishes; the schedule stays as it was
  // Traded, proposed, nothing to do, skipped, halted and failed each get their own message; the reason for a skip or a failure is the run's stored note, which the desk shows.
  done(runMessageCode(result))
}

export async function decide(formData: FormData) {
  const { user, db, agent } = await context()
  const input = z.object({ orderId: z.string().uuid(), approve: z.enum(['yes', 'no']) }).safeParse(Object.fromEntries(formData))
  if (!input.success) done('invalid')
  const { orderId, approve } = input.data!
  if (!(await acquireLease(db, agent.id))) done('busy')
  const outcome = await decideOrder(db, user.id, orderId, approve === 'yes').finally(() => releaseLease(db, agent.id))
  // Each outcome has its own fixed message. Only filled, sent and declined read as a success.
  const to = decisionMessage(outcome.code, orderId)
  done(to.msg, to.order)
}

export async function linkCoinbase() {
  const { user, db } = await context()
  if (!env.coinbase()) done('coinbase-off')
  if (!user.fresh) done('reauth')
  const { url, state, codeVerifier } = startAuthorization()
  await db.insert(oauthStates).values({ stateHash: sha256(state), userId: user.id, codeVerifierEnc: seal(codeVerifier, `oauth:${user.id}`), scopes: REQUESTED_SCOPES.join(' '), expiresAt: new Date(Date.now() + 10 * 60_000) })
  redirect(url)
}

export async function unlinkCoinbase() {
  const { user, db, agent } = await context()
  await disconnect(db, user.id)
  // Without a link the agent cannot trade live: fall back to paper.
  if (agent.mode !== 'paper') await db.update(agents).set({ mode: 'paper' }).where(and(eq(agents.id, agent.id), eq(agents.userId, user.id)))
  done('unlinked')
}

export async function subscribe(formData: FormData) {
  const { user, db } = await context()
  const plan = z.enum(['pilot', 'desk']).parse(formData.get('plan'))
  // Paid plans are not sold while live trading is unavailable.
  if (!env.coinbase()) done('billing-off')
  const url = await createCheckout(db, user, plan).catch(() => null)
  if (!url) done('billing-off')
  redirect(url!)
}

export async function manageBilling() {
  const { user, db } = await context()
  const url = await createPortal(db, user.id).catch(() => null)
  if (!url) done('billing-off')
  redirect(url!)
}

export async function signOut() {
  const auth = await getAuth()
  await auth.api.signOut({ headers: await headers() })
  redirect('/')
}
