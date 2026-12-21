/**
 * A book that holds more capital than the owner set gives the difference back from its sales: a save never
 * refuses a cut, the book buys nothing while it owes, its sells still go out, and each mark settles what the
 * cash allows without tripping a circuit breaker.
 */
import { and, desc, eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLANS } from '@/lib/billing/plans'
import type { Db } from '@/lib/db/client'
import { agents, auditEvents, coinbaseConnections, equitySnapshots, ledgers, orders, positions, subscriptions, user } from '@/lib/db/schema'
import { simulateFill, type Broker } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { RISK_DISCLOSURE_VERSION } from '@/lib/trading/disclosure'
import { defaultPolicy } from '@/lib/trading/limits'
import { dec } from '@/lib/trading/money'
import { CAPITAL_OWED_MESSAGE } from '@/lib/trading/risk'
import type { AgentMode } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

/** BTC at $80,000, so 0.1 BTC is worth $8,000. */
const book = () => ({ 'BTC-USD': quote(79_990, 80_010, { asOf: new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: new Date() }) })
const FEE = dec('0.006')
const sent: string[] = []
const coinbase: Broker = {
  ledger: 'live',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => book(),
  getFeeRate: async () => FEE,
  getAvailable: async () => ({ usd: dec(100_000), base: { 'BTC-USD': dec(1) } }),
  placeOrder: async ({ clientOrderId, ticket }) => {
    sent.push(clientOrderId)
    const fill = simulateFill(ticket, book()[ticket.productId as 'BTC-USD'], FEE)
    return fill ? { status: 'filled', exchangeOrderId: `cb-${clientOrderId}`, fill } : { status: 'cancelled', exchangeOrderId: null, reason: 'no price' }
  },
  findOrder: async () => ({ status: 'not_found' }),
}
vi.mock('@/lib/coinbase/api', () => ({ createCoinbaseBroker: async () => coinbase }))

const { ensureAgent, runAgentTick } = await import('@/lib/trading/engine')
const { saveAgentSettings } = await import('@/lib/trading/controls')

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
/** Exit BTC, buy ETH. */
const exitAndBuy = desk({ 'BTC-USD': -1, 'ETH-USD': 1 })

let db: Db
beforeAll(async () => {
  db = await freshDb()
})
beforeEach(() => {
  sent.length = 0
})

/**
 * An active agent ready to trade live (Coinbase link, two-factor, acknowledgement, the plan given), at `policyCapital`
 * in `mode`. Its live book holds `liveCash` and 0.1 BTC, is funded with `bookCapital`, and its breakers measure from $8,000 plus the cash.
 */
async function owner(id: string, o: { plan: 'pilot' | 'desk'; mode: AgentMode; policyCapital: number; liveCash: string; bookCapital: string }) {
  const userId = await seedUser(db, id)
  await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId))
  await db.insert(subscriptions).values({ userId, plan: o.plan, status: 'active' })
  await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: `cb_${id}`, scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
  const agent = await ensureAgent(db, userId)
  await db.update(agents).set({ status: 'active', mode: o.mode, riskAcknowledgedAt: new Date(), riskDisclosureVersion: RISK_DISCLOSURE_VERSION, policy: defaultPolicy('conservative', o.policyCapital) }).where(eq(agents.id, agent.id))
  await db.update(ledgers).set({ cashUsd: String(o.policyCapital), capitalUsd: String(o.policyCapital), peakEquityUsd: String(o.policyCapital), dayStartEquityUsd: String(o.policyCapital) }).where(eq(ledgers.agentId, agent.id))
  const equity = dec(8000).plus(o.liveCash).toFixed()
  const today = new Date().toISOString().slice(0, 10)
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: o.liveCash, capitalUsd: o.bookCapital, peakEquityUsd: equity, dayStartEquityUsd: equity, dayStartDate: today })
  await db.insert(positions).values({ agentId: agent.id, ledger: 'live', productId: 'BTC-USD', qty: '0.1', costUsd: '8000' })
  return { userId, agentId: agent.id }
}

