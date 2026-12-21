import { and, eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { PLANS } from '@/lib/billing/plans'
import type { Db } from '@/lib/db/client'
import { agents, auditEvents, equitySnapshots, ledgers, orders, positions } from '@/lib/db/schema'
import { simulateFill, type Broker } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { defaultPolicy } from '@/lib/trading/limits'
import { dec } from '@/lib/trading/money'
import { HALT_MESSAGES } from '@/lib/trading/risk'
import type { AgentMode, Ledger } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

const book = () => ({ 'BTC-USD': quote(59_990, 60_010, { asOf: new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: new Date() }) })
const placed: string[] = []
const paper: Broker = {
  ledger: 'paper',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => book(),
  getFeeRate: async () => dec('0.012'),
  placeOrder: async ({ clientOrderId, ticket }) => {
    placed.push(clientOrderId)
    const fill = simulateFill(ticket, book()[ticket.productId as 'BTC-USD'], dec('0.012'))
    return fill ? { status: 'filled', exchangeOrderId: `paper-${clientOrderId}`, fill } : { status: 'cancelled', exchangeOrderId: null, reason: 'no price' }
  },
}
vi.mock('@/lib/trading/paper-broker', () => ({ createPaperBroker: () => paper }))
vi.mock('@/lib/coinbase/api', () => ({ createCoinbaseBroker: async () => null }))

const { acquireLease, decideOrder, ensureAgent, releaseLease, runAgentTick } = await import('@/lib/trading/engine')
const { saveAgentSettings, setAgentStatus } = await import('@/lib/trading/controls')

const desk: { id: string; report: DeskReport } = {
  id: 'desk-1',
  report: { asOf: new Date().toISOString(), source: 'quant', regime: 'risk_on', narrative: '', segments: [], signals: [{ productId: 'BTC-USD', quantScore: 1, aiView: null, conviction: 1, word: 'BULLISH', rationale: '' }] },
}
const DAY = 24 * 3_600_000
const today = () => new Date().toISOString().slice(0, 10)
const yesterday = () => new Date(Date.now() - DAY).toISOString().slice(0, 10)

let db: Db
beforeAll(async () => {
  db = await freshDb()
})

/** A conservative $1,000 agent (2% daily loss limit, 8% maximum drawdown) whose paper book is set up as given. */
async function agentWith(name: string, status: 'active' | 'paused' | 'halted', paperBook: { cash: string; peak: string; dayStart: string; day: string; lastEquity?: string }) {
  const userId = await seedUser(db, name)
  const agent = await ensureAgent(db, userId)
  await db.update(agents).set({ status }).where(eq(agents.id, agent.id))
  await db.update(ledgers).set({ cashUsd: paperBook.cash, peakEquityUsd: paperBook.peak, dayStartEquityUsd: paperBook.dayStart, dayStartDate: paperBook.day }).where(eq(ledgers.agentId, agent.id))
  if (paperBook.lastEquity) await db.insert(equitySnapshots).values({ agentId: agent.id, ledger: 'paper', at: new Date(Date.now() - DAY), equityUsd: paperBook.lastEquity, cashUsd: paperBook.lastEquity })
  return { userId, agentId: agent.id }
}
const agentRow = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!
const bookRow = async (agentId: string, ledger: Ledger = 'paper') => (await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, ledger))))[0]!
const actions = async (userId: string) => (await db.select().from(auditEvents).where(eq(auditEvents.userId, userId))).map((e) => e.action)
const drawdown = (b: { peakEquityUsd: string }, equity: string) => dec(b.peakEquityUsd).minus(equity).div(b.peakEquityUsd).round(12).toFixed()
/** A save as the desk form sends it. Going live, the owner ticks the risk acknowledgement, which a live mode needs. */
const settings = (capital: string, mode: AgentMode = 'paper', plan = PLANS.desk) => ({ plan, riskProfile: 'conservative' as const, capitalUsd: capital, mode, acknowledge: mode !== 'paper' })

