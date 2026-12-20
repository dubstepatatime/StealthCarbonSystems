/**
 * What the desk shows about money, plans and modes: the headline figure, the notice when the plan no longer
 * covers a live agent, the Mode choices, and the book named on each order.
 */
import { describe, expect, it } from 'vitest'
import { deskBook, modeOptions, orderMeta, planNotice } from '@/lib/trading/desk-view'
import { defaultPolicy } from '@/lib/trading/limits'
import { dec } from '@/lib/trading/money'
import type { AgentMode, AgentPortfolio } from '@/lib/trading/types'

/** $747 of cash and 0.004 BTC that cost $253. */
const invested: AgentPortfolio = { cashUsd: dec('747'), positions: { 'BTC-USD': { qty: dec('0.004'), costUsd: dec('253') } } }

describe('the desk headline', () => {
  it('is the equity when every holding has a price', () => {
    const book = deskBook({ opened: true, portfolio: invested, capitalUsd: '1000', prices: new Map([['BTC-USD', 62_500]]) })
    expect(book.headline).toEqual({ figure: '$997.00', label: null, note: null })
    expect(book.cashUsd).toBe('747.00')
    expect(book.holdings).toEqual([{ id: 'BTC-USD', qty: '0.004', costUsd: 253, valueUsd: 250 }])
  })

  it('is the cash alone, labelled as cash, when a holding has no price, so it never reads as a loss', () => {
    for (const prices of [new Map<string, number | null>(), new Map([['BTC-USD', null]])]) {
      const book = deskBook({ opened: true, portfolio: invested, capitalUsd: '1000', prices })
      expect(book.headline).toEqual({ figure: '$747.00', label: 'cash', note: 'Prices unavailable. Holdings are not counted.' })
      expect(book.holdings[0]!.valueUsd).toBeNull()
    }
  })

  it('shows the capital as cash before the book has its first run, not $0.00', () => {
    // A live book has no row until its first run; loadPortfolio reads that as no cash and no positions.
    const unopened: AgentPortfolio = { cashUsd: dec(0), positions: {} }
    const book = deskBook({ opened: false, portfolio: unopened, capitalUsd: '1000', prices: new Map() })
    expect(book.cashUsd).toBe('1000.00')
    expect(book.headline).toEqual({ figure: '$1,000.00', label: null, note: null })
  })
})

describe('the notice when the plan no longer covers a live agent', () => {
  const live = (capitalUsd: number, mode: AgentMode = 'auto') => ({ mode, policy: defaultPolicy('conservative', capitalUsd) })

  it('says buying is off, the agent can still sell, and to renew, when there is no active subscription', () => {
    const lapsed = 'Buying is off: live trading needs an active subscription. The agent can still sell what it holds. To buy again, renew your plan. You can also switch to paper, which stops live trading.'
    expect(planNotice(live(1_000), null)).toBe(lapsed)
    expect(planNotice(live(1_000), { plan: 'pilot', status: 'past_due' })).toBe(lapsed)
    expect(planNotice(live(1_000, 'approval'), { plan: 'desk', status: 'canceled' })).toBe(lapsed)
  })

  it("names the plan's live limit when the capital is above it", () => {
    expect(planNotice(live(10_000), { plan: 'pilot', status: 'active' })).toBe(
      "Buying is off: the agent's capital is above your plan's limit. The agent can still sell what it holds. To buy again, lower capital to $2,500.00 or less, or upgrade your plan. You can also switch to paper, which stops live trading.",
    )
  })

  it('says nothing when the plan covers the agent, or in paper mode', () => {
    expect(planNotice(live(2_500), { plan: 'pilot', status: 'active' })).toBeNull()
    expect(planNotice(live(25_000, 'approval'), { plan: 'desk', status: 'trialing' })).toBeNull()
    expect(planNotice(live(10_000, 'paper'), null)).toBeNull()
  })
})

describe('the Mode choices', () => {
  const disabled = (current: AgentMode, liveReady: boolean) => modeOptions(current, liveReady).filter((m) => m.disabled).map((m) => m.value)

  it('keep the mode the agent is in selectable when live prerequisites lapse, so a save always sends a mode', () => {
    expect(disabled('auto', false)).toEqual(['approval'])
    expect(disabled('approval', false)).toEqual(['auto'])
  })

  it('offer a live mode the agent is not in only when its prerequisites are in place', () => {
    expect(disabled('paper', false)).toEqual(['approval', 'auto'])
    expect(disabled('paper', true)).toEqual([])
    expect(disabled('auto', true)).toEqual([])
  })
})

describe('an order line', () => {
  it('names the book the order belongs to', () => {
    const at = new Date('2026-12-20T13:05:00Z')
    expect(orderMeta({ createdAt: at, ledger: 'paper' })).toBe('2026-12-20 13:05 UTC · paper')
    expect(orderMeta({ createdAt: at, ledger: 'live' })).toBe('2026-12-20 13:05 UTC · live')
  })
})
