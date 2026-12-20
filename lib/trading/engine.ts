/**
 * The agent engine: one "tick" for one agent.
 *
 *   load state -> mark the book -> circuit breakers -> targets -> intents
 *   -> risk engine -> (approval queue | broker) -> book-keeping -> audit
 *
 * Every order is written to the database before it is sent, under a client
 * order id that is unique for that run, product and side. A crashed or retried
 * tick therefore cannot place the same order twice.
 */
import 'server-only'
import { and, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import { effectivePlan } from '@/lib/billing/plans'
import { createCoinbaseBroker } from '@/lib/coinbase/api'
import { getConnectionView } from '@/lib/coinbase/connection'
import type { Db, DbOrTx } from '@/lib/db/client'
import { agentRuns, agents, equitySnapshots, ledgers, orders, positions, platformFlags, subscriptions, user, type AgentRunSummary } from '@/lib/db/schema'
import { env } from '@/lib/env'
import { audit } from '@/lib/security/audit'
import { planRebalance, targetWeights, valuePortfolio } from './allocator'
import { OrderOutcomeUnknownError, type Broker, type PlaceOrderResult } from './broker'
import type { DeskReport } from './desk'
import { defaultPolicy, PLATFORM_LIMITS } from './limits'
import { dec, maxBig, toDecimalString, usd, ZERO, type Big } from './money'
import { createPaperBroker } from './paper-broker'
import { applyFill } from './portfolio'
import { checkHalts, evaluateIntent, HALT_MESSAGES, type RiskContext } from './risk'
import type { AgentPortfolio, Ledger, OrderStatus, RiskDecision, Side, TradeIntent } from './types'

type Agent = typeof agents.$inferSelect
const utcDay = (d: Date) => d.toISOString().slice(0, 10)

export async function platformHalted(db: Db): Promise<boolean> {
  if (env.tradingHalted()) return true
  const [flag] = await db.select().from(platformFlags).where(eq(platformFlags.key, 'trading_halted'))
  return flag?.value === true
}

/**
 * The per-agent execution lock. Scheduled runs, manual runs, approvals and
 * capital changes all take it, so only one of them touches an agent's book at a time.
 */
export async function acquireLease(db: Db, agentId: string, now = new Date()): Promise<boolean> {
  const [row] = await db.update(agents).set({ leaseUntil: new Date(now.getTime() + 5 * 60_000) }).where(and(eq(agents.id, agentId), or(isNull(agents.leaseUntil), lt(agents.leaseUntil, now)))).returning({ id: agents.id })
  return Boolean(row)
}
export async function releaseLease(db: Db, agentId: string): Promise<void> {
  await db.update(agents).set({ leaseUntil: null }).where(eq(agents.id, agentId))
}

/** The user's agent, created on first use: paused, paper mode, conservative limits. */
export async function ensureAgent(db: Db, userId: string): Promise<Agent> {
  const [existing] = await db.select().from(agents).where(eq(agents.userId, userId))
  if (existing) return existing
  const policy = defaultPolicy('conservative', 1_000)
  const [created] = await db.insert(agents).values({ userId, policy }).onConflictDoNothing().returning()
  const agent = created ?? (await db.select().from(agents).where(eq(agents.userId, userId)))[0]!
  await ensureLedger(db, agent, 'paper')
  return agent
}

async function ensureLedger(db: Db, agent: Agent, ledger: Ledger) {
  const capital = agent.policy.capitalUsd
  await db.insert(ledgers).values({ agentId: agent.id, ledger, cashUsd: capital, peakEquityUsd: capital, dayStartEquityUsd: capital, dayStartDate: utcDay(new Date()) }).onConflictDoNothing()
  const [row] = await db.select().from(ledgers).where(and(eq(ledgers.agentId, agent.id), eq(ledgers.ledger, ledger)))
  return row!
}

export async function loadPortfolio(db: Db, agentId: string, ledger: Ledger): Promise<AgentPortfolio> {
  const [book] = await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, ledger)))
  const rows = await db.select().from(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, ledger)))
  return { cashUsd: dec(book?.cashUsd ?? '0'), positions: Object.fromEntries(rows.filter((r) => dec(r.qty).gt(0)).map((r) => [r.productId, { qty: dec(r.qty), costUsd: dec(r.costUsd) }])) }
}

