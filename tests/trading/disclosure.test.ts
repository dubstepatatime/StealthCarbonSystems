/**
 * auth-web-04: an acknowledgement of an older risk disclosure counts as none. The agent does not trade live on it,
 * a settings save keeps it as recorded instead of re-stamping it, and only a new tick records the current version.
 */
import { eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLANS } from '@/lib/billing/plans'
import type { Db } from '@/lib/db/client'
import { agents, coinbaseConnections, ledgers, orders, subscriptions, user } from '@/lib/db/schema'
import { simulateFill, type Broker } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { RISK_DISCLOSURE_VERSION } from '@/lib/trading/disclosure'
import { dec } from '@/lib/trading/money'
import type { AgentMode } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

const book = () => ({ 'BTC-USD': quote(59_990, 60_010, { asOf: new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: new Date() }) })
/** Every order that reached the fake exchange, by client order id. */
const sent: string[] = []
const coinbase: Broker = {
  ledger: 'live',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => book(),
  getFeeRate: async () => dec('0.012'),
  getAvailable: async () => ({ usd: dec(100_000), base: {} }),
  placeOrder: async ({ clientOrderId, ticket }) => {
    sent.push(clientOrderId)
    const fill = simulateFill(ticket, book()[ticket.productId as 'BTC-USD'], dec('0.012'))
    return fill ? { status: 'filled', exchangeOrderId: `cb-${clientOrderId}`, fill } : { status: 'cancelled', exchangeOrderId: null, reason: 'no price' }
  },
  findOrder: async () => ({ status: 'not_found' }),
}
vi.mock('@/lib/coinbase/api', () => ({ createCoinbaseBroker: async () => coinbase }))

const { ensureAgent, runAgentTick } = await import('@/lib/trading/engine')
const { saveAgentSettings } = await import('@/lib/trading/controls')

const desk: { id: string; report: DeskReport } = {
  id: 'desk-1',
  report: { asOf: new Date().toISOString(), source: 'quant', regime: 'risk_on', narrative: '', segments: [], signals: [{ productId: 'BTC-USD', quantScore: 1, aiView: null, conviction: 1, word: 'BULLISH', rationale: '' }] },
}
const OLD_VERSION = '2026-01'
const ACKNOWLEDGED_AT = new Date('2026-02-01T09:00:00Z')

let db: Db
beforeAll(async () => {
  db = await freshDb()
})
beforeEach(() => {
  sent.length = 0
})

/** An automatic live agent with a paid plan, a Coinbase link that can trade, two-factor and a $1,000 live book, acknowledged at `version`. */
async function liveAgent(id: string, version: string) {
  const userId = await seedUser(db, id)
  await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId))
  await db.insert(subscriptions).values({ userId, plan: 'pilot', status: 'active' })
  await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: `cb_${id}`, scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
  const agent = await ensureAgent(db, userId)
  await db.update(agents).set({ status: 'active', mode: 'auto', riskAcknowledgedAt: ACKNOWLEDGED_AT, riskDisclosureVersion: version }).where(eq(agents.id, agent.id))
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: '1000', capitalUsd: '1000', peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: new Date().toISOString().slice(0, 10) })
  return { userId, agentId: agent.id }
}
const agentRow = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!
/** A save as the desk form sends it, with the capital the agent already has. */
const form = (mode: AgentMode, acknowledge: boolean) => ({ plan: PLANS.pilot, riskProfile: 'conservative' as const, capitalUsd: '1000', mode, acknowledge })

describe('an acknowledgement of an older disclosure (auth-web-04)', () => {
  it('fails the live prerequisite: nothing is sent, and the order says what is missing', async () => {
    const { agentId } = await liveAgent('u_ack_old', OLD_VERSION)

    expect((await runAgentTick(db, agentId, desk, 'scheduled')).outcome).toBe('ok')

    const placed = await db.select().from(orders).where(eq(orders.agentId, agentId))
    expect(placed.length).toBeGreaterThan(0)
    for (const o of placed) {
      expect(o.status).toBe('rejected')
      expect(o.riskChecks.filter((c) => c.outcome === 'fail')).toEqual([{ code: 'LIVE_PREREQUISITES', outcome: 'fail', message: 'Live trading needs the risk acknowledgement.' }])
    }
    expect(sent).toEqual([])
  })

  it('while the same agent acknowledged at the current version trades', async () => {
    const { agentId } = await liveAgent('u_ack_current', RISK_DISCLOSURE_VERSION)

    await runAgentTick(db, agentId, desk, 'scheduled')

    expect(sent.length).toBeGreaterThan(0)
  })

  it('is kept as recorded by a settings save, not re-stamped with the current version', async () => {
    const { userId, agentId } = await liveAgent('u_ack_resave', OLD_VERSION)

    // Paper needs no acknowledgement, and the owner did not tick it.
    expect(await saveAgentSettings(db, userId, agentId, form('paper', false))).toBe('saved')

    expect(await agentRow(agentId)).toMatchObject({ mode: 'paper', riskAcknowledgedAt: ACKNOWLEDGED_AT, riskDisclosureVersion: OLD_VERSION })
  })

  it('does not count when a live mode is saved; ticking it again records the current version, dated now', async () => {
    const { userId, agentId } = await liveAgent('u_ack_live', OLD_VERSION)

    expect(await saveAgentSettings(db, userId, agentId, form('approval', false))).toBe('need-ack')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', riskAcknowledgedAt: ACKNOWLEDGED_AT, riskDisclosureVersion: OLD_VERSION })

    const now = new Date('2026-12-01T10:00:00Z')
    expect(await saveAgentSettings(db, userId, agentId, form('approval', true), now)).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'approval', riskAcknowledgedAt: now, riskDisclosureVersion: RISK_DISCLOSURE_VERSION })
  })

  it('a current acknowledgement keeps its date, even when the form sends the tick again', async () => {
    const { userId, agentId } = await liveAgent('u_ack_keep', RISK_DISCLOSURE_VERSION)

    expect(await saveAgentSettings(db, userId, agentId, form('auto', true))).toBe('saved')

    expect(await agentRow(agentId)).toMatchObject({ riskAcknowledgedAt: ACKNOWLEDGED_AT, riskDisclosureVersion: RISK_DISCLOSURE_VERSION })
  })
})
