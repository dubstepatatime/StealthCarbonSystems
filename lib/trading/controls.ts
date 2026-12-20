/**
 * The owner's controls over an agent: pause and resume, and the settings that move capital.
 *
 * These are the database half of the desk's server actions. They take the handle and plain
 * values, so they can be exercised without a session; who is asking, and whether they may,
 * is checked by the action before it calls in.
 */
import 'server-only'
import { and, desc, eq } from 'drizzle-orm'
import type { Db } from '@/lib/db/client'
import { agents, equitySnapshots, ledgers } from '@/lib/db/schema'
import { audit } from '@/lib/security/audit'
import { acquireLease, releaseLease } from './engine'
import { dec, maxBig, toDecimalString, ZERO, type Big } from './money'
import type { AgentMode, Ledger, RiskPolicy, RiskProfile } from './types'

const ledgerOf = (mode: AgentMode): Ledger => (mode === 'paper' ? 'paper' : 'live')
/** The scale of the money columns. */
const stored = (value: Big) => toDecimalString(value.round(18))

/**
 * Pause or resume. Resuming an agent that a circuit breaker stopped also marks its active book, so
 * the next run measures the breakers from the equity it finds instead of stopping again on the loss
 * the owner has just reviewed. The action has no prices; the run does the rebase, under the lease.
 * Resuming from a plain pause leaves the breakers as they are.
 */
export async function setAgentStatus(db: Db, input: { userId: string; agentId: string; to: 'active' | 'paused'; ipHash?: string | null }, now = new Date()): Promise<void> {
  const { userId, agentId, to } = input
  await db.transaction(async (tx) => {
    const mine = and(eq(agents.id, agentId), eq(agents.userId, userId))
    const [current] = await tx.select().from(agents).where(mine).for('update')
    if (!current) return
    const afterHalt = to === 'active' && current.status === 'halted'
    await tx.update(agents).set({ status: to, haltReason: null, nextRunAt: to === 'active' ? now : current.nextRunAt }).where(mine)
    if (afterHalt) await tx.update(ledgers).set({ rebaseBreakers: true }).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, ledgerOf(current.mode))))
    const summary = to === 'paused' ? 'Agent paused. No new orders will be placed.' : afterHalt ? 'Agent resumed after a halt. Its circuit breakers restart from the equity at the next run.' : 'Agent resumed.'
    await audit(tx, { userId, actor: 'user', action: to === 'active' ? 'agent.resumed' : 'agent.paused', summary, metadata: afterHalt ? { haltReason: current.haltReason, ledger: ledgerOf(current.mode) } : undefined, ipHash: input.ipHash })
  })
}

export interface SettingsChange {
  policy: RiskPolicy
  riskProfile: RiskProfile
  mode: AgentMode
  cadenceMinutes: number
  riskAcknowledgedAt: Date | null
  riskDisclosureVersion: string | null
  ipHash?: string | null
}

/**
 * Save the agent's settings. A change of capital is added to or taken from the cash of every book.
 *
 * Only the active book, the one the saved mode trades, can refuse it: capital cannot take out more
 * cash than that book holds. The other book takes what it can and stops at zero cash, so positions
 * left on a book that no longer trades never block the owner.
 *
 * A capital change is not a profit or a loss. Each book's peak and day-start equity are scaled by the
 * same factor as its equity, which keeps the drawdown and the day's loss exactly where they were, and
 * the new equity is recorded so the next day does not open at a figure from before the change.
 * There are no prices here: the equity is the last one recorded for the book, or its cash if it has never run.
 */
export async function saveAgentSettings(db: Db, userId: string, agentId: string, change: SettingsChange, now = new Date()): Promise<'saved' | 'busy' | 'capital-in-use'> {
  // Hold the agent's execution lock so no run or approval moves the book while capital changes,
  // and commit the books, the policy and the audit event together or not at all.
  if (!(await acquireLease(db, agentId))) return 'busy'
  try {
    return await db.transaction(async (tx) => {
      const mine = and(eq(agents.id, agentId), eq(agents.userId, userId))
      const [current] = await tx.select().from(agents).where(mine)
      if (!current) return 'busy'
      const delta = dec(change.policy.capitalUsd).minus(current.policy.capitalUsd)
      if (!delta.eq(0)) {
        const books = await tx.select().from(ledgers).where(eq(ledgers.agentId, agentId))
        const active = ledgerOf(change.mode)
        if (books.some((b) => b.ledger === active && dec(b.cashUsd).plus(delta).lt(0))) return 'capital-in-use'
        for (const b of books) {
          const cash = dec(b.cashUsd)
          const applied = maxBig(delta, cash.neg())
          if (applied.eq(0)) continue
          const [last] = await tx
            .select({ equityUsd: equitySnapshots.equityUsd })
            .from(equitySnapshots)
            .where(and(eq(equitySnapshots.agentId, agentId), eq(equitySnapshots.ledger, b.ledger)))
            .orderBy(desc(equitySnapshots.at), desc(equitySnapshots.id))
            .limit(1)
          const equity = last ? dec(last.equityUsd) : cash
          const next = maxBig(equity.plus(applied), ZERO)
          // With no equity there is no ratio to keep; moving the baselines by the amount at least hides nothing.
          const rebased = (baseline: string) => (equity.gt(0) ? dec(baseline).times(next).div(equity) : maxBig(dec(baseline).plus(applied), ZERO))
          await tx
            .update(ledgers)
            .set({ cashUsd: stored(cash.plus(applied)), peakEquityUsd: stored(rebased(b.peakEquityUsd)), dayStartEquityUsd: stored(rebased(b.dayStartEquityUsd)) })
            .where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, b.ledger)))
          if (last) await tx.insert(equitySnapshots).values({ agentId, ledger: b.ledger, at: now, equityUsd: stored(next), cashUsd: stored(cash.plus(applied)) })
        }
      }
      await tx
        .update(agents)
        .set({ policy: change.policy, riskProfile: change.riskProfile, mode: change.mode, cadenceMinutes: change.cadenceMinutes, riskAcknowledgedAt: change.riskAcknowledgedAt, riskDisclosureVersion: change.riskDisclosureVersion })
        .where(mine)
      await audit(tx, { userId, actor: 'user', action: 'agent.settings.changed', summary: `Settings saved: ${change.mode} mode, ${change.riskProfile} profile, $${change.policy.capitalUsd} capital.`, metadata: { mode: change.mode, profile: change.riskProfile, capitalUsd: change.policy.capitalUsd }, ipHash: change.ipHash })
      return 'saved' as const
    })
  } finally {
    await releaseLease(db, agentId)
  }
}