async function savePortfolio(db: DbOrTx, agentId: string, ledger: Ledger, before: AgentPortfolio, after: AgentPortfolio, realized: Big) {
  await db.transaction(async (tx) => {
    await tx.update(ledgers).set({ cashUsd: toDecimalString(after.cashUsd), realizedPnlUsd: sql`${ledgers.realizedPnlUsd} + ${toDecimalString(realized)}` }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, ledger)))
    for (const id of new Set([...Object.keys(before.positions), ...Object.keys(after.positions)])) {
      const p = after.positions[id]
      if (!p) await tx.delete(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, ledger), eq(positions.productId, id)))
      else {
        const values = { agentId, ledger, productId: id, qty: toDecimalString(p.qty), costUsd: toDecimalString(p.costUsd) }
        await tx.insert(positions).values(values).onConflictDoUpdate({ target: [positions.agentId, positions.ledger, positions.productId], set: { qty: values.qty, costUsd: values.costUsd } })
      }
    }
  })
}

interface Prepared {
  ctx: RiskContext
  broker: Broker
  portfolio: AgentPortfolio
  mids: Record<string, Big | undefined>
}

/**
 * Everything the risk engine needs, gathered fresh.
 *
 * `decidingOrderId` is the proposal being approved. By then it is already claimed as `submitted`, so it
 * is left out of the unsettled check and of the day's buys: it must not block or count against itself.
 */
async function prepare(db: Db, agent: Agent, ledger: Ledger, signalAsOf: Date, now: Date, decidingOrderId?: string): Promise<Prepared | { error: string }> {
  const notDeciding = decidingOrderId ? ne(orders.id, decidingOrderId) : undefined
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.userId, agent.userId))
  const [owner] = await db.select({ twoFactorEnabled: user.twoFactorEnabled }).from(user).where(eq(user.id, agent.userId))
  const link = await getConnectionView(db, agent.userId)
  const broker = ledger === 'paper' ? createPaperBroker() : await createCoinbaseBroker(db, agent.userId)
  if (!broker) return { error: 'Coinbase is not linked, or the link needs to be renewed.' }

  if (ledger === 'live') {
    // First find out what became of orders sent earlier, so one unknown outcome does not block the agent for ever.
    await reconcile(db, agent, broker, now, notDeciding)
    // An order the exchange accepted but has not reported on could still fill. Until it is settled the book is incomplete, so nothing new is sent.
    const [open] = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.agentId, agent.id), eq(orders.ledger, 'live'), eq(orders.status, 'submitted'), notDeciding)).limit(1)
    if (open) return { error: 'An earlier order is still unsettled. No new orders until it is resolved.' }
  }
  const portfolio = await loadPortfolio(db, agent.id, ledger)
  const ids = [...new Set([...agent.policy.universe, ...Object.keys(portfolio.positions)])]
  const [products, quotes, feeRate, exchangeAvailable] = await Promise.all([broker.getProducts(ids), broker.getTopOfBook(ids), broker.getFeeRate(), broker.getAvailable?.(ids)])
  const mids: Record<string, Big | undefined> = Object.fromEntries(Object.entries(quotes).map(([id, q]) => [id, q.bid.plus(q.ask).div(2)]))
  const valuation = valuePortfolio(portfolio, mids)

  const dayStart = new Date(`${utcDay(now)}T00:00:00Z`)
  const todays = await db
    .select({ productId: orders.productId, notionalUsd: orders.notionalUsd, createdAt: orders.createdAt })
    .from(orders)
    .where(and(eq(orders.agentId, agent.id), eq(orders.ledger, ledger), eq(orders.side, 'BUY'), inArray(orders.status, ['submitted', 'filled', 'partially_filled']), gte(orders.createdAt, new Date(now.getTime() - 24 * 3_600_000)), notDeciding))
  const lastBuyAt: Record<string, Date | undefined> = {}
  let buyCount = 0
  let turnover = ZERO
  for (const o of todays) {
    if (!lastBuyAt[o.productId] || lastBuyAt[o.productId]! < o.createdAt) lastBuyAt[o.productId] = o.createdAt
    if (o.createdAt >= dayStart) {
      buyCount++
      turnover = turnover.plus(o.notionalUsd)
    }
  }
  const plan = effectivePlan(sub)
  const ctx: RiskContext = {
    now,
    mode: agent.mode,
    status: agent.status,
    ledger,
    platformKillSwitch: await platformHalted(db),
    // A downgrade shrinks what the plan allows; the agent's stored capital must still fit it. Both gate buys only.
    live: { subscriptionActive: plan.liveTrading, capitalWithinPlan: dec(agent.policy.capitalUsd).lte(plan.maxCapitalUsd), brokerConnected: link.linked && !link.needsReauth, brokerCanTrade: link.canTrade, twoFactorEnabled: Boolean(owner?.twoFactorEnabled), riskAcknowledged: Boolean(agent.riskAcknowledgedAt) },
    policy: agent.policy,
    portfolio,
    equityUsd: valuation.equityUsd,
    positionValues: valuation.values,
    quotes,
    products,
    today: { buyCount, buyTurnoverUsd: turnover },
    lastBuyAt,
    signalAsOf,
    feeRate,
    exchangeAvailable,
  }
  return { ctx, broker, portfolio, mids }
}

