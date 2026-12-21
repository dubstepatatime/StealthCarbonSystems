/**
 * Where the venue's 24-hour change enters a quote. A figure that is not reported must arrive as null, which
 * pauses buys, and never as 0, which would read as a calm market.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { parseChange24hPct } from '@/lib/trading/broker'
import { quote } from './helpers'

/** What the public products endpoint says about BTC-USD. `absent` leaves the product out altogether. */
let reported: unknown
const absent = Symbol('absent')
vi.mock('@/lib/markets/providers/coinbase', async (original) => ({
  ...(await original<typeof import('@/lib/markets/providers/coinbase')>()),
  fetchSpotProducts: async () => new Map(reported === absent ? [] : [['BTC-USD', { product_id: 'BTC-USD', price_percentage_change_24h: reported }]]),
  fetchTopOfBook: async (_id: string, _options: unknown, change24hPct: number | null) => quote(59_990, 60_010, { change24hPct }),
}))
vi.mock('@/lib/coinbase/connection', async (original) => ({
  ...(await original<typeof import('@/lib/coinbase/connection')>()),
  getAccessToken: async () => 'token-1',
}))

const { createPaperBroker } = await import('@/lib/trading/paper-broker')
const { createCoinbaseBroker } = await import('@/lib/coinbase/api')

const change = async (which: 'paper' | 'live') => {
  const broker = which === 'paper' ? createPaperBroker() : (await createCoinbaseBroker({} as Db, 'user_1'))!
  return (await broker.getTopOfBook(['BTC-USD']))['BTC-USD']!.change24hPct
}

describe('the 24h change on a quote', () => {
  it.each([null, undefined, '', '  ', 'n/a', 'NaN', 'Infinity', '1e2', Number.NaN, absent])('is null when the venue reports %s', async (value) => {
    reported = value
    expect(parseChange24hPct(value === absent ? undefined : value)).toBeNull()
    expect(await change('paper')).toBeNull()
    expect(await change('live')).toBeNull()
  })

  it.each([
    ['-35.25', -35.25],
    ['0', 0],
    ['1.2', 1.2],
  ])('is %s read as a number', async (value, expected) => {
    reported = value
    expect(parseChange24hPct(value)).toBe(expected)
    expect(await change('paper')).toBe(expected)
    expect(await change('live')).toBe(expected)
  })
})
