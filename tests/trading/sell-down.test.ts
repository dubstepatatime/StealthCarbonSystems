/**
 * A book that holds more capital than the owner set gives the difference back from its sales: a save never
 * refuses a cut, the book buys nothing while it owes, its sells still go out, and each mark settles what the
 * cash allows without tripping a circuit breaker.
 */
import { and, desc, eq, sql } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLANS } from '@/lib/billing/plans'
import type { Db } from '@/lib/db/client'
import { agents, auditEvents, coinbaseConnections, equitySnapshots, ledgers, orders, positions, subscriptions, user } from '@/lib/db/schema'
import { simulateFill, type Broker } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { RISK_DISCLOSURE_VERSION } from '@/lib/trading/disclosure'
import { defaultPolicy } from '@/lib/trading/limits'
import { dec, usd } from '@/lib/trading/money'
import { CAPITAL_OWED_MESSAGE } from '@/lib/trading/risk'
import type { AgentMode } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

/** Products the fake exchange has no quote for, as when Coinbase leaves one out of its answer. */
let unquoted: string[] = []
/** The BTC mid price the fake exchange quotes. $80,000 unless a test moves it, so 0.1 BTC is worth $8,000. */
let btcMid = 80_000
const book = () => ({ 'BTC-USD': quote(btcMid - 10, btcMid + 10, { asOf: new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: new Date() }) })
const quoted = () => Object.fromEntries(Object.entries(book()).filter(([id]) => !unquoted.includes(id)))
const FEE = dec('0.006')
const sent: string[] = []
const coinbase: Broker = {
  ledger: 'live',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => quoted(),
  getFeeRate: async () => FEE,
  getAvailable: async () => ({ usd: dec(100_000), base: { 'BTC-USD': dec(1), 'ETH-USD': dec(10) } }),
  placeOrder: async ({ clientOrderId, ticket }) => {
    sent.push(clientOrderId)
    const fill = simulateFill(ticket, book()[ticket.productId as 'BTC-USD'], FEE)
    return fill ? { status: 'filled', exchangeOrderId: `cb-${clientOrderId}`, fill } : { status: 'cancelled', exchangeOrderId: null, reason: 'no price' }
  },
  findOrder: async () => ({ status: 'not_found' }),
}
vi.mock('@/lib/coinbase/api', () => ({ createCoinbaseBroker: async () => coinbase }))

const { decideOrder, ensureAgent, runAgentTick } = await import('@/lib/trading/engine')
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
  unquoted = []
  btcMid = 80_000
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
/** Record an earlier mark of the live book, an hour ago, as a run would have. */
const markedAt = (agentId: string, equityUsd: string, cashUsd: string) => db.insert(equitySnapshots).values({ agentId, ledger: 'live', at: new Date(Date.now() - 3_600_000), equityUsd, cashUsd })
const buysOf = async (agentId: string) => (await ordersOf(agentId)).filter((o) => o.side === 'BUY')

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

    // The sale's fees left the book worth a little under $8,000, so it owes what it holds above the $2,500
    // setting, a little under $5,500; the rest is written off. The next mark pays it all from the cash.
    expect(cash.lt(8000)).toBe(true)
    const next = await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(next.outcome).not.toBe('halted')
    expect((await agentRow(agentId)).status).toBe('active')
    const settled = await liveBook(agentId)
    expect(dec(settled.cashUsd).eq(2500)).toBe(true)
    expect(dec(settled.capitalUsd).eq(2500)).toBe(true)
    const mark = await lastSnapshot(agentId)
    expect(dec(mark.equityUsd).eq(2500)).toBe(true)
    expect(dec(mark.cashUsd).eq(2500)).toBe(true)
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
    // Its last mark found it worth the $10,000 it is funded with.
    await markedAt(agentId, '10000', '2000')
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