type Book = typeof ledgers.$inferSelect

/**
 * Mark a book at `now`: roll the day, track the peak, record the equity, and return the baselines the
 * circuit breakers measure against. The caller holds the agent's lease.
 *
 * A new UTC day opens at the last equity recorded for the book, not at the equity found now. Otherwise
 * whatever was lost since the previous run would vanish from the first run of every day.
 *
 * A book whose owner resumed it after a halt starts over instead: peak and day start both become the
 * equity found now, so the loss the owner has already reviewed does not stop the agent again.
 */
async function markBook(db: Db, agent: Agent, book: Book, equity: Big, cash: Big, now: Date): Promise<{ dayStartEquityUsd: Big; peakEquityUsd: Big }> {
  const today = utcDay(now)
  const mine = and(eq(ledgers.agentId, agent.id), eq(ledgers.ledger, book.ledger))
  let dayStartEquityUsd = dec(book.dayStartEquityUsd)
  let peakEquityUsd = maxBig(dec(book.peakEquityUsd), equity)
  if (book.rebaseBreakers) {
    dayStartEquityUsd = equity
    peakEquityUsd = equity
    await audit(db, {
      userId: agent.userId,
      actor: 'agent',
      action: 'agent.breakers.rebased',
      targetType: 'agent',
      targetId: agent.id,
      summary: `Circuit breakers rebased after your resume: the ${book.ledger} book's peak and day-start equity now start from $${usd(equity)}.`,
      metadata: { ledger: book.ledger, equityUsd: usd(equity), previousPeakUsd: usd(dec(book.peakEquityUsd)), previousDayStartUsd: usd(dec(book.dayStartEquityUsd)) },
    })
  } else if (book.dayStartDate !== today) {
    // This mark's own snapshot is written below, so the latest one is the previous mark (or a capital change since).
    const [last] = await db
      .select({ equityUsd: equitySnapshots.equityUsd })
      .from(equitySnapshots)
      .where(and(eq(equitySnapshots.agentId, agent.id), eq(equitySnapshots.ledger, book.ledger)))
      .orderBy(desc(equitySnapshots.at), desc(equitySnapshots.id))
      .limit(1)
    dayStartEquityUsd = last ? dec(last.equityUsd) : equity
  }
  await db.update(ledgers).set({ dayStartDate: today, dayStartEquityUsd: toDecimalString(dayStartEquityUsd), peakEquityUsd: toDecimalString(peakEquityUsd), rebaseBreakers: false }).where(mine)
  await db.insert(equitySnapshots).values({ agentId: agent.id, ledger: book.ledger, at: now, equityUsd: toDecimalString(equity), cashUsd: toDecimalString(cash) })
  return { dayStartEquityUsd, peakEquityUsd }
}

