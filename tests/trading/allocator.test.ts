import { describe, expect, it } from 'vitest'
import { ENTRY_THRESHOLD, planRebalance, sizingBase, targetWeights, valuePortfolio, weightsOf } from '@/lib/trading/allocator'
import { defaultPolicy } from '@/lib/trading/limits'
import { dec } from '@/lib/trading/money'
import type { AgentPortfolio } from '@/lib/trading/types'
import { portfolio } from './helpers'

const policy = defaultPolicy('balanced', 10_000) // exposure 60%, position 30%, band 4%
const mids = { 'BTC-USD': dec(60_000), 'ETH-USD': dec(1_700), 'SOL-USD': dec(70), 'PAXG-USD': dec(3_550) }
const none = {}
/** The sizing base the engine passes: the lower of the book's equity and the $10,000 capital. */
const base = (pf: AgentPortfolio, at: typeof mids | Record<string, never> = mids) => sizingBase(valuePortfolio(pf, at).equityUsd, policy.capitalUsd)

describe('targetWeights', () => {
  it('stays in cash without conviction', () => {
    const w = targetWeights({ convictions: {}, regime: 'risk_on', policy, currentWeights: none })
    expect(Object.values(w).every((v) => v === 0)).toBe(true)
  })

  it('scales with conviction up to the per-asset cap', () => {
    const w = targetWeights({ convictions: { 'BTC-USD': 1, 'ETH-USD': 0.55 }, regime: 'risk_on', policy, currentWeights: none })
    expect(w['BTC-USD']).toBeCloseTo(0.3)
    expect(w['ETH-USD']).toBeCloseTo(0.15)
    expect(w['SOL-USD']).toBe(0)
  })

  it('never exceeds the exposure limit, scaled down by the regime', () => {
    const all = { 'BTC-USD': 1, 'ETH-USD': 1, 'SOL-USD': 1, 'PAXG-USD': 1 }
    for (const [regime, limit] of [['risk_on', 0.6], ['neutral', 0.45], ['risk_off', 0.24]] as const) {
      const w = targetWeights({ convictions: all, regime, policy, currentWeights: none })
      const total = Object.values(w).reduce((a, b) => a + b, 0)
      expect(total).toBeLessThanOrEqual(limit + 1e-9)
      expect(total).toBeGreaterThan(limit - 0.001)
    }
  })

  it('exits on negative conviction, holds on a merely weak one', () => {
    const held = { 'BTC-USD': 0.2 }
    expect(targetWeights({ convictions: { 'BTC-USD': -0.01 }, regime: 'neutral', policy, currentWeights: held })['BTC-USD']).toBe(0)
    expect(targetWeights({ convictions: { 'BTC-USD': ENTRY_THRESHOLD / 2 }, regime: 'risk_on', policy, currentWeights: held })['BTC-USD']).toBeCloseTo(0.2)
    // ...but a weak signal does not open a position
    expect(targetWeights({ convictions: { 'BTC-USD': ENTRY_THRESHOLD / 2 }, regime: 'risk_on', policy, currentWeights: none })['BTC-USD']).toBe(0)
  })

  it('treats garbage convictions as no position', () => {
    const w = targetWeights({ convictions: { 'BTC-USD': Number.NaN, 'ETH-USD': Number.POSITIVE_INFINITY }, regime: 'risk_on', policy, currentWeights: none })
    expect(w['BTC-USD']).toBe(0)
    expect(w['ETH-USD']).toBeLessThanOrEqual(0.3)
  })

  it('ignores products outside the universe', () => {
    const w = targetWeights({ convictions: { 'DOGE-USD': 1 }, regime: 'risk_on', policy, currentWeights: none })
    expect(w['DOGE-USD']).toBeUndefined()
  })
})

