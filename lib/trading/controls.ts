/**
 * The owner's controls over an agent: pause and resume, and the settings that move capital.
 *
 * These are the database half of the desk's server actions. They take the handle and plain
 * values, so they can be exercised without a session; who is asking, and whether they may,
 * is checked by the action before it calls in.
 */
import 'server-only'
import { and, desc, eq } from 'drizzle-orm'
import type { Plan } from '@/lib/billing/plans'
import type { Db } from '@/lib/db/client'
import { agents, equitySnapshots, ledgers, positions } from '@/lib/db/schema'
import { audit } from '@/lib/security/audit'
import { settleCapital } from './capital'
import { isRiskAcknowledged, RISK_DISCLOSURE_VERSION } from './disclosure'
import { acquireLease, releaseLease } from './engine'
import { defaultPolicy, parseRiskPolicy, PolicyError } from './limits'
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
  /** The owner's plan as it is now. Its capital limit applies to the live modes; paper mode has the free plan's. */
  plan: Pick<Plan, 'maxCapitalUsd'>
  riskProfile: RiskProfile
  /** The capital the owner asked for, a plain decimal. The policy is the profile's defaults at this capital. */
  capitalUsd: string
  mode: AgentMode
  /** The owner ticked the risk acknowledgement on this save. */
  acknowledge: boolean
  ipHash?: string | null
}

/**
 * `capital`: outside the limit for the plan and the mode saved. `invalid`: any other policy error.
 * `need-ack`: a live mode, without an acknowledgement of the current disclosure on record or given now.
 */
export type SettingsOutcome = 'saved' | 'busy' | 'capital' | 'invalid' | 'need-ack'

/**
 * Save the agent's settings. Each book records the capital it is funded with, and every save settles each
 * book against the new capital, even when the capital is unchanged: a book that could not give back all of
 * an earlier cut may still owe some of it.
 *
 * The capital limit depends on the mode being saved (see `capitalLimitUsd`), so an owner whose capital is
 * above a downgraded plan's live limit can still switch to paper, or lower capital, instead of having every
 * save refused.
 *
 * No book refuses a save. A capital above a book's funding is added to its cash in full, so afterwards no book
 * is funded with less than the capital. Otherwise the book is settled as a mark settles it (`settleCapital`):
 * it pays from its cash what it holds above the new capital, at most its funding above it, and stops at zero
 * cash, keeping the rest of its funding on record; with no position left, a loss against the funding is
 * realised and written off. A save never takes more cash than the book owes at the new capital. A book that
 * still owes buys nothing until its marks have paid it from the cash its sales raise (see the engine's
 * markBook), and it can always sell. So an owner can always save a capital the plan allows, and the agent can
 * always manage what the book holds.
 *
 * A capital change is not a profit or a loss. Each book's peak and day-start equity are scaled by the
 * same factor as its equity, which keeps the drawdown and the day's loss exactly where they were, and
 * the new equity is recorded so the next day does not open at a figure from before the change.
 * There are no prices here: the equity of a book with no position is its cash; of one with a position, the
 * last equity recorded for it, or its cash if it has never run.
 *
 * The risk acknowledgement is recorded only when one is taken: the owner ticked it and none of the current
 * disclosure is on record. A save never touches one already recorded, so an acknowledgement of an older
 * version keeps that version and date, and does not count for a live mode.
 */
