/**
 * What the desk tells its owner about approvals and runs.
 *
 * An action reports its outcome as a fixed code in the query string, and the page turns the code into
 * a fixed sentence. What varies (why an order was refused, why a run was skipped) is read here from the
 * owner's own rows, never from the request.
 */
import 'server-only'
import { and, desc, eq, gt, isNull, or } from 'drizzle-orm'
import type { Db } from '@/lib/db/client'
import { agentRuns, orders } from '@/lib/db/schema'
import { formatDateTime } from '@/lib/format'
import { expireProposals, type DecisionCode, type TickResult } from './engine'

export type Order = typeof orders.$inferSelect
export type AgentRun = typeof agentRuns.$inferSelect

/**
 * Why an order did not trade: the reason stored on it, or else the first risk check it failed.
 * For a live order still unsettled, the fixed reason the engine stored on it (outcome unknown, or a fill
 * it could not book), which is why no new live orders are sent.
 * Null for an order that traded or is waiting, and for one that carries no reason.
 */
export function orderReason(order: Pick<Order, 'status' | 'error' | 'riskChecks'>): string | null {
  if (order.status === 'submitted') return order.error ?? null
  if (order.status !== 'rejected' && order.status !== 'failed' && order.status !== 'expired' && order.status !== 'cancelled') return null
  return order.error ?? order.riskChecks.find((c) => c.outcome === 'fail')?.message ?? null
}

/**
 * The proposals the owner can still approve, newest first. Ones that ran out of time are expired on
 * the way, so the desk never lists as waiting an order that an approval could only turn into "expired".
 */
export async function waitingProposals(db: Db, userId: string, agentId: string, now = new Date()): Promise<Order[]> {
  await expireProposals(db, now, userId)
  return db
    .select()
    .from(orders)
    .where(and(eq(orders.userId, userId), eq(orders.agentId, agentId), eq(orders.status, 'awaiting_approval'), or(isNull(orders.expiresAt), gt(orders.expiresAt, now))))
    .orderBy(desc(orders.createdAt))
}

/** One of the owner's own orders, or nothing. The id may come from a request: it only ever selects a row of this user. */
export async function ownOrder(db: Db, userId: string, orderId: string): Promise<Order | undefined> {
  const [row] = await db.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
  return row
}

/** The agent's most recent run of any kind, scheduled or started by the owner. */
export async function latestRun(db: Db, agentId: string): Promise<AgentRun | undefined> {
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.agentId, agentId)).orderBy(desc(agentRuns.startedAt), desc(agentRuns.finishedAt)).limit(1)
  return row
}

/**
 * Decisions that end with a reason kept on the order which the fixed message alone does not give. An
 * order that was no longer waiting says why on its row: replaced by a newer proposal, expired, declined.
 */
const REASON_ON_ORDER: ReadonlySet<DecisionCode> = new Set<DecisionCode>(['rejected', 'failed', 'cancelled', 'not-waiting'])

/**
 * Where the desk goes after a decision: its fixed message code and, when the order was refused, did not
 * trade or was no longer waiting, the order whose stored reason the page shows with the message.
 */
export function decisionMessage(code: DecisionCode, orderId: string): { msg: `decide-${DecisionCode}`; order?: string } {
  return REASON_ON_ORDER.has(code) ? { msg: `decide-${code}`, order: orderId } : { msg: `decide-${code}` }
}

export type RunMessageCode = 'ran-traded' | 'ran-proposed' | 'ran-no-trades' | 'run-unsettled' | 'run-skipped' | 'halted' | 'run-error' | 'run-error-partial'

/**
 * The fixed message code for a run its owner started. A run counts as having traded only when an order
 * filled, and a run that failed after a fill says so instead of "nothing was traded".
 */
export function runMessageCode({ outcome, summary }: Pick<TickResult, 'outcome' | 'summary'>): RunMessageCode {
  const filled = summary.filled ?? 0
  if (outcome === 'error') return filled > 0 ? 'run-error-partial' : 'run-error'
  if (outcome === 'halted') return 'halted'
  if (outcome === 'skipped') return 'run-skipped'
  if (summary.stopped) return 'run-unsettled'
  if (filled > 0) return 'ran-traded'
  return (summary.proposed ?? 0) > 0 ? 'ran-proposed' : 'ran-no-trades'
}

/** A run's outcome in a few words. The run's note says why, and for a failed run whether anything had filled. */
export function describeRun({ outcome, summary }: Pick<AgentRun, 'outcome' | 'summary'>): string {
  if (outcome === 'skipped') return 'skipped'
  if (outcome === 'halted') return 'stopped by a circuit breaker'
  if (outcome === 'error') return 'failed'
  if (outcome === 'no_trades') return 'finished, no trades needed'
  const parts = [`${summary.intents ?? 0} planned`, `${summary.filled ?? 0} filled`]
  if (summary.proposed) parts.push(`${summary.proposed} waiting for you`)
  if (summary.rejected) parts.push(`${summary.rejected} refused`)
  return `finished: ${parts.join(', ')}`
}

/** The desk's "Last run" line: when the run ended, how, and its note when it has one. Plain text, rendered as text. */
export function lastRunLine(run: Pick<AgentRun, 'finishedAt' | 'outcome' | 'summary'>): string {
  return `Last run ${formatDateTime(run.finishedAt)}: ${describeRun(run)}.${run.summary.note ? ` ${run.summary.note}` : ''}`
}