const STATUS_OF: Record<PlaceOrderResult['status'], OrderStatus> = { filled: 'filled', partially_filled: 'partially_filled', submitted: 'submitted', cancelled: 'cancelled', failed: 'failed' }

/**
 * Book what the broker says became of an order that is `submitted`: any fill into the book, the order row, the audit entry.
 *
 * One transaction, and only while the row is still `submitted`. Sending and reconciling both book through
 * here, and reconciling asks about the same order again on every run, so this is what keeps a fill from
 * being booked twice: a crash cannot leave the book changed and the order still unsettled.
 */
async function record(db: Db, agent: Agent, ledger: Ledger, order: { id: string; productId: string; side: Side }, result: PlaceOrderResult, portfolio: AgentPortfolio): Promise<{ portfolio: AgentPortfolio; status: OrderStatus }> {
  let next = portfolio
  const patch: Partial<typeof orders.$inferInsert> = { status: STATUS_OF[result.status], ...(result.exchangeOrderId ? { exchangeOrderId: result.exchangeOrderId } : {}) }
  await db.transaction(async (tx) => {
    const fill = result.status === 'filled' || result.status === 'partially_filled' ? result.fill : null
    if (fill) {
      const applied = applyFill(portfolio, order.productId, order.side, fill)
      next = applied.portfolio
      await savePortfolio(tx, agent.id, ledger, portfolio, next, applied.realizedPnlUsd)
      Object.assign(patch, { filledBaseSize: toDecimalString(fill.baseSize), filledQuoteUsd: toDecimalString(fill.quoteUsd), feeUsd: toDecimalString(fill.feeUsd), avgPrice: toDecimalString(fill.price), realizedPnlUsd: toDecimalString(applied.realizedPnlUsd), completedAt: new Date() })
    } else if (result.status === 'cancelled' || result.status === 'failed') {
      Object.assign(patch, { error: result.reason.slice(0, 300), completedAt: new Date() })
    }
    const [settled] = await tx.update(orders).set(patch).where(and(eq(orders.id, order.id), eq(orders.status, 'submitted'))).returning({ id: orders.id })
    if (!settled) throw new Error('The order is no longer unsettled; nothing was booked.')
    if (fill) await audit(tx, { userId: agent.userId, actor: 'agent', action: 'agent.order.filled', targetType: 'order', targetId: order.id, summary: `${ledger === 'paper' ? 'Paper ' : ''}${order.side === 'BUY' ? 'bought' : 'sold'} ${fill.baseSize.toFixed()} ${order.productId.split('-')[0]} for $${usd(fill.quoteUsd)}.` })
  })
  return { portfolio: next, status: STATUS_OF[result.status] }
}

/**
 * How long after it was sent an order the exchange does not list is taken as never placed. Orders are
 * immediate-or-cancel, so one that reached the exchange is listed within seconds; the rest is margin.
 */
const NEVER_PLACED_AFTER_MS = 10 * 60_000

/**
 * Settle the agent's live orders that were sent without their outcome being learned. The caller holds the agent's lease.
 *
 * Each one is looked up at the exchange and booked exactly as if the answer had come back when it was
 * sent. An order still open there, or one the exchange could not be asked about, stays `submitted` and
 * keeps blocking. Nothing is ever sent again: an order the exchange does not list is closed as never
 * placed once it is old enough, and the next run plans afresh from the settled book.
 */
