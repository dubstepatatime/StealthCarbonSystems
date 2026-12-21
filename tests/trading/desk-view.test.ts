/**
 * What the desk shows about money, plans and modes: the headline figure, the notice when the plan no longer
 * covers a live agent, the Mode choices, the book named on each order, the desk report's gaps, and the
 * Coinbase link's state.
 */
import { describe, expect, it } from 'vitest'
import { analystLine, capitalOwedLine, deskBook, linkStatus, missingDataLine, modeOptions, orderMeta, planNotice } from '@/lib/trading/desk-view'
import { defaultPolicy } from '@/lib/trading/limits'
import { dec } from '@/lib/trading/money'
import type { AgentMode, AgentPortfolio, AgentStatus } from '@/lib/trading/types'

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

  it('gives the equity for the capital line only when every holding has a price', () => {
    expect(deskBook({ opened: true, portfolio: invested, capitalUsd: '1000', prices: new Map([['BTC-USD', 62_500]]) }).equityUsd).toBe('997.00')
    expect(deskBook({ opened: true, portfolio: invested, capitalUsd: '1000', prices: new Map() }).equityUsd).toBeNull()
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
  const live = (capitalUsd: number, mode: AgentMode = 'auto', status: AgentStatus = 'active') => ({ mode, status, policy: defaultPolicy('conservative', capitalUsd) })
  /** A Coinbase link that can trade, with platform trading on and no live order unsettled: what a sell needs besides an active agent. */
  const canSell = { link: { linked: true, needsReauth: false, canTrade: true }, platformHalted: false, unsettledLiveOrder: false }
  const lapsed = (sells: string) => `Buying is off: live trading needs an active subscription. ${sells} To buy again, renew your plan. You can also switch to paper, which stops live trading.`

  it('says buying is off, the agent can still sell, and to renew, when there is no active subscription', () => {
    const notice = lapsed('The agent can still sell what it holds.')
    expect(planNotice(live(1_000), null, canSell)).toBe(notice)
    expect(planNotice(live(1_000), { plan: 'pilot', status: 'past_due' }, canSell)).toBe(notice)
    expect(planNotice(live(1_000, 'approval'), { plan: 'desk', status: 'canceled' }, canSell)).toBe(notice)
  })

  it("names the plan's live limit when the capital is above it", () => {
    expect(planNotice(live(10_000), { plan: 'pilot', status: 'active' }, canSell)).toBe(
      "Buying is off: the agent's capital is above your plan's limit. The agent can still sell what it holds. To buy again, lower capital to $2,500.00 or less, or upgrade your plan. You can also switch to paper, which stops live trading.",
    )
  })

  it('does not say the agent can sell when the Coinbase link needs renewing or cannot trade, and says to link again', () => {
    const notice = lapsed('The agent cannot sell until Coinbase is linked again.')
    expect(planNotice(live(1_000), null, { ...canSell, link: { linked: true, needsReauth: true, canTrade: false } })).toBe(notice)
    expect(planNotice(live(1_000), null, { ...canSell, link: { linked: true, needsReauth: false, canTrade: false } })).toBe(notice)
    expect(planNotice(live(1_000), null, { ...canSell, link: { linked: false, needsReauth: false, canTrade: false } })).toBe(notice)
  })

  it('does not say the agent can sell while it is paused or halted, or while platform trading is stopped', () => {
    expect(planNotice(live(1_000, 'auto', 'paused'), null, canSell)).toBe(lapsed('The agent cannot sell while it is paused.'))
    expect(planNotice(live(1_000, 'auto', 'halted'), null, canSell)).toBe(lapsed('The agent cannot sell while it is halted.'))
    expect(planNotice(live(1_000), null, { ...canSell, platformHalted: true })).toBe(lapsed('The agent cannot sell while trading is stopped platform-wide.'))
    for (const notice of [
      planNotice(live(1_000, 'auto', 'paused'), null, canSell),
      planNotice(live(1_000, 'auto', 'halted'), null, { ...canSell, link: { linked: true, needsReauth: true, canTrade: false } }),
    ]) expect(notice).not.toContain('can still sell')
  })

  it('does not say the agent can sell while an earlier live order is unsettled, and says why', () => {
    const notice = planNotice(live(1_000), null, { ...canSell, unsettledLiveOrder: true })
    expect(notice).toBe(lapsed('The agent cannot sell until an earlier order is settled.'))
    expect(notice).not.toContain('can still sell')
  })

  it('says nothing when the plan covers the agent, or in paper mode', () => {
    expect(planNotice(live(2_500), { plan: 'pilot', status: 'active' }, canSell)).toBeNull()
    expect(planNotice(live(25_000, 'approval'), { plan: 'desk', status: 'trialing' }, canSell)).toBeNull()
    expect(planNotice(live(10_000, 'paper'), null, canSell)).toBeNull()
  })
})