export async function saveAgentSettings(db: Db, userId: string, agentId: string, change: SettingsChange, now = new Date()): Promise<SettingsOutcome> {
  let policy: RiskPolicy
  try {
    policy = parseRiskPolicy(defaultPolicy(change.riskProfile, change.capitalUsd), change.plan, change.mode)
  } catch (err) {
    return err instanceof PolicyError && err.field === 'capitalUsd' ? 'capital' : 'invalid'
  }
  // Hold the agent's execution lock so no run or approval moves the book while capital changes,
  // and commit the books, the policy and the audit event together or not at all.
  if (!(await acquireLease(db, agentId))) return 'busy'
  try {
    return await db.transaction(async (tx) => {
      const mine = and(eq(agents.id, agentId), eq(agents.userId, userId))
      const [current] = await tx.select().from(agents).where(mine)
      if (!current) return 'busy'
      const acknowledged = isRiskAcknowledged(current)
      const taken = !acknowledged && change.acknowledge
      if (change.mode !== 'paper' && !acknowledged && !taken) return 'need-ack'
      const capital = dec(policy.capitalUsd)
      const books = await tx.select().from(ledgers).where(eq(ledgers.agentId, agentId))
      for (const b of books) {
        const cash = dec(b.cashUsd)
        const book = and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, b.ledger))
        const [last] = await tx
          .select({ equityUsd: equitySnapshots.equityUsd })
          .from(equitySnapshots)
          .where(and(eq(equitySnapshots.agentId, agentId), eq(equitySnapshots.ledger, b.ledger)))
          .orderBy(desc(equitySnapshots.at), desc(equitySnapshots.id))
          .limit(1)
        if (capital.gt(b.capitalUsd)) {
          // A raise above the funding is added in full.
          const added = capital.minus(b.capitalUsd)
          const equity = last ? dec(last.equityUsd) : cash
          const next = maxBig(equity.plus(added), ZERO)
          // With no equity there is no ratio to keep; moving the baselines by the amount at least hides nothing.
          const rebased = (baseline: string) => (equity.gt(0) ? dec(baseline).times(next).div(equity) : maxBig(dec(baseline).plus(added), ZERO))
          await tx.update(ledgers).set({ cashUsd: stored(cash.plus(added)), capitalUsd: stored(capital), peakEquityUsd: stored(rebased(b.peakEquityUsd)), dayStartEquityUsd: stored(rebased(b.dayStartEquityUsd)) }).where(book)
          if (last) await tx.insert(equitySnapshots).values({ agentId, ledger: b.ledger, at: now, equityUsd: stored(next), cashUsd: stored(cash.plus(added)) })
          continue
        }
        const held = (await tx.select({ qty: positions.qty }).from(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, b.ledger)))).some((p) => dec(p.qty).gt(0))
        // With no position the equity is the cash, exactly; with one, there are no prices here, so the last mark's.
        const equity = held && last ? dec(last.equityUsd) : cash
        const s = settleCapital({ capitalUsd: dec(b.capitalUsd), settingUsd: capital, equityUsd: equity, cashUsd: cash, holdsPosition: held })
        if (s.paidUsd.eq(0) && s.capitalUsd.eq(b.capitalUsd)) continue
        await tx
          .update(ledgers)
          .set({ cashUsd: stored(s.cashUsd), capitalUsd: stored(s.capitalUsd), peakEquityUsd: stored(s.rebase(dec(b.peakEquityUsd))), dayStartEquityUsd: stored(s.rebase(dec(b.dayStartEquityUsd))) })
          .where(book)
        if (last && s.paidUsd.gt(0)) await tx.insert(equitySnapshots).values({ agentId, ledger: b.ledger, at: now, equityUsd: stored(s.equityUsd), cashUsd: stored(s.cashUsd) })
      }
      await tx
        .update(agents)
        .set({ policy, riskProfile: change.riskProfile, mode: change.mode, ...(taken ? { riskAcknowledgedAt: now, riskDisclosureVersion: RISK_DISCLOSURE_VERSION } : {}) })
        .where(mine)
      await audit(tx, { userId, actor: 'user', action: 'agent.settings.changed', summary: `Settings saved: ${change.mode} mode, ${change.riskProfile} profile, $${policy.capitalUsd} capital.`, metadata: { mode: change.mode, profile: change.riskProfile, capitalUsd: policy.capitalUsd }, ipHash: change.ipHash })
      return 'saved' as const
    })
  } finally {
    await releaseLease(db, agentId)
  }
}