async function reconcile(db: Db, agent: Agent, broker: Broker, now: Date, notDeciding: ReturnType<typeof ne> | undefined): Promise<void> {
  if (!broker.findOrder) return
  const unsettled = await db.select().from(orders).where(and(eq(orders.agentId, agent.id), eq(orders.ledger, 'live'), eq(orders.status, 'submitted'), notDeciding)).orderBy(orders.createdAt)
  for (const order of unsettled) {
    try {
      const found = await broker.findOrder({ clientOrderId: order.clientOrderId, exchangeOrderId: order.exchangeOrderId, productId: order.productId, side: order.side, createdAt: order.createdAt })
      if (found.status !== 'not_found') {
        await record(db, agent, 'live', order, found, await loadPortfolio(db, agent.id, 'live'))
        continue
      }
      // An order the exchange gave an id to existed. And one sent moments ago may simply not be listed yet.
      const sentAt = order.submittedAt ?? order.createdAt
      if (order.exchangeOrderId || now.getTime() - sentAt.getTime() < NEVER_PLACED_AFTER_MS) continue
      const [closed] = await db
        .update(orders)
        .set({ status: 'failed', error: 'Never placed: the exchange lists no order under this id.', completedAt: now })
        .where(and(eq(orders.id, order.id), eq(orders.status, 'submitted')))
        .returning({ id: orders.id })
      if (closed) await audit(db, { userId: agent.userId, actor: 'agent', action: 'agent.order.never_placed', targetType: 'order', targetId: order.id, summary: `Closed an unsettled ${order.side} ${order.productId}: the exchange lists no such order, so it was never placed.` })
    } catch {
      // The exchange could not be asked, or its answer could not be booked. The order stays unsettled and keeps blocking.
    }
  }
}

/** Send an approved ticket and record the outcome. Returns the portfolio afterwards. */
async function execute(db: Db, agent: Agent, ledger: Ledger, orderId: string, clientOrderId: string, decision: RiskDecision, broker: Broker, portfolio: AgentPortfolio): Promise<{ portfolio: AgentPortfolio; status: OrderStatus }> {
  const ticket = decision.ticket!
  await db.update(orders).set({ status: 'submitted', submittedAt: new Date(), baseSize: ticket.baseSize, limitPrice: ticket.limitPrice, notionalUsd: ticket.notionalUsd, riskChecks: decision.checks }).where(eq(orders.id, orderId))
  let result: PlaceOrderResult
  try {
    result = await broker.placeOrder({ clientOrderId, ticket })
  } catch (err) {
    // Unknown outcome: leave it as submitted so reconciliation settles it; never resend under a new id.
    // If the exchange's id was learned before things went wrong, keep it: it is the handle for settling the order.
    const known = err instanceof OrderOutcomeUnknownError && err.exchangeOrderId ? { exchangeOrderId: err.exchangeOrderId } : {}
    await db.update(orders).set({ error: err instanceof Error ? err.message.slice(0, 300) : 'Broker error', ...known }).where(eq(orders.id, orderId))
    return { portfolio, status: 'submitted' }
  }
  return record(db, agent, ledger, { id: orderId, productId: ticket.productId, side: ticket.side }, result, portfolio)
}

export interface TickResult {
  outcome: 'ok' | 'no_trades' | 'skipped' | 'halted' | 'error'
  summary: AgentRunSummary
  error?: string
}

/** What started a run: the scheduler's cron, or the user pressing "Run now". Only a scheduled run moves the schedule. */
export type RunTrigger = 'scheduled' | 'manual'

/**
 * When an agent that ran on schedule at `ranAt` is due again: one cadence later, less a tolerance.
 * The cron does not fire at the same second each time (the platform may start it anywhere inside
 * its hour) and this agent may be reached later in one invocation than in the next, so "exactly
 * one cadence later" would miss the next slot and wait a whole extra one.
 */
export function nextScheduledRun(ranAt: Date, cadenceMinutes: number): Date {
  const toleranceMinutes = Math.min(cadenceMinutes / 4, 120)
  return new Date(ranAt.getTime() + (cadenceMinutes - toleranceMinutes) * 60_000)
}

