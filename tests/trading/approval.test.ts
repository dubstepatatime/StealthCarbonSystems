import { eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, coinbaseConnections, ledgers, orders, positions, subscriptions, user } from '@/lib/db/schema'
import { OrderOutcomeUnknownError, simulateFill, type Broker, type FindOrderResult } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { dec } from '@/lib/trading/money'
import type { AgentMode } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

const book = () => ({ 'BTC-USD': quote(59_990, 60_010, { asOf: new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: new Date() }) })
/** Every request that reached the fake exchange, by client order id. */
const sent: string[] = []
/** When set, the exchange call fails after it was made: the outcome of the order is unknown. */
let timeout = false
/** When set, the exchange call fails with exactly this error. */
let thrown: Error | null = null
/** What the exchange says became of earlier orders, by client order id, and every order it was asked about. */
let known: Record<string, FindOrderResult> = {}
const asked: string[] = []
const coinbase: Broker = {
  ledger: 'live',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => book(),
  getFeeRate: async () => dec('0.012'),
  getAvailable: async () => ({ usd: dec(10_000), base: { 'BTC-USD': dec(1), 'ETH-USD': dec(10) } }),
  placeOrder: async ({ clientOrderId, ticket }) => {
    sent.push(clientOrderId)
    if (thrown) throw thrown
    if (timeout) throw new Error('Request timed out')
    const fill = simulateFill(ticket, book()[ticket.productId as 'BTC-USD'], dec('0.012'))
    return fill ? { status: 'filled', exchangeOrderId: `cb-${clientOrderId}`, fill } : { status: 'cancelled', exchangeOrderId: null, reason: 'no price' }
  },
  findOrder: async ({ clientOrderId }) => {
    asked.push(clientOrderId)
    return known[clientOrderId] ?? { status: 'not_found' }
  },
}
vi.mock('@/lib/coinbase/api', () => ({ createCoinbaseBroker: async () => coinbase }))

const { decideOrder, ensureAgent, runAgentTick } = await import('@/lib/trading/engine')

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
  asked.length = 0
  known = {}
  timeout = false
  thrown = null
})

const today = () => new Date().toISOString().slice(0, 10)

/** An active agent with everything live trading needs: paid plan, Coinbase link with trade scope, two-factor, acknowledgement, and a $1,000 live book. */
async function liveAgent(id: string, mode: AgentMode, held?: { qty: string; costUsd: string }) {
  const userId = await seedUser(db, id)
  await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId))
  await db.insert(subscriptions).values({ userId, plan: 'pilot', status: 'active' })
  await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: `cb_${id}`, scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
  const agent = await ensureAgent(db, userId)
  await db.update(agents).set({ status: 'active', mode, riskAcknowledgedAt: new Date() }).where(eq(agents.id, agent.id))
  const cash = dec(1000).minus(held?.costUsd ?? 0).toFixed()
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: cash, peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: today() })
  if (held) await db.insert(positions).values({ agentId: agent.id, ledger: 'live', productId: 'BTC-USD', ...held })
  return { userId, agentId: agent.id }
}

/** Run the agent once in approval mode and return the one proposal it left waiting. */
async function propose(agentId: string, convictions: Record<string, number>) {
  expect((await runAgentTick(db, agentId, desk(convictions), 'scheduled')).outcome).toBe('ok')
  const waiting = (await db.select().from(orders).where(eq(orders.agentId, agentId))).filter((o) => o.status === 'awaiting_approval')
  expect(waiting).toHaveLength(1)
  expect(sent).toHaveLength(0)
  return waiting[0]!
}

const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!

