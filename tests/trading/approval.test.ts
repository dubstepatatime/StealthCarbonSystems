import { eq, sql } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, coinbaseConnections, ledgers, orders, positions, subscriptions, user } from '@/lib/db/schema'
import { OrderOutcomeUnknownError, simulateFill, type Broker, type FindOrderResult } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { RISK_DISCLOSURE_VERSION } from '@/lib/trading/disclosure'
import { PLATFORM_LIMITS } from '@/lib/trading/limits'
import { dec } from '@/lib/trading/money'
import type { AgentMode } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

/** When set, the moment the fake exchange's quotes are from: for a decision made at a time other than now. */
let quotedAt: Date | null = null
const book = () => ({ 'BTC-USD': quote(59_990, 60_010, { asOf: quotedAt ?? new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: quotedAt ?? new Date() }) })
/** Every request that reached the fake exchange, by client order id. */
const sent: string[] = []
/** When set, the exchange call fails after it was made: the outcome of the order is unknown. */
let timeout = false
/** When set, the exchange call fails with exactly this error. */
let thrown: Error | null = null
/** When set, the exchange's prices cannot be read: everything that re-checks an order throws before anything is sent. */
let quotesDown = false
/** What the exchange says became of earlier orders, by client order id, and every order it was asked about. */
let known: Record<string, FindOrderResult> = {}
const asked: string[] = []
const coinbase: Broker = {
  ledger: 'live',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => {
    if (quotesDown) throw new Error('Coinbase answered 503')
    return book()
  },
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
const { decisionMessage, orderReason, runMessageCode, waitingProposals } = await import('@/lib/trading/reporting')

/** A desk report with these convictions, made at `asOf` (now, unless the test says otherwise). */
const desk = (convictions: Record<string, number>, asOf = new Date()): { id: string; report: DeskReport } => ({
  id: 'desk-1',
  report: {
    asOf: asOf.toISOString(),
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
  quotesDown = false
  quotedAt = null
})

const today = () => new Date().toISOString().slice(0, 10)

/** An active agent with everything live trading needs: paid plan, Coinbase link with trade scope, two-factor, acknowledgement, and a $1,000 live book. */
async function liveAgent(id: string, mode: AgentMode, held?: { qty: string; costUsd: string }) {
  const userId = await seedUser(db, id)
  await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId))
  await db.insert(subscriptions).values({ userId, plan: 'pilot', status: 'active' })
  await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: `cb_${id}`, scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
  const agent = await ensureAgent(db, userId)
  await db.update(agents).set({ status: 'active', mode, riskAcknowledgedAt: new Date(), riskDisclosureVersion: RISK_DISCLOSURE_VERSION }).where(eq(agents.id, agent.id))
  const cash = dec(1000).minus(held?.costUsd ?? 0).toFixed()
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: cash, capitalUsd: '1000', peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: today() })
  if (held) await db.insert(positions).values({ agentId: agent.id, ledger: 'live', productId: 'BTC-USD', ...held })
  return { userId, agentId: agent.id }
}