export async function runAgentTick(db: Db, agentId: string, desk: { id: string; report: DeskReport }, trigger: RunTrigger, now = new Date()): Promise<TickResult> {
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId))
  if (!agent) return { outcome: 'error', summary: {}, error: 'Agent not found' }
  const ledger: Ledger = agent.mode === 'paper' ? 'paper' : 'live'
  const started = new Date()
  const finish = async (result: TickResult): Promise<TickResult> => {
    await db.insert(agentRuns).values({ agentId, ledger, deskRunId: desk.id, outcome: result.outcome, summary: result.summary, error: result.error, startedAt: started, finishedAt: new Date() })
    const patch: Partial<typeof agents.$inferInsert> = { lastRunAt: now, leaseUntil: null }
    if (trigger === 'scheduled') {
      // The cadence is the plan's, read now, so an upgrade or downgrade applies from the next run.
      const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.userId, agent.userId))
      patch.nextRunAt = nextScheduledRun(now, effectivePlan(sub).minCadenceMinutes)
    }
    await db.update(agents).set(patch).where(eq(agents.id, agentId))
    return result
  }
  if (agent.status !== 'active') return finish({ outcome: 'skipped', summary: { note: `Agent is ${agent.status}.` } })

  try {
    const book = await ensureLedger(db, agent, ledger)
    const prepared = await prepare(db, agent, ledger, new Date(desk.report.asOf), now)
    if ('error' in prepared) return finish({ outcome: 'skipped', summary: { note: prepared.error } })
    const { ctx, broker, mids } = prepared
    let portfolio = prepared.portfolio
    const equity = ctx.equityUsd

    // Roll the day, track the peak, then test the circuit breakers.
    const baselines = await markBook(db, agent, book, equity, portfolio.cashUsd, now)
    const halt = checkHalts({ equityUsd: equity, ...baselines, policy: agent.policy })
    if (halt) {
      await db.update(agents).set({ status: 'halted', haltReason: halt }).where(eq(agents.id, agentId))
      await audit(db, { userId: agent.userId, actor: 'agent', action: 'agent.halted', targetType: 'agent', targetId: agentId, summary: HALT_MESSAGES[halt], metadata: { equityUsd: usd(equity) } })
      return finish({ outcome: 'halted', summary: { equityUsd: usd(equity), note: HALT_MESSAGES[halt] } })
    }

    const convictions = Object.fromEntries(desk.report.signals.map((s) => [s.productId, s.conviction]))
    const targets = targetWeights({ convictions, regime: desk.report.regime, policy: agent.policy, currentWeights: valuePortfolio(portfolio, mids).weights })
    const intents = planRebalance({ targets, portfolio, mids, policy: agent.policy })
    const runId = crypto.randomUUID()
    let approved = 0
    let rejected = 0
    let filled = 0
    let stopped: AgentRunSummary['stopped']
    /** Buys this run that the plan does not cover, and the reason the risk engine gave. */
    let uncoveredBuys = 0
    let buyingOff: string | undefined

    for (const intent of intents) {
      // Re-mark after each fill so later checks see the cash and positions as they now are.
      const valuation = valuePortfolio(portfolio, mids)
      const decision = evaluateIntent(intent, { ...ctx, portfolio, equityUsd: valuation.equityUsd, positionValues: valuation.values })
      const clientOrderId = `sc-${runId}-${intent.productId}-${intent.side}`.slice(0, 120)
      const awaiting = decision.approved && agent.mode === 'approval'
      const [row] = await db
        .insert(orders)
        .values({
          agentId,
          userId: agent.userId,
          ledger,
          runId,
          clientOrderId,
          productId: intent.productId,
          side: intent.side,
          closePosition: intent.closePosition === true,
          status: !decision.approved ? 'rejected' : 'awaiting_approval',
          baseSize: decision.ticket?.baseSize,
          limitPrice: decision.ticket?.limitPrice,
          notionalUsd: decision.ticket?.notionalUsd ?? toDecimalString(intent.notionalUsd.round(2)),
          reason: intent.reason,
          riskChecks: decision.checks,
          expiresAt: awaiting ? new Date(now.getTime() + PLATFORM_LIMITS.approvalTtlMinutes * 60_000) : null,
          completedAt: decision.approved ? null : now,
        })
        .returning({ id: orders.id })
      if (!decision.approved) {
        rejected++
        const uncovered = decision.checks.find((c) => c.code === 'LIVE_ENTITLEMENT' && c.outcome === 'fail')
        if (uncovered) {
          uncoveredBuys++
          buyingOff = uncovered.message
        }
        continue
      }
      approved++
      if (awaiting) {
        await audit(db, { userId: agent.userId, actor: 'agent', action: 'agent.order.proposed', targetType: 'order', targetId: row!.id, summary: `Proposed: ${intent.side} $${usd(dec(decision.ticket!.notionalUsd))} of ${intent.productId}. Waiting for your approval.` })
        continue
      }
      // The user may have paused, or a breaker tripped, since this run loaded the agent.
      const [live] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId))
      if (live?.status !== 'active') {
        await db.update(orders).set({ status: 'rejected', error: 'Agent was paused during the run.', completedAt: new Date() }).where(eq(orders.id, row!.id))
        break
      }
      const done = await execute(db, agent, ledger, row!.id, clientOrderId, decision, broker, portfolio)
      portfolio = done.portfolio
      if (done.status === 'submitted') {
        // The order may have traded, or may yet. The book, the day's counters and the exchange balance are all
        // unknown until it settles, so nothing else is evaluated or sent; the next run plans again from the settled book.
        stopped = 'order_outcome_unknown'
        break
      }
      if (done.status === 'filled' || done.status === 'partially_filled') {
        filled++
        if (intent.side === 'BUY') {
          ctx.today.buyCount++
          ctx.today.buyTurnoverUsd = ctx.today.buyTurnoverUsd.plus(decision.ticket!.notionalUsd)
          ctx.lastBuyAt[intent.productId] = now
        }
      }
    }
    const notes: string[] = []
    if (stopped) notes.push('Stopped early: an order was sent and its outcome is not known yet. Nothing more is sent until it is settled.')
    if (buyingOff) {
      // One entry for the run, not one per order: every buy was refused for the same reason. Rejected orders alone would leave the owner guessing why the agent stopped buying.
      const told = `${buyingOff} ${uncoveredBuys === 1 ? '1 buy was' : `${uncoveredBuys} buys were`} not placed on this run. The agent can still sell what it holds.`
      await audit(db, { userId: agent.userId, actor: 'agent', action: 'agent.buying.off', targetType: 'agent', targetId: agentId, summary: told, metadata: { ledger, runId, rejectedBuys: uncoveredBuys, subscriptionActive: ctx.live.subscriptionActive, capitalWithinPlan: ctx.live.capitalWithinPlan, capitalUsd: agent.policy.capitalUsd } })
      notes.push(told)
    }
    return finish({ outcome: intents.length ? 'ok' : 'no_trades', summary: { regime: desk.report.regime, equityUsd: usd(equity), targets, intents: intents.length, approved, rejected, filled, ...(stopped && { stopped }), ...(notes.length > 0 && { note: notes.join(' ') }) } })
  } catch (err) {
    return finish({ outcome: 'error', summary: {}, error: err instanceof Error ? err.message.slice(0, 300) : 'Unknown error' })
  }
}

