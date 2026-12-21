import { eq, sql } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, orders } from '@/lib/db/schema'
import { formatDateTime } from '@/lib/format'
import { simulateFill, type Broker } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { dec } from '@/lib/trading/money'
import type { AgentMode, RiskCheck } from '@/lib/trading/types'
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

const { ensureAgent, runAgentTick } = await import('@/lib/trading/engine')
const { describeRun, lastRunLine, latestRun, orderReason, runMessageCode } = await import('@/lib/trading/reporting')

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

/** An active agent with a $1,000 paper book. In a live mode it has no Coinbase link. */
async function activeAgent(name: string, mode: AgentMode = 'paper'): Promise<string> {
  const agent = await ensureAgent(db, await seedUser(db, name))
  await db.update(agents).set({ status: 'active', mode }).where(eq(agents.id, agent.id))
  return agent.id
}

describe('what "Run now" reports', () => {
  it('says so when a run fails after an order had already filled, and counts the fill', async () => {
    const agentId = await activeAgent('u_fails_midway')
    // The database refuses the run's second order. By then the first has filled and is in the book.
    await db.execute(sql.raw(`CREATE FUNCTION refuse_after_a_fill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM orders WHERE agent_id = NEW.agent_id AND status = 'filled') THEN RAISE EXCEPTION 'storage failed'; END IF; RETURN NEW; END; $$`))
    await db.execute(sql.raw('CREATE TRIGGER refuse_after_a_fill BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION refuse_after_a_fill()'))
    const before = placed.length
    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1, 'ETH-USD': 1 }), 'manual').finally(() => db.execute(sql.raw('DROP TRIGGER refuse_after_a_fill ON orders')))

    expect(placed.length - before).toBe(1)
    expect((await db.select().from(orders).where(eq(orders.agentId, agentId))).map((o) => o.status)).toEqual(['filled'])
    expect(run).toMatchObject({ outcome: 'error', summary: { filled: 1 } })
    expect(runMessageCode(run)).toBe('run-error-partial')
    // The desk's "Last run" line reads from the stored run.
    const last = await latestRun(db, agentId)
    expect(last).toMatchObject({ outcome: 'error', summary: { filled: 1 } })
    expect(lastRunLine(last!)).toBe(`Last run ${formatDateTime(last!.finishedAt)}: failed. 1 order filled before the failure, and that trade stands.`)
  })

  it('reports a skipped run as skipped, and keeps the reason where the desk shows it', async () => {
    const agentId = await activeAgent('u_skipped', 'auto')
    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'manual')

    expect(run.outcome).toBe('skipped')
    expect(runMessageCode(run)).toBe('run-skipped')
    const last = await latestRun(db, agentId)
    expect(last).toMatchObject({ outcome: 'skipped' })
    expect(lastRunLine(last!)).toBe(`Last run ${formatDateTime(last!.finishedAt)}: skipped. Coinbase is not linked, or the link needs to be renewed.`)
  })

  it('tells a run that traded from one that had nothing to do', async () => {
    const trader = await activeAgent('u_traded')
    expect(runMessageCode(await runAgentTick(db, trader, desk({ 'BTC-USD': 1 }), 'manual'))).toBe('ran-traded')
    expect(describeRun((await latestRun(db, trader))!)).toBe('finished: 1 planned, 1 filled')

    const idle = await activeAgent('u_idle')
    const nothing = await runAgentTick(db, idle, desk({}), 'manual')
    expect(nothing.outcome).toBe('no_trades')
    expect(runMessageCode(nothing)).toBe('ran-no-trades')
    expect(describeRun((await latestRun(db, idle))!)).toBe('finished, no trades needed')
  })

  it('never calls a run that filled nothing a run with trades', () => {
    expect(runMessageCode({ outcome: 'ok', summary: { intents: 2, approved: 0, rejected: 2, filled: 0 } })).toBe('ran-no-trades')
    expect(runMessageCode({ outcome: 'ok', summary: { intents: 1, approved: 1, proposed: 1, filled: 0 } })).toBe('ran-proposed')
    expect(runMessageCode({ outcome: 'ok', summary: { intents: 2, approved: 1, filled: 0, stopped: 'order_outcome_unknown' } })).toBe('run-unsettled')
    expect(runMessageCode({ outcome: 'halted', summary: {} })).toBe('halted')
    expect(runMessageCode({ outcome: 'error', summary: { filled: 0 } })).toBe('run-error')
  })
})

