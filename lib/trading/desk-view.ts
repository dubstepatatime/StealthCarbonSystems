/**
 * What the desk shows about money, plans and modes. Pure: the page loads the rows and the prices, and
 * these functions decide what to say. Every string returned here is rendered as text.
 */
import { effectivePlan, type PlanId } from '@/lib/billing/plans'
import { formatDateTime, formatUsd } from '@/lib/format'
import { dec } from './money'
import { buyingBlockedBy } from './risk'
import type { AgentMode, AgentPortfolio, Ledger } from './types'

export interface Holding {
  id: string
  /** Quantity held, as stored. */
  qty: string
  costUsd: number
  /** At the current price, or null when there is no price. */
  valueUsd: number | null
}

export interface DeskBook {
  /** The book's cash, to two decimals. */
  cashUsd: string
  holdings: Holding[]
  /**
   * The desk's big figure. It is the book's equity when every holding has a price. When one has none it is
   * the cash alone, labelled as cash and noted, so a missing price never reads as a loss.
   */
  headline: { figure: string; label: string | null; note: string | null }
}

/**
 * The active book as the desk shows it.
 *
 * `opened` is false before the book's first run (the first switch to a live mode): there is no row yet,
 * and that run opens the book with the agent's capital as cash, so the capital is what is shown, not $0.00.
 */
export function deskBook(input: { opened: boolean; portfolio: AgentPortfolio; capitalUsd: string; prices: ReadonlyMap<string, number | null | undefined> }): DeskBook {
  const cashUsd = (input.opened ? input.portfolio.cashUsd : dec(input.capitalUsd)).toFixed(2)
  const holdings = Object.entries(input.portfolio.positions).map(([id, p]) => {
    const price = input.prices.get(id)
    return { id, qty: p.qty.toFixed(), costUsd: Number(p.costUsd.toFixed(2)), valueUsd: price != null && Number.isFinite(price) ? Number(p.qty.toFixed()) * price : null }
  })
  if (holdings.some((h) => h.valueUsd == null)) {
    return { cashUsd, holdings, headline: { figure: formatUsd(cashUsd), label: 'cash', note: 'Prices unavailable. Holdings are not counted.' } }
  }
  const equity = Number(cashUsd) + holdings.reduce((sum, h) => sum + (h.valueUsd ?? 0), 0)
  return { cashUsd, holdings, headline: { figure: formatUsd(equity), label: null, note: null } }
}

/**
 * What the desk says when the agent is in a live mode but the plan no longer covers new buys: the
 * subscription lapsed or ended, or the capital is above the plan's live limit after a downgrade. Null when
 * the plan covers it, and in paper mode. Worked out as the engine works it out (effectivePlan, and the
 * agent's capital against the plan's limit), so the desk says what the next run will do.
 */
export function planNotice(agent: { mode: AgentMode; policy: { capitalUsd: string } }, sub: { plan: PlanId; status: string } | null | undefined): string | null {
  if (agent.mode === 'paper') return null
  const plan = effectivePlan(sub)
  const blocked = buyingBlockedBy({ subscriptionActive: plan.liveTrading, capitalWithinPlan: dec(agent.policy.capitalUsd).lte(plan.maxCapitalUsd) })
  if (!blocked) return null
  const toBuyAgain = plan.liveTrading ? `To buy again, lower capital to ${formatUsd(plan.maxCapitalUsd)} or less, or upgrade your plan.` : 'To buy again, renew your plan.'
  return `${blocked} The agent can still sell what it holds. ${toBuyAgain} You can also switch to paper, which stops live trading.`
}

const MODES: { value: AgentMode; label: string }[] = [
  { value: 'paper', label: 'Paper — simulated fills, no real orders' },
  { value: 'approval', label: 'Approve each trade — real orders after your OK' },
  { value: 'auto', label: 'Automatic — real orders inside your limits' },
]

/**
 * The Mode choices. A live mode is offered only when its prerequisites are in place, except the mode the
 * agent is in now: a form leaves out a selected option that is disabled, so the save would carry no mode and
 * fail as invalid input. Left enabled, it is sent, and the server says which prerequisite is missing.
 */
export function modeOptions(current: AgentMode, liveReady: boolean): { value: AgentMode; label: string; disabled: boolean }[] {
  return MODES.map((m) => ({ ...m, disabled: m.value !== 'paper' && m.value !== current && !liveReady }))
}

/** The line under an order: when it was made, and which book it belongs to. */
export function orderMeta(order: { createdAt: Date; ledger: Ledger }): string {
  return `${formatDateTime(order.createdAt)} · ${order.ledger === 'live' ? 'live' : 'paper'}`
}