describe('a book that lost money against its funding', () => {
  it("keeps its funding record while it holds BTC, sells down, and buys again once it holds the setting (the reviewer's example)", async () => {
    // Funded with $20,000, now $0 of cash and 0.1 BTC (~$8,000), cut to $2,500 on Pilot: $17,500 above the setting, but only ~$5,500 can ever come back.
    const { agentId } = await owner('u_lost_funding', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '0', bookCapital: '20000' })

    // The first mark writes nothing off: the loss is not realised while the book holds BTC. With no cash it pays nothing; it sells and buys nothing.
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    const sold = await liveBook(agentId)
    expect(dec(sold.capitalUsd).eq(20000)).toBe(true)
    expect((await ordersOf(agentId)).find((o) => o.side === 'SELL')).toMatchObject({ status: 'filled' })
    const refused = await buysOf(agentId)
    expect(refused.length).toBeGreaterThan(0)
    for (const o of refused) expect(owedChecks(o)).toHaveLength(1)
    expect(dec(sold.cashUsd).gt(2500)).toBe(true)

    // The next mark pays all of what the book holds above the setting. It is all cash now, so the rest of the loss is realised and written off.
    const next = await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(next.outcome).not.toBe('halted')
    const settled = await liveBook(agentId)
    expect(dec(settled.capitalUsd).eq(2500)).toBe(true)
    expect(dec(settled.cashUsd).eq(2500)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(2500)).toBe(true)

    // Nothing is owed, so it buys again.
    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    expect((await agentRow(agentId)).status).toBe('active')
    expect((await ordersOf(agentId)).filter((o) => o.side === 'BUY' && o.status === 'filled')).toHaveLength(1)
  })

  it('owes nothing while the book is worth the setting or less, buys at that mark, and keeps its funding record', async () => {
    // Funded with $8,000 at a setting of $2,500, but now worth $1,800: $1,000 of cash and 0.01 BTC (~$800).
    const { agentId } = await owner('u_worth_less', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '8000' })
    await db.update(positions).set({ qty: '0.01', costUsd: '800' }).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live')))
    // The breakers were rebased at this value, so the fall itself does not halt the agent here.
    await db.update(ledgers).set({ peakEquityUsd: '1800', dayStartEquityUsd: '1800' }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))

    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    // It still holds BTC, so the loss is not written off.
    expect(dec((await liveBook(agentId)).capitalUsd).eq(8000)).toBe(true)
    // Nothing was paid out of the cash at the mark.
    const [mark] = await db.select().from(equitySnapshots).where(and(eq(equitySnapshots.agentId, agentId), eq(equitySnapshots.ledger, 'live')))
    expect(dec(mark!.cashUsd).eq(1000)).toBe(true)
    const buys = await buysOf(agentId)
    expect(buys.some((o) => o.productId === 'ETH-USD' && o.status === 'filled')).toBe(true)
    for (const o of buys) expect(owedChecks(o)).toEqual([])
  })

  it('owes again, and stops buying, when prices recover after a dip to the setting or below, and pays once the recovery holds at the next mark', async () => {
    // Funded with $8,000 at a setting of $2,500: $2,100 of cash and 0.05 BTC. Proposals only, so the book does not move between marks.
    const { agentId } = await owner('u_dip_recover', { plan: 'pilot', mode: 'approval', policyCapital: 2_500, liveCash: '2100', bookCapital: '8000' })
    await db.update(positions).set({ qty: '0.05', costUsd: '4000' }).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live')))
    // BTC at $7,000: the book is worth $2,450, below the setting. The breakers were rebased at this value.
    btcMid = 7_000
    await db.update(ledgers).set({ peakEquityUsd: '2450', dayStartEquityUsd: '2450' }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    const dipped = await liveBook(agentId)
    expect(dec(dipped.capitalUsd).eq(8000)).toBe(true)
    expect(dec(dipped.cashUsd).eq(2100)).toBe(true)
    const atDip = await buysOf(agentId)
    expect(atDip.length).toBeGreaterThan(0)
    for (const o of atDip) {
      expect(o.status).toBe('awaiting_approval')
      expect(owedChecks(o)).toEqual([])
    }

    // BTC back at $80,000: the book is worth $6,100 and holds $3,600 above the setting, so buys stop at once. The
    // last mark found it worth $2,450, so this mark pays nothing: one quote alone never moves the cash.
    btcMid = 80_000
    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    const recovered = await liveBook(agentId)
    expect(dec(recovered.cashUsd).eq(2100)).toBe(true)
    expect(dec(recovered.capitalUsd).eq(8000)).toBe(true)
    const afterRecovery = (await buysOf(agentId)).filter((o) => !atDip.some((d) => d.id === o.id))
    expect(afterRecovery.length).toBeGreaterThan(0)
    for (const o of afterRecovery) {
      expect(o.status).toBe('rejected')
      expect(owedChecks(o)).toHaveLength(1)
    }

    // The price holds for a second mark, so the move is real: the mark pays the $2,100 of cash, and $1,500 is still owed.
    const seen = (await buysOf(agentId)).map((o) => o.id)
    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    const held = await liveBook(agentId)
    expect(dec(held.cashUsd).eq(0)).toBe(true)
    expect(dec(held.capitalUsd).eq(5900)).toBe(true)
    const afterHold = (await buysOf(agentId)).filter((o) => !seen.includes(o.id))
    expect(afterHold.length).toBeGreaterThan(0)
    for (const o of afterHold) {
      expect(o.status).toBe('rejected')
      expect(owedChecks(o)).toHaveLength(1)
    }
  })

  it('writes the loss off once the rest is sold, though a remainder worth less than the minimum order is left', async () => {
    // Funded with $8,000 at a setting of $2,500. The BTC was sold but for 0.00001 BTC (~$0.80, under the $1 minimum
    // order), leaving $7,950 of cash. The breakers measure from this value.
    const { agentId } = await owner('u_dust', { plan: 'pilot', mode: 'approval', policyCapital: 2_500, liveCash: '7950', bookCapital: '8000' })
    await db.update(positions).set({ qty: '0.00001', costUsd: '0.8' }).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live')))
    await db.update(ledgers).set({ peakEquityUsd: '7950.8', dayStartEquityUsd: '7950.8' }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))

    // The remainder can never be sold, so the book holds no position: it pays what it holds above the setting and the rest of the loss is written off.
    await runAgentTick(db, agentId, desk({}), 'scheduled')
    const settled = await liveBook(agentId)
    expect(dec(settled.capitalUsd).eq(2500)).toBe(true)
    expect(dec(settled.cashUsd).lt(2500)).toBe(true)
    expect(dec(settled.cashUsd).gt(2499)).toBe(true)
  })
})

