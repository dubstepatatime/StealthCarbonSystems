/**
 * Capital is a ceiling on the money at work. Orders and targets are sized from the lower of the book's equity
 * and the capital setting, so a book holding more than the setting (after a cut, a downgrade or gains) trims to
 * targets sized from the setting and keeps the rest as cash. A cut takes from each book's cash as far as the cash
 * allows; a raise adds what brings the book up to the new setting, never more than the raise. A save is never
 * refused for capital in use. The circuit breakers keep measuring
 * the book's true equity.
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
import { dec } from '@/lib/trading/money'
import type { AgentMode } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

/** The BTC mid price the fake exchange quotes. $80,000 unless a test moves it, so 0.1 BTC is worth $8,000. */
let btcMid = 80_000
const ETH_MID = 1_700
/** Whether the fake exchange quotes ETH. Always, unless a test drops the quote. */
let ethQuoted = true
const book = () => ({ 'BTC-USD': quote(btcMid - 10, btcMid + 10, { asOf: new Date() }), ...(ethQuoted && { 'ETH-USD': quote(ETH_MID - 1, ETH_MID + 1, { asOf: new Date() }) }) })
const FEE = dec('0.006')
const sent: { clientOrderId: string; side: string; productId: string }[] = []
const coinbase: Broker = {
  ledger: 'live',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => book(),
  getFeeRate: async () => FEE,
  getAvailable: async () => ({ usd: dec(100_000), base: { 'BTC-USD': dec(1), 'ETH-USD': dec(10) } }),
  placeOrder: async ({ clientOrderId, ticket }) => {
    sent.push({ clientOrderId, side: ticket.side, productId: ticket.productId })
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

let db: Db
beforeAll(async () => {
  db = await freshDb()
})
beforeEach(() => {
  sent.length = 0
  btcMid = 80_000
  ethQuoted = true
})

const today = () => new Date().toISOString().slice(0, 10)

/**
 * An active agent ready to trade live (Coinbase link, two-factor, acknowledgement, the plan given), conservative
 * at `capital` in `mode`: 15% per position, 30% exposure in all. Its paper book holds the capital in cash. Its
 * live book holds `cash` and the holdings given, and its breakers measure from `baseline` (the book's equity at
 * the true prices unless given).
 */
async function owner(id: string, o: { plan: 'pilot' | 'desk'; mode: AgentMode; capital: number; cash: string; btc?: string; eth?: string; peak?: string; dayStart?: string }) {
  const userId = await seedUser(db, id)
  await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId))
  await db.insert(subscriptions).values({ userId, plan: o.plan, status: 'active' })
  await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: `cb_${id}`, scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
  const agent = await ensureAgent(db, userId)
  const capital = String(o.capital)
  await db.update(agents).set({ status: 'active', mode: o.mode, riskAcknowledgedAt: new Date(), riskDisclosureVersion: RISK_DISCLOSURE_VERSION, policy: defaultPolicy('conservative', o.capital) }).where(eq(agents.id, agent.id))
  await db.update(ledgers).set({ cashUsd: capital, peakEquityUsd: capital, dayStartEquityUsd: capital }).where(eq(ledgers.agentId, agent.id))
  const equity = dec(o.cash)
    .plus(dec(o.btc ?? 0).times(80_000))
    .plus(dec(o.eth ?? 0).times(ETH_MID))
    .toFixed()
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: o.cash, peakEquityUsd: o.peak ?? equity, dayStartEquityUsd: o.dayStart ?? equity, dayStartDate: today() })
  if (o.btc) await db.insert(positions).values({ agentId: agent.id, ledger: 'live', productId: 'BTC-USD', qty: o.btc, costUsd: dec(o.btc).times(80_000).toFixed() })
  if (o.eth) await db.insert(positions).values({ agentId: agent.id, ledger: 'live', productId: 'ETH-USD', qty: o.eth, costUsd: dec(o.eth).times(ETH_MID).toFixed() })
  return { userId, agentId: agent.id }
}

const settings = (capital: string, mode: AgentMode, plan = PLANS.pilot) => ({ plan, riskProfile: 'conservative' as const, capitalUsd: capital, mode, acknowledge: true })
const liveBook = async (agentId: string) => (await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live'))))[0]!
const paperBook = async (agentId: string) => (await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'paper'))))[0]!
const agentRow = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!
const ordersOf = async (agentId: string) => db.select().from(orders).where(eq(orders.agentId, agentId))
const lastSnapshot = async (agentId: string) =>
  (await db.select().from(equitySnapshots).where(and(eq(equitySnapshots.agentId, agentId), eq(equitySnapshots.ledger, 'live'))).orderBy(desc(equitySnapshots.at), desc(equitySnapshots.id)).limit(1))[0]!