/** Approve or decline an order that is waiting. Approval re-runs every risk check against current prices first. */
export async function decideOrder(db: Db, userId: string, orderId: string, approve: boolean, now = new Date()): Promise<string> {
  // Claim it atomically so a double click cannot send it twice.
  const [order] = await db
    .update(orders)
    .set({ status: approve ? 'submitted' : 'rejected', completedAt: approve ? null : now })
    .where(and(eq(orders.id, orderId), eq(orders.userId, userId), eq(orders.status, 'awaiting_approval')))
    .returning()
  if (!order) return 'That order is no longer waiting.'
  if (!approve) {
    await audit(db, { userId, actor: 'user', action: 'agent.order.declined', targetType: 'order', targetId: orderId, summary: `Declined ${order.side} ${order.productId}.` })
    return 'Order declined.'
  }
  const fail = async (status: OrderStatus, message: string) => {
    await db.update(orders).set({ status, error: message, completedAt: now }).where(eq(orders.id, orderId))
    return message
  }
  if (order.expiresAt && order.expiresAt < now) return fail('expired', 'That proposal expired. The agent will look again on its next run.')
  const [agent] = await db.select().from(agents).where(and(eq(agents.id, order.agentId), eq(agents.userId, userId)))
  if (!agent) return fail('failed', 'Agent not found.')
  const prepared = await prepare(db, agent, order.ledger, order.createdAt, now, orderId)
  if ('error' in prepared) return fail('failed', prepared.error)
  // Circuit breakers apply to approvals too: losses since the proposal may have crossed a limit.
  const [book] = await db.select().from(ledgers).where(and(eq(ledgers.agentId, agent.id), eq(ledgers.ledger, order.ledger)))
  // The book is marked exactly as a run marks it, so an approval sees the same day start and the same rebase after a resume.
  const halt = book ? checkHalts({ equityUsd: prepared.ctx.equityUsd, ...(await markBook(db, agent, book, prepared.ctx.equityUsd, prepared.portfolio.cashUsd, now)), policy: agent.policy }) : null
  if (halt && order.side === 'BUY') {
    await db.update(agents).set({ status: 'halted', haltReason: halt }).where(eq(agents.id, agent.id))
    await audit(db, { userId, actor: 'agent', action: 'agent.halted', targetType: 'agent', targetId: agent.id, summary: HALT_MESSAGES[halt] })
    return fail('rejected', HALT_MESSAGES[halt])
  }
  // A full exit is re-checked as a full exit: it sells the whole position and only has to clear the exchange minimum.
  const intent: TradeIntent = { productId: order.productId, side: order.side, notionalUsd: dec(order.notionalUsd), closePosition: order.closePosition, reason: order.reason, targetWeight: 0, currentWeight: 0 }
  const decision = evaluateIntent(intent, prepared.ctx)
  if (!decision.approved) {
    await db.update(orders).set({ riskChecks: decision.checks }).where(eq(orders.id, orderId))
    return fail('rejected', decision.checks.find((c) => c.outcome === 'fail')?.message ?? 'The order no longer passes the risk checks.')
  }
  await audit(db, { userId, actor: 'user', action: 'agent.order.approved', targetType: 'order', targetId: orderId, summary: `Approved ${order.side} ${order.productId}.` })
  const done = await execute(db, agent, order.ledger, orderId, order.clientOrderId, decision, prepared.broker, prepared.portfolio)
  return done.status === 'filled' || done.status === 'partially_filled' ? 'Order filled.' : done.status === 'submitted' ? 'Order sent.' : 'The order did not trade inside its price limit.'
}