describe('daily loss limit across a day roll', () => {
  it('halts on the first run of the day when the book has lost more than the limit since the last run', async () => {
    // 7% down since yesterday's recorded equity: inside the 8% drawdown limit, far past the 2% daily one.
    const { agentId } = await agentWith('u_roll', 'active', { cash: '930', peak: '1000', dayStart: '1000', day: yesterday(), lastEquity: '1000' })
    const before = placed.length
    expect((await runAgentTick(db, agentId, desk, 'scheduled')).outcome).toBe('halted')
    expect(await agentRow(agentId)).toMatchObject({ status: 'halted', haltReason: 'DAILY_LOSS_LIMIT' })
    expect(await bookRow(agentId)).toMatchObject({ dayStartDate: today() })
    expect(dec((await bookRow(agentId)).dayStartEquityUsd).eq(1000)).toBe(true)
    expect(placed.length).toBe(before)
  })
})

describe('resuming after a halt', () => {
  it('rebases the breakers on the next run, so the agent trades instead of halting again', async () => {
    const { userId, agentId } = await agentWith('u_resume', 'active', { cash: '900', peak: '1000', dayStart: '900', day: today() })
    expect((await runAgentTick(db, agentId, desk, 'scheduled')).outcome).toBe('halted')
    expect(await agentRow(agentId)).toMatchObject({ status: 'halted', haltReason: 'MAX_DRAWDOWN' })

    await setAgentStatus(db, { userId, agentId, to: 'active' })
    expect(await agentRow(agentId)).toMatchObject({ status: 'active', haltReason: null })
    // Nothing is rebased by the action itself: it has no prices.
    expect(await bookRow(agentId)).toMatchObject({ rebaseBreakers: true })
    expect(dec((await bookRow(agentId)).peakEquityUsd).eq(1000)).toBe(true)

    expect(await runAgentTick(db, agentId, desk, 'scheduled')).toMatchObject({ outcome: 'ok', summary: { filled: 1 } })
    const after = await bookRow(agentId)
    expect(after).toMatchObject({ rebaseBreakers: false, dayStartDate: today() })
    expect(dec(after.peakEquityUsd).eq(900)).toBe(true)
    expect(dec(after.dayStartEquityUsd).eq(900)).toBe(true)
    expect(await agentRow(agentId)).toMatchObject({ status: 'active' })

    // Rebased once, and the audit trail says so.
    await runAgentTick(db, agentId, desk, 'scheduled')
    expect((await actions(userId)).filter((a) => a === 'agent.breakers.rebased')).toHaveLength(1)
    const [entry] = (await db.select().from(auditEvents).where(eq(auditEvents.userId, userId))).filter((e) => e.action === 'agent.breakers.rebased')
    expect(entry!.summary).toMatch(/rebased/i)
  })

  it('does not rebase when the agent was only paused: the same loss still halts it', async () => {
    const { userId, agentId } = await agentWith('u_unpause', 'paused', { cash: '900', peak: '1000', dayStart: '900', day: today() })
    await setAgentStatus(db, { userId, agentId, to: 'active' })
    expect(await bookRow(agentId)).toMatchObject({ rebaseBreakers: false })
    const before = placed.length
    expect((await runAgentTick(db, agentId, desk, 'scheduled')).outcome).toBe('halted')
    expect(await agentRow(agentId)).toMatchObject({ status: 'halted', haltReason: 'MAX_DRAWDOWN' })
    expect(dec((await bookRow(agentId)).peakEquityUsd).eq(1000)).toBe(true)
    expect(await actions(userId)).not.toContain('agent.breakers.rebased')
    expect(placed.length).toBe(before)
  })

  it('lets an approval through after a resume instead of halting on the loss already reviewed', async () => {
    const { userId, agentId } = await agentWith('u_resume_approve', 'halted', { cash: '900', peak: '1000', dayStart: '900', day: today() })
    await setAgentStatus(db, { userId, agentId, to: 'active' })
    const [order] = await db.insert(orders).values({ agentId, userId, ledger: 'paper', clientOrderId: 'resume-approve-1', productId: 'BTC-USD', side: 'BUY', status: 'awaiting_approval', notionalUsd: '50', reason: 'test', riskChecks: [] }).returning()
    const outcome = await decideOrder(db, userId, order!.id, true)
    expect(outcome.reason).not.toBe(HALT_MESSAGES.MAX_DRAWDOWN)
    expect(await agentRow(agentId)).toMatchObject({ status: 'active' })
    expect(await bookRow(agentId)).toMatchObject({ rebaseBreakers: false })
    expect(dec((await bookRow(agentId)).peakEquityUsd).eq(900)).toBe(true)
    expect(await actions(userId)).toContain('agent.breakers.rebased')
  })
})