/** What the live book holds of a product, valued at the true mid price. */
const heldUsd = async (agentId: string, productId: 'BTC-USD' | 'ETH-USD') => {
  const [row] = await db.select().from(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live'), eq(positions.productId, productId)))
  return row ? dec(row.qty).times(productId === 'BTC-USD' ? 80_000 : ETH_MID) : dec(0)
}
/** Record an earlier mark of the live book, an hour ago, as a run would have. */
const markedAt = (agentId: string, equityUsd: string, cashUsd: string) => db.insert(equitySnapshots).values({ agentId, ledger: 'live', at: new Date(Date.now() - 3_600_000), equityUsd, cashUsd })
const ratio = (baseline: string, equity: string) => dec(baseline).minus(equity).div(baseline).round(12).toFixed()

describe('a live book holding more than the capital after a detour through paper (eng-1)', () => {
  it('is saved going live at the plan limit, places no buy, and sells BTC down toward a target sized from the capital', async () => {
    // Pilot (live limit $2,500), in paper at $2,500. The idle live book has no cash and 0.1 BTC (~$8,000).
    const { userId, agentId } = await owner('u_detour', { plan: 'pilot', mode: 'paper', capital: 2_500, cash: '0', btc: '0.1' })

    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'auto'))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '2500' } })
    expect(dec((await liveBook(agentId)).cashUsd).eq(0)).toBe(true)

    // The desk still likes BTC: its target is 15% of the $2,500 capital, $375, not 15% of the $8,000 the book is worth.
    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(run.outcome).toBe('ok')
    expect((await ordersOf(agentId)).filter((o) => o.side === 'BUY')).toEqual([])
    expect(sent.map((s) => `${s.side} ${s.productId}`)).toEqual(['SELL BTC-USD'])
    const left = await heldUsd(agentId, 'BTC-USD')
    expect(left.gte(374)).toBe(true)
    expect(left.lte(375)).toBe(true)
    // What was sold stays in the book as cash.
    expect(dec((await liveBook(agentId)).cashUsd).gt(7500)).toBe(true)
  })
})

describe('a book whose equity rose above the capital', () => {
  it('is sized from the capital: it trims to the targets and buys nothing beyond them', async () => {
    // $2,500 of capital. $1,000 of cash, 0.025 BTC now worth $2,000 and 0.1 ETH ($170): $3,170, gains included.
    const { agentId } = await owner('u_gains', { plan: 'pilot', mode: 'auto', capital: 2_500, cash: '1000', btc: '0.025', eth: '0.1' })

    await runAgentTick(db, agentId, desk({ 'BTC-USD': 1, 'ETH-USD': 1 }), 'scheduled')
    // Each target is 15% of $2,500: $375. BTC is trimmed to it, ETH is bought up to it and no further.
    const btc = await heldUsd(agentId, 'BTC-USD')
    expect(btc.gte(374)).toBe(true)
    expect(btc.lte(375)).toBe(true)
    const eth = await heldUsd(agentId, 'ETH-USD')
    expect(eth.gt(170)).toBe(true)
    expect(eth.lte(375)).toBe(true)
    expect(sent.map((s) => `${s.side} ${s.productId}`)).toEqual(['SELL BTC-USD', 'BUY ETH-USD'])
    // The rest stays as cash: the gains are not reinvested.
    expect(dec((await liveBook(agentId)).cashUsd).gt(2300)).toBe(true)
  })
})

describe('a book that holds more than the capital on a weak signal', () => {
  it('keeps its position: the weight held is measured against the capital, not the equity', async () => {
    // $2,500 of capital. $4,680 of cash and 0.004 BTC ($320): $5,000. BTC is 12.8% of the capital, under the 15% cap,
    // so the hold band keeps it. Measured against the $5,000 equity it would be 6.4%, and about half would be sold.
    const { agentId } = await owner('u_weak', { plan: 'pilot', mode: 'auto', capital: 2_500, cash: '4680', btc: '0.004' })

    await runAgentTick(db, agentId, desk({ 'BTC-USD': 0.05 }), 'scheduled')
    expect(sent).toEqual([])
    expect(await ordersOf(agentId)).toEqual([])
    expect((await heldUsd(agentId, 'BTC-USD')).eq(320)).toBe(true)
  })
})