const settings = (capital: string, mode: AgentMode, plan = PLANS.pilot) => ({ plan, riskProfile: 'conservative' as const, capitalUsd: capital, mode, acknowledge: true })
const liveBook = async (agentId: string) => (await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live'))))[0]!
const agentRow = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!
const ordersOf = async (agentId: string) => db.select().from(orders).where(eq(orders.agentId, agentId))
const owedChecks = (o: { riskChecks: { code: string; outcome: string; message: string }[] }) => o.riskChecks.filter((c) => c.code === 'CAPITAL_OWED' && c.outcome === 'fail')
const lastSnapshot = async (agentId: string) =>
  (await db.select().from(equitySnapshots).where(and(eq(equitySnapshots.agentId, agentId), eq(equitySnapshots.ledger, 'live'))).orderBy(desc(equitySnapshots.at), desc(equitySnapshots.id)).limit(1))[0]!
const ratio = (baseline: string, equity: string) => dec(baseline).minus(equity).div(baseline).round(12).toFixed()

describe('a cut the live book cannot pay from its cash', () => {
  it('is saved after a detour through paper, and the live book stops buying but still sells', async () => {
    // Pilot (live limit $2,500). In paper, the idle live book was cut to no cash and keeps 0.1 BTC (~$8,000) on record.
    const { userId, agentId } = await owner('u_detour', { plan: 'pilot', mode: 'paper', policyCapital: 2_500, liveCash: '0', bookCapital: '8000' })

    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'auto'))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '2500' } })
    const saved = await liveBook(agentId)
    expect(dec(saved.cashUsd).eq(0)).toBe(true)
    expect(dec(saved.capitalUsd).eq(8000)).toBe(true)

    const run = await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    expect(run.outcome).toBe('ok')
    const placed = await ordersOf(agentId)
    const exit = placed.find((o) => o.side === 'SELL')!
    expect(exit).toMatchObject({ productId: 'BTC-USD', status: 'filled' })
    expect(sent).toEqual([exit.clientOrderId])
    const buys = placed.filter((o) => o.side === 'BUY')
    expect(buys.length).toBeGreaterThan(0)
    for (const o of buys) {
      expect(o.status).toBe('rejected')
      expect(o.riskChecks.filter((c) => c.outcome === 'fail')).toEqual([{ code: 'CAPITAL_OWED', outcome: 'fail', message: CAPITAL_OWED_MESSAGE }])
    }
    // Said once for the run, as the plan's own buying gate is.
    const told = (await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.action, 'agent.buying.off')))).map((e) => e.summary)
    expect(told).toEqual([`${CAPITAL_OWED_MESSAGE} 1 buy was not placed on this run. The agent can still sell what it holds.`])
  })
})

describe('settling what a book owes', () => {
  it('moves what the cash allows out of the book at the next mark, without tripping a breaker', async () => {
    const { agentId } = await owner('u_settle', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '0', bookCapital: '8000' })
    // The first run sells the BTC; with no cash at its mark, nothing was settled.
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    const sold = await liveBook(agentId)
    expect(dec(sold.capitalUsd).eq(8000)).toBe(true)
    const cash = dec(sold.cashUsd)
    expect(cash.gt(5500)).toBe(true)
    // What the breakers would measure at the next mark, before anything is settled: the same day, the peak the first run kept.
    const peak = sold.peakEquityUsd
    const dayStart = sold.dayStartEquityUsd

    // The next mark pays the $5,500 the book owes, all of which the cash covers.
    const next = await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(next.outcome).not.toBe('halted')
    expect((await agentRow(agentId)).status).toBe('active')
    const settled = await liveBook(agentId)
    expect(dec(settled.cashUsd).eq(cash.minus(5500))).toBe(true)
    expect(dec(settled.capitalUsd).eq(2500)).toBe(true)
    const mark = await lastSnapshot(agentId)
    expect(dec(mark.equityUsd).eq(cash.minus(5500))).toBe(true)
    expect(dec(mark.cashUsd).eq(cash.minus(5500))).toBe(true)
    // The drawdown and the day's loss are where they were.
    expect(ratio(settled.peakEquityUsd, mark.equityUsd)).toBe(ratio(peak, cash.toFixed()))
    expect(ratio(settled.dayStartEquityUsd, mark.equityUsd)).toBe(ratio(dayStart, cash.toFixed()))

    // Nothing is owed any more, so the agent buys again.
    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    const ethBuys = (await ordersOf(agentId)).filter((o) => o.side === 'BUY' && o.status === 'filled')
    expect(ethBuys).toHaveLength(1)
  })

  it('pays only what the cash allows and keeps the rest owed', async () => {
    // $1,000 of cash against $5,500 owed: the mark pays $1,000, and buys stay off.
    const { agentId } = await owner('u_settle_part', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '8000' })
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    expect(dec((await lastSnapshot(agentId)).cashUsd).eq(0)).toBe(true)
    expect(dec((await liveBook(agentId)).capitalUsd).eq(7000)).toBe(true)
    expect((await agentRow(agentId)).status).toBe('active')
    const placed = await ordersOf(agentId)
    const buys = placed.filter((o) => o.side === 'BUY')
    expect(buys.length).toBeGreaterThan(0)
    for (const o of buys) expect(owedChecks(o)).toHaveLength(1)
    expect(sent).toEqual([placed.find((o) => o.side === 'SELL')!.clientOrderId])
  })
})

