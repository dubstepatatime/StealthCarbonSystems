/**
 * A lapsed or downgraded plan on the live ledger: the agent stops buying, says so once per run, and can still sell.
 */
import { and, eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, auditEvents, coinbaseConnections, ledgers, orders, positions, subscriptions, user } from '@/lib/db/schema'
import { simulateFill, type Broker } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { RISK_DISCLOSURE_VERSION } from '@/lib/trading/disclosure'
import { defaultPolicy } from '@/lib/trading/limits'
import { dec } from '@/lib/trading/money'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

const SOL = { ...BTC, productId: 'SOL-USD', baseCurrency: 'SOL' }
const book = () => ({ 'BTC-USD': quote(59_990, 60_010, { asOf: new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: new Date() }), 'SOL-USD': quote(149.9, 150.1, { asOf: new Date() }) })
/** Every order that reached the fake exchange, by client order id. */
const sent: string[] = []
const coinbase: Broker = {
  ledger: 'live',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH, 'SOL-USD': SOL }),
  getTopOfBook: async () => book(),
  getFeeRate: async () => dec('0.012'),
  getAvailable: async () => ({ usd: dec(100_000), base: { 'BTC-USD': dec(1) } }),
  placeOrder: async ({ clientOrderId, ticket }) => {
    sent.push(clientOrderId)
    const fill = simulateFill(ticket, book()[ticket.productId as 'BTC-USD'], dec('0.012'))
    return fill ? { status: 'filled', exchangeOrderId: `cb-${clientOrderId}`, fill } : { status: 'cancelled', exchangeOrderId: null, reason: 'no price' }
  },
  findOrder: async () => ({ status: 'not_found' }),
}
vi.mock('@/lib/coinbase/api', () => ({ createCoinbaseBroker: async () => coinbase }))

const { ensureAgent, runAgentTick } = await import('@/lib/trading/engine')

const desk = (convictions: Record<string, number>): { id: string; report: DeskReport } => ({
  id: 'desk-1',
  report: {
    asOf: new Date().toISOString(),
    source: 'quant',
    regime: 'risk_on',
    narrative: '',
    segments: [],
    signals: Object.entries(convictions).map(([productId, conviction]) => ({ productId, quantScore: conviction, aiView: null, conviction, word: 'BULLISH', rationale: '' })),
  },
})

let db: Db
beforeAll(async () => {
  db = await freshDb()
})
beforeEach(() => {
  sent.length = 0
})

/** An automatic live agent with a Coinbase link, two-factor and the acknowledgement, holding 0.001 BTC. Only the subscription and the capital vary. */
async function liveAgent(id: string, sub: { plan: 'pilot' | 'desk'; status: string } | null, capitalUsd = 1_000) {
  const userId = await seedUser(db, id)
  await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId))
  if (sub) await db.insert(subscriptions).values({ userId, ...sub })
  await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: `cb_${id}`, scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
  const agent = await ensureAgent(db, userId)
  await db.update(agents).set({ status: 'active', mode: 'auto', riskAcknowledgedAt: new Date(), riskDisclosureVersion: RISK_DISCLOSURE_VERSION, policy: defaultPolicy('conservative', capitalUsd) }).where(eq(agents.id, agent.id))
  const today = new Date().toISOString().slice(0, 10)
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: String(capitalUsd - 60), capitalUsd: String(capitalUsd), peakEquityUsd: String(capitalUsd), dayStartEquityUsd: String(capitalUsd), dayStartDate: today })
  await db.insert(positions).values({ agentId: agent.id, ledger: 'live', productId: 'BTC-USD', qty: '0.001', costUsd: '60' })
  return { userId, agentId: agent.id }
}

const buyingOff = async (userId: string) => (await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.action, 'agent.buying.off')))).map((e) => e.summary)
const ordersOf = async (agentId: string) => db.select().from(orders).where(eq(orders.agentId, agentId))

describe('a live agent whose plan no longer covers it', () => {
  it('exits its position after the payment lapsed, places no buys, and says once that buying is off', async () => {
    const { userId, agentId } = await liveAgent('u_lapsed', { plan: 'pilot', status: 'past_due' })

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': -1, 'ETH-USD': 1, 'SOL-USD': 1 }), 'scheduled')
    expect(run.outcome).toBe('ok')

    const placed = await ordersOf(agentId)
    const exit = placed.find((o) => o.side === 'SELL')!
    expect(exit).toMatchObject({ productId: 'BTC-USD', status: 'filled', closePosition: true })
    expect(sent).toEqual([exit.clientOrderId])
    expect(await db.select().from(positions).where(eq(positions.agentId, agentId))).toHaveLength(0)

    const buys = placed.filter((o) => o.side === 'BUY')
    expect(buys.map((o) => o.productId).sort()).toEqual(['ETH-USD', 'SOL-USD'])
    for (const o of buys) {
      expect(o.status).toBe('rejected')
      expect(o.riskChecks.filter((c) => c.outcome === 'fail')).toEqual([{ code: 'LIVE_ENTITLEMENT', outcome: 'fail', message: 'Buying is off: live trading needs an active subscription.' }])
    }

    const told = await buyingOff(userId)
    expect(told).toHaveLength(1)
    expect(told[0]).toBe('Buying is off: live trading needs an active subscription. 2 buys were not placed on this run. The agent can still sell what it holds.')
    expect(run.summary).toMatchObject({ rejected: 2, filled: 1, note: told[0] })
  })

  it('names the capital when a downgrade left more capital than the plan allows', async () => {
    // Pilot covers $2,500.
    const { userId, agentId } = await liveAgent('u_downgraded', { plan: 'pilot', status: 'active' }, 10_000)

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': -1, 'ETH-USD': 1 }), 'scheduled')
    const placed = await ordersOf(agentId)
    expect(placed.find((o) => o.side === 'SELL')).toMatchObject({ productId: 'BTC-USD', status: 'filled' })
    expect(placed.filter((o) => o.side === 'BUY').map((o) => o.status)).toEqual(['rejected'])
    expect(sent).toHaveLength(1)

    const told = await buyingOff(userId)
    expect(told).toEqual(["Buying is off: the agent's capital is above your plan's limit. 1 buy was not placed on this run. The agent can still sell what it holds."])
    expect(run.summary.note).toBe(told[0])
  })

  it('says nothing of the kind while the plan covers the agent', async () => {
    const { userId, agentId } = await liveAgent('u_covered', { plan: 'pilot', status: 'active' })

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': -1, 'ETH-USD': 1 }), 'scheduled')
    expect(run.summary).toMatchObject({ rejected: 0, filled: 2 })
    expect(run.summary.note).toBeUndefined()
    expect(await buyingOff(userId)).toEqual([])
  })
})