/**
 * Claim up to `limit` agents that are due, one lease each, so two workers never run the same agent.
 * Agents trading real money come first, then whichever has been due longest (never run counts as longest).
 */
export async function claimDueAgents(db: Db, limit: number, now = new Date()): Promise<string[]> {
  const lease = new Date(now.getTime() + 5 * 60_000)
  const due = and(eq(agents.status, 'active'), or(isNull(agents.nextRunAt), lte(agents.nextRunAt, now)), or(isNull(agents.leaseUntil), lt(agents.leaseUntil, now)))
  const claimed: string[] = []
  while (claimed.length < limit) {
    const candidates = await db
      .select({ id: agents.id })
      .from(agents)
      .where(due)
      .orderBy(sql`(${agents.mode} <> 'paper') desc`, sql`${agents.nextRunAt} asc nulls first`)
      .limit(limit - claimed.length)
    if (!candidates.length) break
    // A candidate another worker took in the meantime is skipped here and no longer due on the next pass.
    for (const { id } of candidates) {
      const [row] = await db.update(agents).set({ leaseUntil: lease }).where(and(eq(agents.id, id), due)).returning({ id: agents.id })
      if (row) claimed.push(row.id)
    }
  }
  return claimed
}

/** Expire stale proposals. */
export async function expireProposals(db: Db, now = new Date()): Promise<void> {
  await db.update(orders).set({ status: 'expired', completedAt: now }).where(and(eq(orders.status, 'awaiting_approval'), lt(orders.expiresAt, now)))
}