/** Run the agent once in approval mode and return the one proposal it left waiting. */
async function propose(agentId: string, convictions: Record<string, number>, reportAsOf?: Date) {
  expect((await runAgentTick(db, agentId, desk(convictions, reportAsOf), 'scheduled')).outcome).toBe('ok')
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

    expect(await decideOrder(db, userId, proposal.id, true)).toEqual({ code: 'filled', reason: 'Order filled.' })
    expect(sent).toEqual([proposal.clientOrderId])
    expect(await orderRow(proposal.id)).toMatchObject({ status: 'filled', error: null })
    const [held] = await db.select().from(positions).where(eq(positions.agentId, agentId))
    expect(held).toMatchObject({ ledger: 'live', productId: 'BTC-USD' })
  })

  it('sends once when the same proposal is approved twice at the same moment', async () => {
    const { userId, agentId } = await liveAgent('u_double_click', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })

    const answers = await Promise.all([decideOrder(db, userId, proposal.id, true), decideOrder(db, userId, proposal.id, true)])
    expect(answers.map((a) => a.code).sort()).toEqual(['filled', 'not-waiting'])
    expect(sent).toEqual([proposal.clientOrderId])
    expect((await orderRow(proposal.id)).status).toBe('filled')
  })

  it('still refuses an approval while a different live order is unsettled', async () => {
    const { userId, agentId } = await liveAgent('u_other_unsettled', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    await db.insert(orders).values({ agentId, userId, ledger: 'live', clientOrderId: 'stuck-1', productId: 'ETH-USD', side: 'BUY', status: 'submitted', notionalUsd: '50', reason: 'test', riskChecks: [] })

    expect(await decideOrder(db, userId, proposal.id, true)).toEqual({ code: 'failed', reason: expect.stringMatching(/earlier order is still unsettled/) })
    expect(sent).toHaveLength(0)
    expect((await orderRow(proposal.id)).status).toBe('failed')
  })

  it('settles an earlier unsettled order first, then sends the approved one, without asking the exchange about the proposal itself', async () => {
    const { userId, agentId } = await liveAgent('u_settle_then_approve', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    const [stuck] = await db.insert(orders).values({ agentId, userId, ledger: 'live', clientOrderId: 'stuck-2', exchangeOrderId: 'cb-stuck-2', productId: 'ETH-USD', side: 'BUY', status: 'submitted', notionalUsd: '50', reason: 'test', riskChecks: [] }).returning()
    known['stuck-2'] = { status: 'cancelled', exchangeOrderId: 'cb-stuck-2', reason: 'No price inside the collar.' }

    expect(await decideOrder(db, userId, proposal.id, true)).toEqual({ code: 'filled', reason: 'Order filled.' })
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

    expect(await decideOrder(db, userId, proposal.id, true)).toEqual({ code: 'filled', reason: 'Order filled.' })
    expect(sent).toEqual([proposal.clientOrderId])
    expect(await orderRow(proposal.id)).toMatchObject({ status: 'filled', closePosition: true })
    expect(await db.select().from(positions).where(eq(positions.agentId, agentId))).toHaveLength(0)
  })
})