describe('changing capital', () => {
  it('keeps a 5% drawdown at 5% when capital is cut from 1000 to 500, and is not a loss for the day', async () => {
    const { userId, agentId } = await agentWith('u_cut', 'active', { cash: '950', peak: '1000', dayStart: '1000', day: yesterday(), lastEquity: '950' })
    expect(await saveAgentSettings(db, userId, agentId, settings('500'))).toBe('saved')
    // The book holds $450 above the new capital and gives that back; the $50 it lost is realised (it is all cash) and written off.
    const cut = await bookRow(agentId)
    expect(dec(cut.cashUsd).eq(500)).toBe(true)
    expect(dec(cut.capitalUsd).eq(500)).toBe(true)
    expect(drawdown(cut, '500')).toBe('0.05')

    // The next day's first run opens at the equity after the change, so the $450 taken out is not a daily loss.
    const run = await runAgentTick(db, agentId, desk, 'scheduled')
    expect(run.outcome).toBe('ok')
    expect(await agentRow(agentId)).toMatchObject({ status: 'active', haltReason: null })
    expect(dec((await bookRow(agentId)).dayStartEquityUsd).eq(500)).toBe(true)
  })

  it('keeps the same day\'s loss where it was when capital is cut', async () => {
    // 1% down on the day, inside the 2% limit. Taking the $490 it holds above $500 out must not turn that into a breach.
    const { userId, agentId } = await agentWith('u_cut_same_day', 'active', { cash: '990', peak: '1000', dayStart: '1000', day: today(), lastEquity: '990' })
    expect(await saveAgentSettings(db, userId, agentId, settings('500'))).toBe('saved')
    const cut = await bookRow(agentId)
    expect(dec(cut.cashUsd).eq(500)).toBe(true)
    expect(dec(cut.dayStartEquityUsd).minus(500).div(cut.dayStartEquityUsd).round(12).toFixed()).toBe('0.01')
    expect((await runAgentTick(db, agentId, desk, 'scheduled')).outcome).toBe('ok')
  })

  it('does not shrink a 15% drawdown when capital is raised', async () => {
    const { userId, agentId } = await agentWith('u_raise', 'active', { cash: '850', peak: '1000', dayStart: '850', day: today(), lastEquity: '850' })
    expect(await saveAgentSettings(db, userId, agentId, settings('2000'))).toBe('saved')
    const raised = await bookRow(agentId)
    expect(dec(raised.cashUsd).eq(1850)).toBe(true)
    expect(drawdown(raised, '1850')).toBe('0.15')
    // Still past the 8% limit, so the breaker still trips.
    expect((await runAgentTick(db, agentId, desk, 'scheduled')).outcome).toBe('halted')
    expect(await agentRow(agentId)).toMatchObject({ haltReason: 'MAX_DRAWDOWN' })
  })

  it('lets a live agent cut capital while the idle paper book is invested: that book gives up its cash and keeps its position', async () => {
    // The paper book bought $253 of BTC before the user went live; the live book is all cash.
    const { userId, agentId } = await agentWith('u_two_books', 'active', { cash: '747', peak: '1000', dayStart: '1000', day: today(), lastEquity: '1000' })
    await db.insert(positions).values({ agentId, ledger: 'paper', productId: 'BTC-USD', qty: '0.004', costUsd: '253' })
    await db.insert(ledgers).values({ agentId, ledger: 'live', cashUsd: '1000', capitalUsd: '1000', peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: today() })

    expect(await saveAgentSettings(db, userId, agentId, settings('200', 'auto'))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '200' } })
    const live = await bookRow(agentId, 'live')
    expect(dec(live.cashUsd).eq(200)).toBe(true)
    expect(dec(live.peakEquityUsd).eq(200)).toBe(true)
    // The paper book gives up the cash it has and keeps its position.
    const idle = await bookRow(agentId, 'paper')
    expect(dec(idle.cashUsd).eq(0)).toBe(true)
    expect(dec(idle.peakEquityUsd).eq(253)).toBe(true)
    expect(await db.select().from(positions).where(eq(positions.agentId, agentId))).toHaveLength(1)
  })

  it('waits for a run in progress and releases the lock afterwards', async () => {
    const { userId, agentId } = await agentWith('u_busy', 'active', { cash: '1000', peak: '1000', dayStart: '1000', day: today() })
    expect(await acquireLease(db, agentId)).toBe(true)
    expect(await saveAgentSettings(db, userId, agentId, settings('500'))).toBe('busy')
    expect((await agentRow(agentId)).policy.capitalUsd).toBe('1000')
    await releaseLease(db, agentId)
    expect(await saveAgentSettings(db, userId, agentId, settings('500'))).toBe('saved')
    expect((await agentRow(agentId)).leaseUntil).toBeNull()
  })
})