describe('a mark-to-market move', () => {
  it('never lowers the funding record: after a dip and a recovery the book returns everything above the setting before it buys (R4-1)', async () => {
    // Funded with $20,000, $0 of cash and 0.1 BTC, at a setting of $2,500. Proposals only, so each run is a mark.
    const { agentId, userId } = await owner('u_ratchet', { plan: 'pilot', mode: 'approval', policyCapital: 2_500, liveCash: '0', bookCapital: '20000' })
    const funding = async () => dec((await liveBook(agentId)).capitalUsd).toFixed()

    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    expect(await funding()).toBe('20000')
    // A 1.5% dip, inside the 2% daily loss limit.
    btcMid = 78_800
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    expect((await agentRow(agentId)).status).toBe('active')
    expect(await funding()).toBe('20000')
    btcMid = 80_000
    const before = (await ordersOf(agentId)).map((o) => o.id)
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    expect(await funding()).toBe('20000')
    const proposed = (await ordersOf(agentId)).filter((o) => !before.includes(o.id))
    for (const o of proposed.filter((p) => p.side === 'BUY')) expect(owedChecks(o)).toHaveLength(1)

    // The owner approves the exit; the approval's mark pays nothing (no cash yet), and the sale fills.
    const exit = proposed.find((o) => o.productId === 'BTC-USD' && o.side === 'SELL' && o.status === 'awaiting_approval')!
    expect((await decideOrder(db, userId, exit.id, true)).code).toBe('filled')
    expect(await funding()).toBe('20000')
    expect(dec((await liveBook(agentId)).cashUsd).gt(7900)).toBe(true)

    // The next mark returns everything above the setting, and only then does the agent buy.
    const settledBefore = (await ordersOf(agentId)).map((o) => o.id)
    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    const mark = await lastSnapshot(agentId)
    expect(dec(mark.cashUsd).eq(2500)).toBe(true)
    expect(dec(mark.equityUsd).eq(2500)).toBe(true)
    expect(await funding()).toBe('2500')
    const buys = (await buysOf(agentId)).filter((o) => !settledBefore.includes(o.id))
    expect(buys.length).toBeGreaterThan(0)
    for (const o of buys) {
      expect(o.status).toBe('awaiting_approval')
      expect(owedChecks(o)).toEqual([])
    }
  })

  it('with a deflated quote does not change the funding record, and the book owes again at the true price', async () => {
    // Funded with $8,000, $0 of cash and 0.1 BTC, at a setting of $2,500; resumed, so the breakers start from this mark.
    const { agentId } = await owner('u_bad_quote', { plan: 'pilot', mode: 'approval', policyCapital: 2_500, liveCash: '0', bookCapital: '8000' })
    await db.update(ledgers).set({ rebaseBreakers: true }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
    // One bad quote: BTC at $20,000, so the book reads $2,000, below the setting.
    btcMid = 20_000
    await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(dec((await liveBook(agentId)).capitalUsd).eq(8000)).toBe(true)

    btcMid = 80_000
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    expect(dec((await liveBook(agentId)).capitalUsd).eq(8000)).toBe(true)
    const buys = (await buysOf(agentId)).filter((o) => o.status !== 'expired')
    expect(buys.length).toBeGreaterThan(0)
    for (const o of buys) {
      expect(o.status).toBe('rejected')
      expect(owedChecks(o)).toHaveLength(1)
    }
  })

  it('with an inflated quote pays only what the last mark says the book holds above the setting (R5-1)', async () => {
    // Funded with $8,000 at a setting of $2,500: $2,000 of cash and 0.0125 BTC (~$1,000). Its last mark found it
    // worth $3,000, so it truly owes $500. Proposals only, so the book does not move between marks.
    const { agentId } = await owner('u_spike', { plan: 'pilot', mode: 'approval', policyCapital: 2_500, liveCash: '2000', bookCapital: '8000' })
    await db.update(positions).set({ qty: '0.0125', costUsd: '1000' }).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live')))
    await db.update(ledgers).set({ peakEquityUsd: '3000', dayStartEquityUsd: '3000' }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
    await markedAt(agentId, '3000', '2000')

    // One bad quote: BTC at $800,000, so the book reads $12,000. The spike adds nothing to the payment: the mark pays the $500.
    btcMid = 800_000
    await runAgentTick(db, agentId, desk({}), 'scheduled')
    const spiked = await liveBook(agentId)
    expect(dec(spiked.cashUsd).eq(1500)).toBe(true)
    expect(dec(spiked.capitalUsd).eq(7500)).toBe(true)

    // At the true price the book is worth the $2,500 setting, and nothing more is paid.
    btcMid = 80_000
    await runAgentTick(db, agentId, desk({}), 'scheduled')
    const after = await liveBook(agentId)
    expect(dec(after.cashUsd).eq(1500)).toBe(true)
    expect(dec(after.capitalUsd).eq(7500)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(2500)).toBe(true)
  })

  it('with a deflated quote does not unlock buys while the last mark found the book above the setting', async () => {
    // Funded with $8,000, $0 of cash and 0.1 BTC, at a setting of $2,500; its last mark found it worth $8,000.
    // Resumed, so the breakers start from this mark.
    const { agentId } = await owner('u_dip_quote', { plan: 'pilot', mode: 'approval', policyCapital: 2_500, liveCash: '0', bookCapital: '8000' })
    await db.update(ledgers).set({ rebaseBreakers: true }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
    await markedAt(agentId, '8000', '0')

    // One bad quote: BTC at $20,000, so the book reads $2,000, below the setting. Buys stay off at this mark.
    btcMid = 20_000
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    const buys = await buysOf(agentId)
    expect(buys.length).toBeGreaterThan(0)
    for (const o of buys) {
      expect(o.status).toBe('rejected')
      expect(owedChecks(o)).toHaveLength(1)
    }
    expect(dec((await liveBook(agentId)).capitalUsd).eq(8000)).toBe(true)
  })
})

describe('raising the setting while a book still owes', () => {
  it('takes from the cash at most what the book owes at the new setting, and a raise above the funding adds the difference', async () => {
    // Funded with $9,000 at a setting of $2,500: $1,000 of cash and 0.1 BTC, last marked at $7,500.
    const { userId, agentId } = await owner('u_raise_owing', { plan: 'desk', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '9000' })
    await markedAt(agentId, '7500', '1000')

    // At $7,000 the book owes only the $500 it holds above it, not the $2,000 of funding above it.
    expect(await saveAgentSettings(db, userId, agentId, settings('7000', 'auto', PLANS.desk))).toBe('saved')
    const raised = await liveBook(agentId)
    expect(dec(raised.cashUsd).eq(500)).toBe(true)
    expect(dec(raised.capitalUsd).eq(8500)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(7000)).toBe(true)

    // Above the funding, the whole difference is added.
    expect(await saveAgentSettings(db, userId, agentId, settings('10000', 'auto', PLANS.desk))).toBe('saved')
    const above = await liveBook(agentId)
    expect(dec(above.cashUsd).eq(2000)).toBe(true)
    expect(dec(above.capitalUsd).eq(10000)).toBe(true)
  })
})

describe('a mark with a holding that has no price', () => {
  it('settles nothing, writes nothing off, and keeps buys off', async () => {
    // $1,000 of cash and 0.1 BTC (~$8,000), funded with $8,000 at a setting of $2,500; Coinbase gives no BTC quote,
    // so the equity found is the cash alone. The last mark lacked the quote too, so the breakers measure from that.
    const { agentId } = await owner('u_unpriced', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '8000' })
    await db.update(ledgers).set({ peakEquityUsd: '1000', dayStartEquityUsd: '1000' }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
    const before = await liveBook(agentId)
    unquoted = ['BTC-USD']

    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    const after = await liveBook(agentId)
    expect(dec(after.cashUsd).eq(1000)).toBe(true)
    expect(dec(after.capitalUsd).eq(8000)).toBe(true)
    expect(dec(after.peakEquityUsd).eq(before.peakEquityUsd)).toBe(true)
    expect(dec(after.dayStartEquityUsd).eq(before.dayStartEquityUsd)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).cashUsd).eq(1000)).toBe(true)
    const buys = (await ordersOf(agentId)).filter((o) => o.side === 'BUY')
    expect(buys.length).toBeGreaterThan(0)
    for (const o of buys) {
      expect(o.status).toBe('rejected')
      expect(owedChecks(o)).toHaveLength(1)
    }
    expect(sent).toEqual([])
  })
})

describe('a mark whose snapshot cannot be written', () => {
  it('leaves the ledger as it was: no payment is kept without its snapshot', async () => {
    const { agentId } = await owner('u_snapshot_fails', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '8000' })
    const before = await liveBook(agentId)
    // The database refuses this agent's next equity snapshot.
    await db.execute(
      sql.raw(`CREATE FUNCTION refuse_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.agent_id = '${agentId}' THEN RAISE EXCEPTION 'snapshot refused'; END IF;
          RETURN NEW;
        END $$`),
    )
    await db.execute(sql.raw('CREATE TRIGGER refuse_snapshot BEFORE INSERT ON equity_snapshots FOR EACH ROW EXECUTE FUNCTION refuse_snapshot()'))
    const run = await runAgentTick(db, agentId, desk({}), 'scheduled').finally(() => db.execute(sql.raw('DROP TRIGGER refuse_snapshot ON equity_snapshots')))
    expect(run.outcome).toBe('error')
    const after = await liveBook(agentId)
    expect(dec(after.cashUsd).eq(before.cashUsd)).toBe(true)
    expect(dec(after.capitalUsd).eq(before.capitalUsd)).toBe(true)
    expect(after.peakEquityUsd).toBe(before.peakEquityUsd)

    // The next mark settles it, with its snapshot.
    await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(dec((await lastSnapshot(agentId)).cashUsd).eq(0)).toBe(true)
  })
})