describe('a holding with no price', () => {
  it('turns buying off for the run, with one fixed note, and places no buy', async () => {
    // $2,500 of capital: $2,000 of cash and 0.1 ETH that the exchange no longer quotes, so it counts for nothing.
    // The breakers measure from the $2,000 the book is marked at without it, so they do not trip.
    const { userId, agentId } = await owner('u_unpriced', { plan: 'pilot', mode: 'auto', capital: 2_500, cash: '2000', eth: '0.1', peak: '2000', dayStart: '2000' })
    ethQuoted = false

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(sent).toEqual([])
    const buys = (await ordersOf(agentId)).filter((o) => o.side === 'BUY')
    expect(buys.map((o) => o.status)).toEqual(['rejected'])
    expect(buys[0]!.riskChecks!.filter((c) => c.outcome === 'fail').map((c) => c.code)).toEqual(['HOLDINGS_PRICED'])
    const told = 'Buying is off this run: a holding has no price, so the money at work cannot be measured. 1 buy was not placed on this run. The agent can still sell what it holds.'
    expect(run.summary.note).toBe(told)
    const entries = await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.action, 'agent.buying.off')))
    expect(entries.map((e) => e.summary)).toEqual([told])
  })
})

describe('one inflated quote', () => {
  it('does not raise the sizing base above the capital', async () => {
    // $2,500 of capital. $2,200 of cash, 0.0004 BTC ($32) and 0.1 ETH ($170): $2,402 at the true prices.
    const { agentId } = await owner('u_spike', { plan: 'pilot', mode: 'auto', capital: 2_500, cash: '2200', btc: '0.0004', eth: '0.1' })
    // One bad quote: BTC at $800,000, so the book reads $2,690.
    btcMid = 800_000
    await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    // ETH is bought toward 15% of the $2,500 capital, $375, not 15% of the $2,690 the quote made the book look worth.
    expect(sent.map((s) => `${s.side} ${s.productId}`)).toEqual(['BUY ETH-USD'])
    const eth = await heldUsd(agentId, 'ETH-USD')
    expect(eth.gt(300)).toBe(true)
    expect(eth.lte(375)).toBe(true)
  })
})

describe('a cut in a live mode', () => {
  it('is saved with the live book invested, takes what the cash allows, and the agent sells down and buys within the new capital', async () => {
    // Desk plan, automatic, $10,000 of capital: $2,000 of cash and 0.1 BTC, last marked at $10,000.
    const { userId, agentId } = await owner('u_cut', { plan: 'desk', mode: 'auto', capital: 10_000, cash: '2000', btc: '0.1' })
    await markedAt(agentId, '10000', '2000')
    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'auto', PLANS.desk))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '2500' } })
    // $7,500 cut, $2,000 of cash: the cash is taken and the rest is not owed. The paper book gives up the whole cut.
    const cut = await liveBook(agentId)
    expect(dec(cut.cashUsd).eq(0)).toBe(true)
    expect(dec((await paperBook(agentId)).cashUsd).eq(2500)).toBe(true)
    // A capital change is not a loss: the breakers' baselines move with the equity, and the new equity is recorded.
    expect(dec(cut.peakEquityUsd).eq(8000)).toBe(true)
    expect(dec(cut.dayStartEquityUsd).eq(8000)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(8000)).toBe(true)

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1, 'ETH-USD': 1 }), 'scheduled')
    expect(run.outcome).toBe('ok')
    expect(sent.map((s) => `${s.side} ${s.productId}`)).toEqual(['SELL BTC-USD', 'BUY ETH-USD'])
    const placed = await ordersOf(agentId)
    expect(placed.filter((o) => o.status === 'rejected')).toEqual([])
    expect((await heldUsd(agentId, 'BTC-USD')).lte(375)).toBe(true)
    expect((await heldUsd(agentId, 'ETH-USD')).lte(375)).toBe(true)
  })

  it('takes what the cash allows even when the book is worth less than the new capital', async () => {
    // $10,000 of capital, $2,000 of cash and 0.1 BTC; BTC fell, and the last mark found the book worth $6,000.
    const { userId, agentId } = await owner('u_cut_loss', { plan: 'desk', mode: 'auto', capital: 10_000, cash: '2000', btc: '0.1', peak: '6000', dayStart: '6000' })
    await markedAt(agentId, '6000', '2000')
    expect(await saveAgentSettings(db, userId, agentId, settings('5000', 'auto', PLANS.desk))).toBe('saved')
    const cut = await liveBook(agentId)
    expect(dec(cut.cashUsd).eq(0)).toBe(true)
    expect(dec(cut.peakEquityUsd).eq(4000)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(4000)).toBe(true)
  })
})