describe('what a decision reports', () => {
  /** A proposal of this user's that ran out of time a minute ago. */
  const stale = async (agentId: string, userId: string, clientOrderId: string) =>
    (await db.insert(orders).values({ agentId, userId, ledger: 'live', clientOrderId, productId: 'ETH-USD', side: 'BUY', status: 'awaiting_approval', notionalUsd: '50', reason: 'test', riskChecks: [], expiresAt: new Date(Date.now() - 60_000) }).returning())[0]!

  it('answers "rejected" with the failing check when the order no longer passes the risk engine, and keeps that reason on the order', async () => {
    const { userId, agentId } = await liveAgent('u_recheck_fails', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    await db.update(agents).set({ status: 'paused' }).where(eq(agents.id, agentId))

    expect(await decideOrder(db, userId, proposal.id, true)).toEqual({ code: 'rejected', reason: 'The agent is paused.' })
    expect(sent).toHaveLength(0)
    const row = await orderRow(proposal.id)
    expect(row.status).toBe('rejected')
    expect(orderReason(row)).toBe('The agent is paused.')
    // The desk is sent to the fixed message for this outcome, with the order whose reason it shows.
    expect(decisionMessage('rejected', proposal.id)).toEqual({ msg: 'decide-rejected', order: proposal.id })
    expect(decisionMessage('filled', proposal.id)).toEqual({ msg: 'decide-filled' })
  })

  it('answers "failed" when the re-check throws after the order was claimed, sends nothing, and does not block the next approval', async () => {
    const { userId, agentId } = await liveAgent('u_check_throws', 'approval')
    expect((await runAgentTick(db, agentId, desk({ 'BTC-USD': 1, 'ETH-USD': 1 }), 'scheduled')).summary).toMatchObject({ proposed: 2 })
    const [first, second] = (await db.select().from(orders).where(eq(orders.agentId, agentId))).filter((o) => o.status === 'awaiting_approval')

    quotesDown = true
    expect(await decideOrder(db, userId, first!.id, true)).toEqual({ code: 'failed', reason: expect.stringMatching(/^Not sent: /) })
    expect(sent).toHaveLength(0)
    const row = await orderRow(first!.id)
    expect(row).toMatchObject({ status: 'failed', completedAt: expect.any(Date) })
    expect(orderReason(row)).toMatch(/^Not sent: /)

    // Nothing was sent, so nothing is left unsettled: the other proposal goes through without the exchange being asked about the first.
    quotesDown = false
    expect(await decideOrder(db, userId, second!.id, true)).toEqual({ code: 'filled', reason: 'Order filled.' })
    expect(sent).toEqual([second!.clientOrderId])
    expect(asked).toEqual([])
  })

  it('answers "failed", and sends nothing, when writing the order down just before sending fails', async () => {
    const { userId, agentId } = await liveAgent('u_mark_throws', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    // The database refuses the write that marks the order as being sent: the last step before the exchange is called.
    await db.execute(sql.raw(`CREATE FUNCTION refuse_sending() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.submitted_at IS NOT NULL AND OLD.submitted_at IS NULL THEN RAISE EXCEPTION 'storage failed'; END IF; RETURN NEW; END; $$`))
    await db.execute(sql.raw('CREATE TRIGGER refuse_sending BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION refuse_sending()'))
    const outcome = await decideOrder(db, userId, proposal.id, true).finally(() => db.execute(sql.raw('DROP TRIGGER refuse_sending ON orders')))

    expect(outcome).toEqual({ code: 'failed', reason: expect.stringMatching(/^Not sent: /) })
    expect(sent).toHaveLength(0)
    expect(await orderRow(proposal.id)).toMatchObject({ status: 'failed', submittedAt: null })
  })

  it('answers "expired" for an approval that comes too late, and sends nothing', async () => {
    const { userId, agentId } = await liveAgent('u_too_late', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })

    expect(await decideOrder(db, userId, proposal.id, true, new Date(proposal.expiresAt!.getTime() + 1_000))).toMatchObject({ code: 'expired' })
    expect(sent).toHaveLength(0)
    const row = await orderRow(proposal.id)
    expect(row.status).toBe('expired')
    expect(orderReason(row)).toMatch(/expired before it was approved/)
  })

  it('answers "declined", says so on the order, and expires the owner\'s stale proposals along the way', async () => {
    const { userId, agentId } = await liveAgent('u_decline', 'approval')
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    const old = await stale(agentId, userId, 'stale-decline')

    expect(await decideOrder(db, userId, proposal.id, false)).toMatchObject({ code: 'declined' })
    expect(sent).toHaveLength(0)
    expect(orderReason(await orderRow(proposal.id))).toBe('Declined by you.')
    expect((await orderRow(old.id)).status).toBe('expired')
  })

  it('lists only proposals that can still be approved, and expires this owner\'s stale ones on the way', async () => {
    const { userId, agentId } = await liveAgent('u_waiting_list', 'approval')
    const fresh = await propose(agentId, { 'BTC-USD': 1 })
    const old = await stale(agentId, userId, 'stale-mine')
    const other = await liveAgent('u_waiting_other', 'approval')
    const theirs = await stale(other.agentId, other.userId, 'stale-theirs')

    expect((await waitingProposals(db, userId, agentId)).map((o) => o.id)).toEqual([fresh.id])
    const row = await orderRow(old.id)
    expect(row.status).toBe('expired')
    expect(orderReason(row)).toMatch(/expired before it was approved/)
    // Loading one owner's desk leaves everyone else's rows to their own desk and to the scheduler.
    expect((await orderRow(theirs.id)).status).toBe('awaiting_approval')
    expect(await waitingProposals(db, other.userId, other.agentId)).toEqual([])
  })
})

describe('how long a proposal waits', () => {
  it('counts what a run left waiting, so "Run now" reports proposals and not trades', async () => {
    const { agentId } = await liveAgent('u_run_proposed', 'approval')
    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'manual')
    expect(run).toMatchObject({ outcome: 'ok', summary: { proposed: 1, filled: 0 } })
    expect(runMessageCode(run)).toBe('ran-proposed')
  })

  it('stays open on a daily plan until its signal is too old to trade on, not for 30 minutes, and can be approved hours later', async () => {
    const { userId, agentId } = await liveAgent('u_ttl_daily', 'approval')
    const before = Date.now()
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    const cap = PLATFORM_LIMITS.maxSignalAgeHours * 3_600_000
    expect(proposal.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + cap)
    expect(proposal.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + cap)

    // Eleven hours later the proposal is still listed, and the re-check at that moment lets it through.
    const later = new Date(proposal.createdAt.getTime() + 11 * 3_600_000)
    quotedAt = later
    expect((await waitingProposals(db, userId, agentId, later)).map((o) => o.id)).toEqual([proposal.id])
    expect(await decideOrder(db, userId, proposal.id, true, later)).toEqual({ code: 'filled', reason: 'Order filled.' })
    expect(sent).toEqual([proposal.clientOrderId])
  })

  it('lapses when its signal is too old to trade on: from a report ten hours old on a daily plan, two hours later', async () => {
    const { userId, agentId } = await liveAgent('u_ttl_old_report', 'approval')
    const reportAsOf = new Date(Date.now() - 10 * 3_600_000)
    const proposal = await propose(agentId, { 'BTC-USD': 1 }, reportAsOf)
    expect(proposal.expiresAt!.getTime()).toBe(reportAsOf.getTime() + PLATFORM_LIMITS.maxSignalAgeHours * 3_600_000)
    expect(proposal.expiresAt!.getTime() - proposal.createdAt.getTime()).toBeLessThanOrEqual(2 * 3_600_000)
    expect(proposal.expiresAt!.getTime() - proposal.createdAt.getTime()).toBeGreaterThan(2 * 3_600_000 - 60_000)

    // A minute before then it is still listed; a minute after, an approval only expires it.
    const justBefore = new Date(proposal.expiresAt!.getTime() - 60_000)
    expect((await waitingProposals(db, userId, agentId, justBefore)).map((o) => o.id)).toEqual([proposal.id])
    const justAfter = new Date(proposal.expiresAt!.getTime() + 60_000)
    quotedAt = justAfter
    expect(await decideOrder(db, userId, proposal.id, true, justAfter)).toMatchObject({ code: 'expired' })
    expect(sent).toHaveLength(0)
  })

  it('is replaced by the next run\'s proposal, so the same trade cannot be approved twice', async () => {
    const { userId, agentId } = await liveAgent('u_replaced', 'approval')
    const first = await propose(agentId, { 'BTC-USD': 1 })
    const other = await liveAgent('u_replaced_other', 'approval')
    const theirs = await propose(other.agentId, { 'BTC-USD': 1 })

    // propose() checks that the second run leaves exactly one proposal waiting.
    const second = await propose(agentId, { 'BTC-USD': 1 })
    expect(second.id).not.toBe(first.id)
    const replaced = await orderRow(first.id)
    expect(replaced).toMatchObject({ status: 'expired', completedAt: expect.any(Date) })
    expect(orderReason(replaced)).toBe('Replaced by a newer proposal.')
    expect((await waitingProposals(db, userId, agentId)).map((o) => o.id)).toEqual([second.id])
    // Another owner's agent keeps its own proposal.
    expect((await orderRow(theirs.id)).status).toBe('awaiting_approval')

    // An approval of the replaced one sends nothing, and the desk shows that order's reason with the message.
    expect(await decideOrder(db, userId, first.id, true)).toMatchObject({ code: 'not-waiting' })
    expect(sent).toHaveLength(0)
    expect(decisionMessage('not-waiting', first.id)).toEqual({ msg: 'decide-not-waiting', order: first.id })
  })

  it('lapses on the four-hour plan when the agent is next due to run', async () => {
    const { userId, agentId } = await liveAgent('u_ttl_desk', 'approval')
    await db.update(subscriptions).set({ plan: 'desk' }).where(eq(subscriptions.userId, userId))
    const before = Date.now()
    const proposal = await propose(agentId, { 'BTC-USD': 1 })
    expect(proposal.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 4 * 3_600_000)
    expect(proposal.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 4 * 3_600_000)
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
    expect(rows[0]).toMatchObject({ status: 'submitted', error: 'Outcome unknown: Coinbase did not confirm this order. The next live run checks it with Coinbase before sending anything else.' }) // a fixed sentence, never the error's own text
  })

  it('keeps the exchange order id when the error that hides the outcome carries one', async () => {
    const { agentId } = await liveAgent('u_unknown_with_id', 'auto')
    thrown = new OrderOutcomeUnknownError('Lost the connection after the order was accepted', 'cb-order-77')

    await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    const rows = await db.select().from(orders).where(eq(orders.agentId, agentId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'submitted', exchangeOrderId: 'cb-order-77', error: 'Outcome unknown: Coinbase did not confirm this order. The next live run checks it with Coinbase before sending anything else.' })
  })
})