describe('the "Last run" line', () => {
  const finishedAt = new Date('2026-12-20T13:05:42Z')

  it('says when the run ended and how, and gives the run\'s note as it was stored', () => {
    const stoppedNote = 'Stopped early: an order was sent and its outcome is not known yet. Nothing more is sent until it is settled.'
    expect(lastRunLine({ finishedAt, outcome: 'ok', summary: { intents: 2, approved: 1, filled: 0, stopped: 'order_outcome_unknown', note: stoppedNote } })).toBe(`Last run 2026-12-20 13:05 UTC: finished: 2 planned, 0 filled. ${stoppedNote}`)
    const buyingOff = 'Live trading needs a Pilot or Desk subscription. 1 buy was not placed on this run. The agent can still sell what it holds.'
    expect(lastRunLine({ finishedAt, outcome: 'ok', summary: { intents: 1, approved: 0, rejected: 1, filled: 0, note: buyingOff } })).toBe(`Last run 2026-12-20 13:05 UTC: finished: 1 planned, 0 filled, 1 refused. ${buyingOff}`)
    expect(lastRunLine({ finishedAt, outcome: 'halted', summary: { note: 'Daily loss limit reached.' } })).toBe('Last run 2026-12-20 13:05 UTC: stopped by a circuit breaker. Daily loss limit reached.')
  })

  it('is just the time and the outcome when the run has no note', () => {
    expect(lastRunLine({ finishedAt, outcome: 'no_trades', summary: {} })).toBe('Last run 2026-12-20 13:05 UTC: finished, no trades needed.')
    expect(lastRunLine({ finishedAt, outcome: 'error', summary: {} })).toBe('Last run 2026-12-20 13:05 UTC: failed.')
  })
})

describe('the reason shown on an order', () => {
  it('is the stored error, or else the first risk check that failed, and only for an order that did not trade', () => {
    const riskChecks: RiskCheck[] = [
      { code: 'KILL_SWITCH', outcome: 'pass', message: 'Platform trading is enabled.' },
      { code: 'COOLDOWN', outcome: 'fail', message: 'Last BTC-USD buy was 3 min ago; cooldown is 240 min.' },
    ]
    expect(orderReason({ status: 'rejected', error: null, riskChecks })).toBe('Last BTC-USD buy was 3 min ago; cooldown is 240 min.')
    expect(orderReason({ status: 'failed', error: 'An earlier order is still unsettled.', riskChecks })).toBe('An earlier order is still unsettled.')
    expect(orderReason({ status: 'filled', error: null, riskChecks })).toBeNull()
    expect(orderReason({ status: 'awaiting_approval', error: null, riskChecks: [] })).toBeNull()
  })

  it('is the stored reason on a live order that is still unsettled, so the owner sees why nothing more is sent', () => {
    const riskChecks: RiskCheck[] = [{ code: 'KILL_SWITCH', outcome: 'pass', message: 'Platform trading is enabled.' }]
    // Every reason the engine stores on an order it leaves `submitted` (tests/trading/live-broker.test.ts and approval.test.ts pin where each is written).
    for (const stored of [
      'Outcome unknown: Coinbase did not confirm this order. The next live run checks it with Coinbase before sending anything else.',
      'Filled at Coinbase but could not be booked: it cost more than the agent has in cash. No new live orders are sent until it is resolved.',
      'Filled at Coinbase but could not be booked: it sold more than the agent holds. No new live orders are sent until it is resolved.',
      'Not booked yet: Coinbase reported this order, but it could not be recorded. The next run will try again.',
    ]) {
      expect(orderReason({ status: 'submitted', error: stored, riskChecks })).toBe(stored)
    }
  })

  it('is nothing for an order being sent that carries no reason', () => {
    const riskChecks: RiskCheck[] = [{ code: 'COOLDOWN', outcome: 'fail', message: 'Last BTC-USD buy was 3 min ago; cooldown is 240 min.' }]
    expect(orderReason({ status: 'submitted', error: null, riskChecks: [] })).toBeNull()
    // A risk check never stands in for a reason on an order that was sent.
    expect(orderReason({ status: 'submitted', error: null, riskChecks })).toBeNull()
  })
})