describe('approval mode', () => {
  it('sends an approved live buy to the exchange exactly once and records the fill', async () => {
    const { userId, agentId } = await liveAgent('u_approve_buy', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    expect(proposal).toMatchObject({ ledger: 'live', side: 'BUY' })

    expect(await decideOrder(db, userId, proposal.id, true)).toBe('Order filled.')
    expect(sent).toEqual([proposal.clientOrderId])
    expect(await orderRow(proposal.id)).toMatchObject({ status: 'filled', error: null })
    const [held] = await db.select().from(positions).where(eq(positions.agentId, agentId))
    expect(held).toMatchObject({ ledger: 'live', productId: 'BTC-USD' })
  })

  it('sends once when the same proposal is approved twice at the same moment', async () => {
    const { userId, agentId } = await liveAgent('u_double_click', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })

    const answers = await Promise.all([decideOrder(db, userId, proposal.id, true), decideOrder(db, userId, proposal.id, true)])
    expect(answers.sort()).toEqual(['Order filled.', 'That order is no longer waiting.'])
    expect(sent).toEqual([proposal.clientOrderId])
    expect((await orderRow(proposal.id)).status).toBe('filled')
  })

  it('still refuses an approval while a different live order is unsettled', async () => {
    const { userId, agentId } = await liveAgent('u_other_unsettled', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    await db.insert(orders).values({ agentId, userId, ledger: 'live', clientOrderId: 'stuck-1', productId: 'ETH-USD', side: 'BUY', status: 'submitted', notionalUsd: '50', reason: 'test', riskChecks: [] })

    expect(await decideOrder(db, userId, proposal.id, true)).toMatch(/earlier order is still unsettled/)
    expect(sent).toHaveLength(0)
    expect((await orderRow(proposal.id)).status).toBe('failed')
  })

  it('settles an earlier unsettled order first, then sends the approved one, without asking the exchange about the proposal itself', async () => {
    const { userId, agentId } = await liveAgent('u_settle_then_approve', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    const [stuck] = await db.insert(orders).values({ agentId, userId, ledger: 'live', clientOrderId: 'stuck-2', exchangeOrderId: 'cb-stuck-2', productId: 'ETH-USD', side: 'BUY', status: 'submitted', notionalUsd: '50', reason: 'test', riskChecks: [] }).returning()
    known['stuck-2'] = { status: 'cancelled', exchangeOrderId: 'cb-stuck-2', reason: 'No price inside the collar.' }

    expect(await decideOrder(db, userId, proposal.id, true)).toBe('Order filled.')
    expect(asked).toEqual(['stuck-2'])
    expect(await orderRow(stuck!.id)).toMatchObject({ status: 'cancelled', error: 'No price inside the collar.' })
    expect(sent).toEqual([proposal.clientOrderId])
  })

  it('approves a full exit of a position worth less than the minimum for a partial sell', async () => {
    // 0.00015 BTC is about $9: under the $10 order minimum, over the exchange's $1 minimum.
    const { userId, agentId } = await liveAgent('u_small_exit', 'approval', { qty: '0.00015', costUsd: '9' })
    const proposal = await propose(agentId, { 'BTC-USD': -1 })
    expect(proposal.side).toBe('SELL')
    expect(dec(proposal.notionalUsd).lt(10)).toBe(true)

    expect(await decideOrder(db, userId, proposal.id, true)).toBe('Order filled.')
    expect(sent).toEqual([proposal.clientOrderId])
    expect(await orderRow(proposal.id)).toMatchObject({ status: 'filled', closePosition: true })
    expect(await db.select().from(positions).where(eq(positions.agentId, agentId))).toHaveLength(0)
  })
})

describe('an order whose outcome is unknown', () => {
  it('stops the run: the second planned buy is neither evaluated nor sent', async () => {
    const { agentId } = await liveAgent('u_timeout', 'auto')
    timeout = true

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1, 'ETH-USD': 1 }), 'scheduled')
    expect(sent).toHaveLength(1)
    expect(run.summary).toMatchObject({ intents: 2, approved: 1, filled: 0, stopped: 'order_outcome_unknown' })
    const rows = await db.select().from(orders).where(eq(orders.agentId, agentId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'submitted', error: 'Request timed out' })
  })

  it('keeps the exchange order id when the error that hides the outcome carries one', async () => {
    const { agentId } = await liveAgent('u_unknown_with_id', 'auto')
    thrown = new OrderOutcomeUnknownError('Lost the connection after the order was accepted', 'cb-order-77')

    await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    const rows = await db.select().from(orders).where(eq(orders.agentId, agentId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'submitted', exchangeOrderId: 'cb-order-77', error: 'Lost the connection after the order was accepted' })
  })
})