describe('a plan downgraded below the capital', () => {
  /**
   * An automatic agent with $10,000 of capital, set while on Desk, whose owner is now on Pilot (live limit $2,500).
   * The live book holds `liveCash` and BTC bought with the rest; the paper book is all cash.
   */
  async function downgraded(name: string, liveCash: string) {
    const { userId, agentId } = await agentWith(name, 'active', { cash: '10000', peak: '10000', dayStart: '10000', day: today() })
    await db.update(agents).set({ mode: 'auto', policy: defaultPolicy('conservative', 10_000) }).where(eq(agents.id, agentId))
    await db.update(ledgers).set({ capitalUsd: '10000' }).where(eq(ledgers.agentId, agentId))
    await db.insert(ledgers).values({ agentId, ledger: 'live', cashUsd: liveCash, capitalUsd: '10000', peakEquityUsd: '10000', dayStartEquityUsd: '10000', dayStartDate: today() })
    await db.insert(positions).values({ agentId, ledger: 'live', productId: 'BTC-USD', qty: '0.1', costUsd: dec(10_000).minus(liveCash).toFixed() })
    // Its last mark found it worth the $10,000 it is funded with.
    await db.insert(equitySnapshots).values({ agentId, ledger: 'live', at: new Date(Date.now() - DAY), equityUsd: '10000', cashUsd: liveCash })
    return { userId, agentId }
  }

  it('lets the owner switch to paper and keep the capital, though it is above the live limit', async () => {
    const { userId, agentId } = await downgraded('u_down_paper', '2000')
    // Kept live, $10,000 is more than Pilot allows.
    expect(await saveAgentSettings(db, userId, agentId, settings('10000', 'auto', PLANS.pilot))).toBe('capital')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '10000' } })

    expect(await saveAgentSettings(db, userId, agentId, settings('10000', 'paper', PLANS.pilot))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'paper', policy: { capitalUsd: '10000' } })
    // The capital did not change, so neither book moved.
    expect(dec((await bookRow(agentId, 'live')).cashUsd).eq(2000)).toBe(true)
    expect(dec((await bookRow(agentId, 'paper')).cashUsd).eq(10000)).toBe(true)
  })

  it('lets the owner lower capital to the live limit, and the live book gives back what its cash allows', async () => {
    // $8,000 of the $10,000 is still invested: the live book gives its $2,000 of cash back now and owes the other $5,500.
    const invested = await downgraded('u_down_invested', '2000')
    expect(await saveAgentSettings(db, invested.userId, invested.agentId, settings('2500', 'auto', PLANS.pilot))).toBe('saved')
    expect(await agentRow(invested.agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '2500' } })
    const owing = await bookRow(invested.agentId, 'live')
    expect(dec(owing.cashUsd).eq(0)).toBe(true)
    expect(dec(owing.capitalUsd).eq(8000)).toBe(true)

    // With $8,000 in cash it can.
    const sold = await downgraded('u_down_sold', '8000')
    expect(await saveAgentSettings(db, sold.userId, sold.agentId, settings('2500', 'auto', PLANS.pilot))).toBe('saved')
    expect(await agentRow(sold.agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '2500' } })
    expect(dec((await bookRow(sold.agentId, 'live')).cashUsd).eq(500)).toBe(true)
  })

  it('lets the owner go live again after a detour through paper, without putting cash back into the live book', async () => {
    const { userId, agentId } = await downgraded('u_down_detour', '2000')
    expect(await saveAgentSettings(db, userId, agentId, settings('10000', 'paper', PLANS.pilot))).toBe('saved')
    // In paper the cut is never refused. The idle live book gives up its $2,000 of cash and keeps the BTC.
    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'paper', PLANS.pilot))).toBe('saved')
    const idle = await bookRow(agentId, 'live')
    expect(dec(idle.cashUsd).eq(0)).toBe(true)
    expect(dec(idle.capitalUsd).eq(8000)).toBe(true)

    // Going live at $2,500 is saved. The live book still holds $8,000 against $2,500 and owes the difference from its sales.
    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'auto', PLANS.pilot))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'auto', policy: { capitalUsd: '2500' } })
    const live = await bookRow(agentId, 'live')
    expect(dec(live.cashUsd).eq(0)).toBe(true)
    expect(dec(live.capitalUsd).eq(8000)).toBe(true)
    expect(await db.select().from(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live')))).toHaveLength(1)
  })
})