describe('the warning when the book holds more capital than the agent is set to', () => {
  it('says how much the book is returning and that the agent buys nothing until its sales return it', () => {
    expect(capitalOwedLine({ capitalUsd: '8000' }, '2500')).toBe(
      'This book holds $5,500.00 more than the capital you set. The agent buys nothing until its sales have returned it.',
    )
  })

  it('promises no more than the book is worth above the capital, when every holding is priced', () => {
    // Funded with $20,000, worth $8,000, at a capital of $2,500: sales can return $5,500, not $17,500.
    expect(capitalOwedLine({ capitalUsd: '20000' }, '2500', '8000')).toBe(
      'This book holds $5,500.00 more than the capital you set. The agent buys nothing until its sales have returned it.',
    )
    // Worth more than its funding: the funding above the capital is what is owed.
    expect(capitalOwedLine({ capitalUsd: '8000' }, '2500', '9000')).toBe(
      'This book holds $5,500.00 more than the capital you set. The agent buys nothing until its sales have returned it.',
    )
    // Worth the capital or less: nothing is owed.
    expect(capitalOwedLine({ capitalUsd: '8000' }, '2500', '2500')).toBeNull()
    expect(capitalOwedLine({ capitalUsd: '8000' }, '2500', '1800')).toBeNull()
  })

  it('uses the funding alone when the equity is not known with every holding priced', () => {
    expect(capitalOwedLine({ capitalUsd: '20000' }, '2500', null)).toBe(
      'This book holds $17,500.00 more than the capital you set. The agent buys nothing until its sales have returned it.',
    )
  })

  it('says nothing when the book holds the capital or less, or has not been opened', () => {
    expect(capitalOwedLine({ capitalUsd: '2500' }, '2500')).toBeNull()
    expect(capitalOwedLine({ capitalUsd: '2000' }, '2500')).toBeNull()
    expect(capitalOwedLine(undefined, '2500')).toBeNull()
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

describe('the line about market data the report was built without (markets-02)', () => {
  const HELD = ' Without the volatility index or the equity indices, the agent is held to the most cautious regime (risk-off).'

  it('names a missing regime input and says the agent is held to the most cautious regime', () => {
    expect(missingDataLine(['vix', 'spx', 'BTC-USD'], true)).toBe(`Market data was unavailable when this report was built: VIX volatility, S&P 500, Bitcoin.${HELD}`)
  })

  it('names a missing product by its display name, and says nothing about the regime', () => {
    expect(missingDataLine(['BTC-USD'], false)).toBe('Market data was unavailable when this report was built: Bitcoin.')
    // some equity indices missing still leaves the regime read from the others
    expect(missingDataLine(['dax', 'hsi'], false)).toBe('Market data was unavailable when this report was built: DAX, Hang Seng.')
  })

  it('shows an input it has no name for as stored', () => {
    expect(missingDataLine(['DOGE-USD'], false)).toBe('Market data was unavailable when this report was built: DOGE-USD.')
  })

  it('is absent when nothing was missing', () => {
    expect(missingDataLine([], false)).toBeNull()
  })
})

describe('the line about the AI analyst (gap-09)', () => {
  it('says the report is rules only when the analyst took no part, in one fixed sentence', () => {
    expect(analystLine(false)).toBe('Rules only: the AI analyst was not available for this report.')
  })

  it('is absent when the analyst took part', () => {
    expect(analystLine(true)).toBeNull()
  })
})

describe('the Coinbase link status (cb-08)', () => {
  it('asks for a new link when the stored token can no longer be read, instead of calling it expired', () => {
    expect(linkStatus({ linked: true, needsReauth: true, renewal: 'undecryptable' })).toEqual({ label: 'Needs renewing', color: 'cool-gray', note: 'Link needs renewing: link Coinbase again.' })
  })

  it('reads as expired when Coinbase stopped accepting the link, as linked when it works, and as not linked without one', () => {
    expect(linkStatus({ linked: true, needsReauth: true, renewal: 'expired' })).toEqual({ label: 'Link expired', color: 'cool-gray', note: null })
    expect(linkStatus({ linked: true, needsReauth: false, renewal: null })).toEqual({ label: 'Linked', color: 'green', note: null })
    expect(linkStatus({ linked: false, needsReauth: false, renewal: null })).toEqual({ label: 'Not linked', color: 'cool-gray', note: null })
  })
})