describe('a raise', () => {
  it('adds to the cash only what brings the book up to the new capital, after a cut the cash could not cover', async () => {
    // Pilot, automatic, $2,500 of capital: $100 of cash and 0.03 BTC ($2,400), last marked at $2,500.
    const { userId, agentId } = await owner('u_raise', { plan: 'pilot', mode: 'auto', capital: 2_500, cash: '100', btc: '0.03' })
    await markedAt(agentId, '2500', '100')
    // To paper at $100: the live book gives up the $100 of cash it has; the rest of the cut is not owed. It is worth $2,400.
    expect(await saveAgentSettings(db, userId, agentId, settings('100', 'paper'))).toBe('saved')
    expect(dec((await liveBook(agentId)).cashUsd).eq(0)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(2400)).toBe(true)
    expect(dec((await paperBook(agentId)).cashUsd).eq(100)).toBe(true)
    // Back to $2,500 live: $100 brings the live book up to the capital, so that is all it gets of the $2,400 raise.
    // The paper book, all cash at $100, gets the whole raise.
    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'auto'))).toBe('saved')
    const raised = await liveBook(agentId)
    expect(dec(raised.cashUsd).eq(100)).toBe(true)
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(2500)).toBe(true)
    expect(dec((await paperBook(agentId)).cashUsd).eq(2500)).toBe(true)
  })

  it('keeps the drawdown where it was', async () => {
    // $1,000 of capital, last marked at $850 against a peak of $1,000: a 15% drawdown.
    const { userId, agentId } = await owner('u_raise_dd', { plan: 'desk', mode: 'auto', capital: 1_000, cash: '850', peak: '1000', dayStart: '850' })
    await markedAt(agentId, '850', '850')
    expect(await saveAgentSettings(db, userId, agentId, settings('2000', 'auto', PLANS.desk))).toBe('saved')
    const raised = await liveBook(agentId)
    expect(dec(raised.cashUsd).eq(1850)).toBe(true)
    expect(ratio(raised.peakEquityUsd, '1850')).toBe('0.15')
  })
})

describe('the circuit breakers', () => {
  // $2,500 of capital, but $7,000 of idle cash and 0.0125 BTC ($1,000): the book is worth $8,000. Proposals only.
  const idle = { plan: 'pilot' as const, mode: 'approval' as const, capital: 2_500, cash: '7000', btc: '0.0125' }

  it('measure the day’s loss on the true equity, idle cash above the capital included', async () => {
    const { agentId } = await owner('u_breaker_day', idle)
    // BTC down 10%: $100 is lost, 1.25% of $8,000 (but 4% of the capital). Inside the 2% daily limit.
    btcMid = 72_000
    const first = await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(first.outcome).not.toBe('halted')
    expect(first.summary.equityUsd).toBe('7900.00')
    expect(dec((await lastSnapshot(agentId)).equityUsd).eq(7900)).toBe(true)
    // BTC down 20%: $200 lost, 2.5% of $8,000. Past the limit.
    btcMid = 64_000
    expect((await runAgentTick(db, agentId, desk({}), 'scheduled')).outcome).toBe('halted')
    expect(await agentRow(agentId)).toMatchObject({ status: 'halted', haltReason: 'DAILY_LOSS_LIMIT' })
  })

  it('measure the drawdown on the true equity, idle cash above the capital included', async () => {
    // Peak $8,500; the day opened at $7,850.
    const { agentId } = await owner('u_breaker_dd', { ...idle, peak: '8500', dayStart: '7850' })
    // BTC down 20%: the book is worth $7,800, 8.2% under its peak (past the 8% limit), 0.6% down on the day.
    btcMid = 64_000
    expect((await runAgentTick(db, agentId, desk({}), 'scheduled')).outcome).toBe('halted')
    expect(await agentRow(agentId)).toMatchObject({ status: 'halted', haltReason: 'MAX_DRAWDOWN' })
  })

  it('do not trip at 7.5% under the peak, though that is far more than 8% of the capital', async () => {
    const { agentId } = await owner('u_breaker_quiet', { ...idle, peak: '8500', dayStart: '7900' })
    btcMid = 72_000
    // $7,900 is 7.06% under $8,500, and $600 is 24% of the capital.
    expect((await runAgentTick(db, agentId, desk({}), 'scheduled')).outcome).not.toBe('halted')
    expect((await agentRow(agentId)).status).toBe('active')
  })
})

describe('a mark whose snapshot cannot be written', () => {
  it('leaves the ledger as it was: no baseline change is kept without its snapshot', async () => {
    const { agentId, userId } = await owner('u_snapshot_fails', { plan: 'pilot', mode: 'auto', capital: 2_500, cash: '1000', btc: '0.1' })
    await db.update(ledgers).set({ rebaseBreakers: true }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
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
    btcMid = 70_000
    const run = await runAgentTick(db, agentId, desk({}), 'scheduled').finally(() => db.execute(sql.raw('DROP TRIGGER refuse_snapshot ON equity_snapshots')))
    expect(run.outcome).toBe('error')
    const after = await liveBook(agentId)
    expect(after).toMatchObject({ rebaseBreakers: true, peakEquityUsd: before.peakEquityUsd, dayStartEquityUsd: before.dayStartEquityUsd, cashUsd: before.cashUsd })
    expect(await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.action, 'agent.breakers.rebased')))).toEqual([])
  })
})