describe('the capital each book is funded with', () => {
  it('is the policy capital when the book is opened', async () => {
    const { agentId } = await agentWith('u_book_new', 'active', { cash: '1000', peak: '1000', dayStart: '1000', day: today() })
    expect(dec((await bookRow(agentId, 'paper')).capitalUsd).eq(1000)).toBe(true)
    // The live book is opened by the first live run, at the capital the policy has then.
    await db.update(agents).set({ mode: 'auto', policy: defaultPolicy('conservative', 2_500) }).where(eq(agents.id, agentId))
    await runAgentTick(db, agentId, desk, 'scheduled')
    const live = await bookRow(agentId, 'live')
    expect(dec(live.capitalUsd).eq(2500)).toBe(true)
    expect(dec(live.cashUsd).eq(2500)).toBe(true)
  })

  it('does not let a cut in paper and a raise in a live mode leave the live book with more than the capital', async () => {
    // An automatic $2,500 agent whose live book holds $100 of cash and $2,400 of BTC.
    const { userId, agentId } = await agentWith('u_book_raise', 'active', { cash: '2500', peak: '2500', dayStart: '2500', day: today() })
    await db.update(agents).set({ mode: 'auto', policy: defaultPolicy('conservative', 2_500) }).where(eq(agents.id, agentId))
    await db.update(ledgers).set({ capitalUsd: '2500' }).where(eq(ledgers.agentId, agentId))
    await db.insert(ledgers).values({ agentId, ledger: 'live', cashUsd: '100', capitalUsd: '2500', peakEquityUsd: '2500', dayStartEquityUsd: '2500', dayStartDate: today() })
    await db.insert(positions).values({ agentId, ledger: 'live', productId: 'BTC-USD', qty: '0.04', costUsd: '2400' })

    expect(await saveAgentSettings(db, userId, agentId, settings('100', 'paper'))).toBe('saved')
    expect(await saveAgentSettings(db, userId, agentId, settings('2500', 'auto'))).toBe('saved')

    // The $100 the live book could not give back is still counted: $100 of cash and $2,400 of BTC is the $2,500.
    const live = await bookRow(agentId, 'live')
    expect(dec(live.cashUsd).eq(100)).toBe(true)
    expect(dec(live.capitalUsd).eq(2500)).toBe(true)
  })

  it('never refuses a switch to paper, even when the paper book is invested and was cut while idle', async () => {
    // A live $1,000 agent; its paper book bought $253 of BTC before it went live.
    const { userId, agentId } = await agentWith('u_book_paper', 'active', { cash: '747', peak: '1000', dayStart: '1000', day: today(), lastEquity: '1000' })
    await db.insert(positions).values({ agentId, ledger: 'paper', productId: 'BTC-USD', qty: '0.004', costUsd: '253' })
    await db.insert(ledgers).values({ agentId, ledger: 'live', cashUsd: '1000', capitalUsd: '1000', peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: today() })
    expect(await saveAgentSettings(db, userId, agentId, settings('200', 'auto'))).toBe('saved')
    const cut = await bookRow(agentId, 'paper')
    expect(dec(cut.cashUsd).eq(0)).toBe(true)
    expect(dec(cut.capitalUsd).eq(253)).toBe(true)

    // Back to paper at a lower capital still: the paper book keeps what it cannot give back.
    expect(await saveAgentSettings(db, userId, agentId, settings('100', 'paper'))).toBe('saved')
    expect(await agentRow(agentId)).toMatchObject({ mode: 'paper', policy: { capitalUsd: '100' } })
    const paperBook = await bookRow(agentId, 'paper')
    expect(dec(paperBook.cashUsd).eq(0)).toBe(true)
    expect(dec(paperBook.capitalUsd).eq(253)).toBe(true)
    expect(await db.select().from(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'paper')))).toHaveLength(1)
    const live = await bookRow(agentId, 'live')
    expect(dec(live.cashUsd).eq(100)).toBe(true)
    expect(dec(live.capitalUsd).eq(100)).toBe(true)
  })
})