describe('a direct cut in a live mode', () => {
  it('is saved with the live book invested, takes what the cash allows, and buys stay off until it is settled', async () => {
    // Desk plan, automatic, $10,000 of capital: $2,000 of cash and 0.1 BTC.
    const { userId, agentId } = await owner('u_cut', { plan: 'desk', mode: 'auto', policyCapital: 10_000, liveCash: '2000', bookCapital: '10000' })
    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'auto', PLANS.desk))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '2500' } })
    const cut = await liveBook(agentId)
    expect(dec(cut.cashUsd).eq(0)).toBe(true)
    expect(dec(cut.capitalUsd).eq(8000)).toBe(true)

    // The sale goes out; the buy is refused, because what the sale raises is settled only at the next mark.
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    const placed = await ordersOf(agentId)
    expect(placed.find((o) => o.side === 'SELL')).toMatchObject({ status: 'filled' })
    const buys = placed.filter((o) => o.side === 'BUY')
    expect(buys.length).toBeGreaterThan(0)
    for (const o of buys) {
      expect(o.status).toBe('rejected')
      expect(owedChecks(o)).toHaveLength(1)
    }
  })
})

describe('raising capital while a book still owes', () => {
  it('clears what is owed at once when the capital goes back to what the book holds', async () => {
    // $1,000 of cash and 0.1 BTC, funded with $9,000, at a capital of $2,500: $6,500 owed.
    const { userId, agentId } = await owner('u_raise_back', { plan: 'desk', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '9000' })
    expect(await saveAgentSettings(db, userId, agentId, settings('9000', 'auto', PLANS.desk))).toBe('saved')
    const raised = await liveBook(agentId)
    expect(dec(raised.cashUsd).eq(1000)).toBe(true)
    expect(dec(raised.capitalUsd).eq(9000)).toBe(true)

    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    // Nothing was settled at the mark, and the ETH buy went out.
    expect(dec((await lastSnapshot(agentId)).cashUsd).eq(1000)).toBe(true)
    expect(dec((await liveBook(agentId)).capitalUsd).eq(9000)).toBe(true)
    const buys = (await ordersOf(agentId)).filter((o) => o.side === 'BUY')
    expect(buys.some((o) => o.productId === 'ETH-USD' && o.status === 'filled')).toBe(true)
    for (const o of buys) expect(owedChecks(o)).toEqual([])
  })

  it('adds the whole raise when the capital goes above what the book holds', async () => {
    const { userId, agentId } = await owner('u_raise_above', { plan: 'desk', mode: 'auto', policyCapital: 2_500, liveCash: '0', bookCapital: '8000' })
    expect(await saveAgentSettings(db, userId, agentId, settings('9000', 'auto', PLANS.desk))).toBe('saved')
    const raised = await liveBook(agentId)
    expect(dec(raised.cashUsd).eq(1000)).toBe(true)
    expect(dec(raised.capitalUsd).eq(9000)).toBe(true)

    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    expect(dec((await lastSnapshot(agentId)).cashUsd).eq(1000)).toBe(true)
    const buys = (await ordersOf(agentId)).filter((o) => o.side === 'BUY')
    expect(buys.some((o) => o.productId === 'ETH-USD' && o.status === 'filled')).toBe(true)
  })
})