describe('planRebalance', () => {
  it('buys toward target from cash, largest first', () => {
    const intents = planRebalance({ targets: { 'BTC-USD': 0.3, 'ETH-USD': 0.15 }, portfolio: portfolio(10_000), mids, policy, sizingBaseUsd: base(portfolio(10_000)) })
    expect(intents.map((i) => `${i.side} ${i.productId} ${i.notionalUsd.toFixed(0)}`)).toEqual(['BUY BTC-USD 3000', 'BUY ETH-USD 1500'])
  })

  it('does nothing inside the rebalance band', () => {
    const pf = portfolio(7_100, { 'BTC-USD': { qty: 0.0483333, cost: 2_900 } }) // ~29% vs 30% target
    expect(planRebalance({ targets: { 'BTC-USD': 0.3 }, portfolio: pf, mids, policy, sizingBaseUsd: base(pf) })).toEqual([])
  })

  it('exits fully when the target is zero, regardless of the band, and sells before it buys', () => {
    const pf = portfolio(9_800, { 'SOL-USD': { qty: 2.857142, cost: 200 } }) // ~2% position
    const intents = planRebalance({ targets: { 'SOL-USD': 0, 'BTC-USD': 0.3 }, portfolio: pf, mids, policy, sizingBaseUsd: base(pf) })
    expect(intents[0]).toMatchObject({ side: 'SELL', productId: 'SOL-USD', closePosition: true })
    expect(intents[1]).toMatchObject({ side: 'BUY', productId: 'BTC-USD' })
  })

  it('closes a position whose product left the universe', () => {
    const narrowed = { ...policy, universe: ['BTC-USD'] }
    const pf = portfolio(8_300, { 'ETH-USD': { qty: 1, cost: 1_700 } })
    const intents = planRebalance({ targets: {}, portfolio: pf, mids, policy: narrowed, sizingBaseUsd: base(pf) })
    expect(intents).toHaveLength(1)
    expect(intents[0]).toMatchObject({ side: 'SELL', productId: 'ETH-USD', closePosition: true })
    expect(intents[0]!.reason).toContain('removed from your universe')
  })

  it('trims an overweight position', () => {
    const pf = portfolio(5_000, { 'BTC-USD': { qty: 0.0833333, cost: 5_000 } }) // 50% vs 30%
    const intents = planRebalance({ targets: { 'BTC-USD': 0.3 }, portfolio: pf, mids, policy, sizingBaseUsd: base(pf) })
    expect(intents).toHaveLength(1)
    expect(intents[0]!.side).toBe('SELL')
    expect(intents[0]!.closePosition).toBeUndefined()
    expect(Number(intents[0]!.notionalUsd.toFixed(0))).toBeCloseTo(2_000, -1)
  })

  it('skips products it cannot price and reports them', () => {
    const pf = portfolio(5_000, { 'BTC-USD': { qty: 0.05, cost: 3_000 } })
    expect(planRebalance({ targets: { 'BTC-USD': 0 }, portfolio: pf, mids: {}, policy, sizingBaseUsd: base(pf, {}) })).toEqual([])
    expect(valuePortfolio(pf, {}).unpriced).toEqual(['BTC-USD'])
  })

  it('does nothing with an empty book', () => {
    expect(planRebalance({ targets: { 'BTC-USD': 0.3 }, portfolio: portfolio(0), mids, policy, sizingBaseUsd: base(portfolio(0)) })).toEqual([])
  })

  it('sizes from the capital when the book is worth more: a target is a fraction of the capital, and the rest stays cash', () => {
    // $20,000 of equity at a capital of $10,000: 30% is $3,000, not $6,000.
    const rich = portfolio(20_000)
    expect(base(rich).toFixed()).toBe('10000')
    const intents = planRebalance({ targets: { 'BTC-USD': 0.3 }, portfolio: rich, mids, policy, sizingBaseUsd: base(rich) })
    expect(intents.map((i) => `${i.side} ${i.productId} ${i.notionalUsd.toFixed(0)}`)).toEqual(['BUY BTC-USD 3000'])
    expect(intents[0]!.currentWeight).toBe(0)
  })

  it('measures what is held against the sizing base: a position at 30% of the capital is on target', () => {
    // $3,000 of BTC in a $20,000 book: 15% of the equity, but on its 30% target of the $10,000 capital.
    const pf = portfolio(17_000, { 'BTC-USD': { qty: 0.05, cost: 3_000 } })
    expect(planRebalance({ targets: { 'BTC-USD': 0.3 }, portfolio: pf, mids, policy, sizingBaseUsd: base(pf) })).toEqual([])
    expect(weightsOf(valuePortfolio(pf, mids).values, base(pf))['BTC-USD']).toBeCloseTo(0.3)
  })

  it('trims a position held above its target of the capital', () => {
    // $8,000 of BTC in a $10,000 book at a capital of $2,500: the 30% target is $750.
    const small = { ...policy, capitalUsd: '2500' }
    const pf = portfolio(2_000, { 'BTC-USD': { qty: 0.1333333, cost: 8_000 } })
    const intents = planRebalance({ targets: { 'BTC-USD': 0.3 }, portfolio: pf, mids, policy: small, sizingBaseUsd: sizingBase(valuePortfolio(pf, mids).equityUsd, small.capitalUsd) })
    expect(intents).toHaveLength(1)
    expect(intents[0]).toMatchObject({ side: 'SELL', productId: 'BTC-USD' })
    expect(Number(intents[0]!.notionalUsd.toFixed(0))).toBeCloseTo(7_250, -1)
  })
})
