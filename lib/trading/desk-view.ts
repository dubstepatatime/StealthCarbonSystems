/**
 * What the desk shows about money, plans and modes, the desk report's gaps, and the Coinbase link. Pure:
 * the page loads the rows and the prices, and these functions decide what to say. Every string returned
 * here is rendered as text.
 */
import { effectivePlan, type PlanId } from '@/lib/billing/plans'
import type { ConnectionView } from '@/lib/coinbase/connection'
import { formatDateTime, formatUsd } from '@/lib/format'
import { instrumentById, instrumentBySymbol } from '@/lib/markets/instruments'
import { dec, maxBig, minBig, ZERO } from './money'
import { buyingBlockedBy } from './risk'
import type { AgentMode, AgentPortfolio, AgentStatus, Ledger } from './types'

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
  /** The book's equity to two decimals when every holding has a price, else null. */
  equityUsd: string | null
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
    return { cashUsd, holdings, headline: { figure: formatUsd(cashUsd), label: 'cash', note: 'Prices unavailable. Holdings are not counted.' }, equityUsd: null }
  }
  const equity = Number(cashUsd) + holdings.reduce((sum, h) => sum + (h.valueUsd ?? 0), 0)
  return { cashUsd, holdings, headline: { figure: formatUsd(equity), label: null, note: null }, equityUsd: equity.toFixed(2) }
}

/**
 * What the desk says when the agent is in a live mode but the plan no longer covers new buys: the
 * subscription lapsed or ended, or the capital is above the plan's live limit after a downgrade. Null when
 * the plan covers it, and in paper mode. Worked out as the engine works it out (effectivePlan, and the
 * agent's capital against the plan's limit), so the desk says what the next run will do.
 *
 * It says the agent can still sell only when a live sell would pass the gates the plan does not touch,
 * checked in the engine's order: platform trading on, the agent active, a Coinbase link that is not
 * waiting to be renewed and carries the trade permission (the engine's brokerConnected and brokerCanTrade),
 * and no earlier live order still unsettled (the engine sends nothing new, sells included, until it is).
 */
export function planNotice(
  agent: { mode: AgentMode; status: AgentStatus; policy: { capitalUsd: string } },
  sub: { plan: PlanId; status: string } | null | undefined,
  sell: SellGates,
): string | null {
  if (agent.mode === 'paper') return null
  const plan = effectivePlan(sub)
  const blocked = buyingBlockedBy({ subscriptionActive: plan.liveTrading, capitalWithinPlan: dec(agent.policy.capitalUsd).lte(plan.maxCapitalUsd) })
  if (!blocked) return null
  const toBuyAgain = plan.liveTrading ? `To buy again, lower capital to ${formatUsd(plan.maxCapitalUsd)} or less, or upgrade your plan.` : 'To buy again, renew your plan.'
  return `${blocked} ${sellLine(agent.status, sell)} ${toBuyAgain} You can also switch to paper, which stops live trading.`
}

/** What a live sell needs besides an active agent. `unsettledLiveOrder`: a live order is still `submitted`. */
interface SellGates {
  link: Pick<ConnectionView, 'linked' | 'needsReauth' | 'canTrade'>
  platformHalted: boolean
  unsettledLiveOrder: boolean
}

function sellLine(status: AgentStatus, { link, platformHalted, unsettledLiveOrder }: SellGates): string {
  if (platformHalted) return 'The agent cannot sell while trading is stopped platform-wide.'
  if (status === 'paused') return 'The agent cannot sell while it is paused.'
  if (status !== 'active') return 'The agent cannot sell while it is halted.'
  if (!link.linked || link.needsReauth || !link.canTrade) return 'The agent cannot sell until Coinbase is linked again.'
  if (unsettledLiveOrder) return 'The agent cannot sell until an earlier order is settled.'
  return 'The agent can still sell what it holds.'
}

/**
 * The warning for a book funded with more than the agent's capital: a cut its cash could not pay when it was
 * saved. Null when it holds the capital or less, or has no row yet (it opens at the capital).
 *
 * `equityUsd` is the book's equity when every holding is priced (else null). With it, the line promises no
 * more than the book holds above the capital, as the next mark works it out: a loss against the funding is
 * written off there, not returned by sales. Without it, the line uses the funding alone.
 */
export function capitalOwedLine(book: { capitalUsd: string } | undefined, policyCapitalUsd: string, equityUsd: string | null = null): string | null {
  if (!book) return null
  let owed = dec(book.capitalUsd).minus(policyCapitalUsd)
  if (equityUsd != null) owed = minBig(owed, maxBig(dec(equityUsd).minus(policyCapitalUsd), ZERO))
  if (!owed.gt(0)) return null
  return `This book holds ${formatUsd(owed.round(2, 3).toFixed(2))} more than the capital you set. The agent buys nothing until its sales have returned it.`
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

/** A missing input by its display name: an instrument id ('vix') or a product id ('BTC-USD'), else as stored. */
const inputName = (id: string) => instrumentById(id)?.name ?? instrumentBySymbol(id)?.name ?? id

/**
 * Which market data the desk report was built without, or null when it had everything. `regimeHeld` is
 * the report's own (getDeskReport): the volatility index, or every equity index, was missing, so the
 * regime is held at risk-off. Some equity indices or a product missing do not hold it, and the line does
 * not say they do.
 */
export function missingDataLine(missingInputs: readonly string[], regimeHeld: boolean): string | null {
  if (missingInputs.length === 0) return null
  const line = `Market data was unavailable when this report was built: ${missingInputs.map(inputName).join(', ')}.`
  return regimeHeld ? `${line} Without the volatility index or the equity indices, the agent is held to the most cautious regime (risk-off).` : line
}

/** What the desk says when the AI analyst took no part in the report. Fixed: the stored reason is never shown. */
export function analystLine(analystUsed: boolean): string | null {
  return analystUsed ? null : 'Rules only: the AI analyst was not available for this report.'
}

/**
 * The Coinbase tile's status. A link whose stored token can no longer be read has not expired at
 * Coinbase: it needs linking again, and says so.
 */
export function linkStatus(link: Pick<ConnectionView, 'linked' | 'needsReauth' | 'renewal'>): { label: string; color: 'green' | 'cool-gray'; note: string | null } {
  if (!link.linked) return { label: 'Not linked', color: 'cool-gray', note: null }
  if (link.renewal === 'undecryptable') return { label: 'Needs renewing', color: 'cool-gray', note: 'Link needs renewing: link Coinbase again.' }
  if (link.needsReauth) return { label: 'Link expired', color: 'cool-gray', note: null }
  return { label: 'Linked', color: 'green', note: null }
}