describe('the rebase after a resume', () => {
  it('reports the equity the baselines were set to after the payment, and what was paid', async () => {
    // $1,000 of cash and 0.1 BTC (~$9,000), owing $5,500, resumed after a halt.
    const { agentId, userId } = await owner('u_rebase_paid', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '8000' })
    await db.update(ledgers).set({ rebaseBreakers: true }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))

    await runAgentTick(db, agentId, desk({}), 'scheduled')
    // The mark paid the $1,000 of cash and set both baselines to the $8,000 left (a sale may follow it in the run).
    const mark = await lastSnapshot(agentId)
    expect(dec(mark.cashUsd).eq(0)).toBe(true)
    const rebased = await liveBook(agentId)
    expect(dec(rebased.peakEquityUsd).eq(rebased.dayStartEquityUsd)).toBe(true)
    const baseline = usd(dec(rebased.peakEquityUsd))
    expect(baseline).toBe('8000.00')
    expect(baseline).toBe(usd(dec(mark.equityUsd)))
    const entries = await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.action, 'agent.breakers.rebased')))
    expect(entries).toHaveLength(1)
    expect(entries[0]!.summary).toBe(`Circuit breakers rebased after your resume: the live book's peak and day-start equity now start from $${baseline}.`)
    expect(entries[0]!.metadata).toMatchObject({ ledger: 'live', equityUsd: baseline, paidUsd: '1000.00' })
  })
})

describe('a sale after a mark that settled', () => {
  /** What a filled sale added to the cash. */
  const proceeds = (o: { filledQuoteUsd: string | null; feeUsd: string | null }) => dec(o.filledQuoteUsd!).minus(o.feeUsd!)

  it('is booked onto the cash left after settling, in a run', async () => {
    // $1,000 of cash, all paid at the mark; then the BTC is sold.
    const { agentId } = await owner('u_run_after_mark', { plan: 'pilot', mode: 'auto', policyCapital: 2_500, liveCash: '1000', bookCapital: '8000' })
    await runAgentTick(db, agentId, exitAndBuy, 'scheduled')
    const mark = await lastSnapshot(agentId)
    expect(dec(mark.cashUsd).eq(0)).toBe(true)
    const sale = (await ordersOf(agentId)).find((o) => o.side === 'SELL')!
    expect(sale.status).toBe('filled')
    expect(dec((await liveBook(agentId)).cashUsd).eq(dec(mark.cashUsd).plus(proceeds(sale)))).toBe(true)
  })

  it('is booked onto the cash left after settling, in an approval', async () => {
    // 0.1 BTC and 1 ETH, no cash, owing what it holds above $2,500. Both exits are proposed.
    const { agentId, userId } = await owner('u_approve_after_mark', { plan: 'pilot', mode: 'approval', policyCapital: 2_500, liveCash: '0', bookCapital: '9700' })
    await db.insert(positions).values({ agentId, ledger: 'live', productId: 'ETH-USD', qty: '1', costUsd: '1700' })
    await runAgentTick(db, agentId, desk({ 'BTC-USD': -1, 'ETH-USD': -1 }), 'scheduled')
    const proposals = (await ordersOf(agentId)).filter((o) => o.status === 'awaiting_approval')
    const btc = proposals.find((o) => o.productId === 'BTC-USD' && o.side === 'SELL')!
    const eth = proposals.find((o) => o.productId === 'ETH-USD' && o.side === 'SELL')!

    // The BTC sale brings in cash; the mark of the next approval pays from it, then the ETH sale is booked.
    expect((await decideOrder(db, userId, btc.id, true)).code).toBe('filled')
    const before = await liveBook(agentId)
    expect((await decideOrder(db, userId, eth.id, true)).code).toBe('filled')
    const mark = await lastSnapshot(agentId)
    expect(dec(mark.cashUsd).lt(before.cashUsd)).toBe(true)
    const sale = (await ordersOf(agentId)).find((o) => o.id === eth.id)!
    expect(dec((await liveBook(agentId)).cashUsd).eq(dec(mark.cashUsd).plus(proceeds(sale)))).toBe(true)
  })
})
