/**
 * The real Coinbase broker against a fake exchange: `fetch` is replaced, nothing else in lib/coinbase/api.ts is.
 * What matters here is which failures mean "no order exists" and which mean "an order may exist".
 */
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, coinbaseConnections, ledgers, orders, subscriptions, user } from '@/lib/db/schema'
import { OrderOutcomeUnknownError } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { dec } from '@/lib/trading/money'
import type { OrderTicket } from '@/lib/trading/types'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

/** The live broker quotes every allowed product, so each one needs a spec and a price. Only BTC is traded here. */
const SPECS = { 'BTC-USD': BTC, 'ETH-USD': ETH, 'SOL-USD': { ...BTC, productId: 'SOL-USD', baseCurrency: 'SOL' }, 'PAXG-USD': { ...BTC, productId: 'PAXG-USD', baseCurrency: 'PAXG' } }
const book = () => ({ 'BTC-USD': quote(59_990, 60_010, { asOf: new Date() }), 'ETH-USD': quote(1_699, 1_701, { asOf: new Date() }), 'SOL-USD': quote(149.9, 150.1, { asOf: new Date() }), 'PAXG-USD': quote(2_649, 2_651, { asOf: new Date() }) })
// Public market data is not what is under test.
vi.mock('@/lib/markets/providers/coinbase', async (original) => ({
  ...(await original<typeof import('@/lib/markets/providers/coinbase')>()),
  fetchProductSpecs: async () => SPECS,
  fetchSpotProducts: async () => new Map(),
  fetchTopOfBook: async (id: keyof typeof SPECS) => book()[id],
}))
/** What the stored link hands out. The token itself is sealed at rest, which is not under test either. */
let tokens: (string | null)[] = []
vi.mock('@/lib/coinbase/connection', async (original) => ({
  ...(await original<typeof import('@/lib/coinbase/connection')>()),
  getAccessToken: async () => (tokens.length ? tokens.shift()! : 'token-1'),
}))

const { createCoinbaseBroker, fetchBalances, readOrder } = await import('@/lib/coinbase/api')
const { ensureAgent, runAgentTick } = await import('@/lib/trading/engine')

type Reply = { status?: number; body?: unknown } | Error
const account = (currency: string, value: string, portfolio = 'pf-1') => ({ currency, available_balance: { value }, retail_portfolio_id: portfolio, platform: 'ACCOUNT_PLATFORM_CONSUMER', active: true })
const funded = { body: { accounts: [account('USD', '10000'), account('BTC', '1'), account('ETH', '10')], has_more: false, cursor: '' } }
const timedOut = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')

/** The fake exchange. Each test replaces the answers it cares about. */
let exchange: {
  accounts: (nth: number, cursor: string | null) => Reply
  create: (body: CreateBody) => Reply
  order: (id: string) => Reply
}
interface CreateBody {
  client_order_id: string
  product_id: string
  side: string
  order_configuration: { sor_limit_ioc: { base_size: string; limit_price: string } }
}
let requests: { method: string; path: string }[] = []
let lastCreate: CreateBody | null = null
const created = () => requests.filter((r) => r.method === 'POST')

beforeEach(() => {
  requests = []
  lastCreate = null
  tokens = []
  exchange = {
    accounts: () => funded,
    create: (body) => ({ body: { success: true, success_response: { order_id: 'ex-1', product_id: body.product_id, side: body.side, client_order_id: body.client_order_id } } }),
    // By default the whole order fills at its limit price.
    order: (id) => {
      const { base_size, limit_price } = lastCreate!.order_configuration.sor_limit_ioc
      return { body: { order: { order_id: id, status: 'FILLED', filled_size: base_size, average_filled_price: limit_price, filled_value: dec(base_size).times(limit_price).toFixed(), total_fees: '0.25' } } }
    },
  }
  let accountReads = 0
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    expect(url.origin).toBe('https://api.coinbase.com')
    requests.push({ method, path: url.pathname + url.search })
    let reply: Reply
    if (url.pathname === '/api/v3/brokerage/accounts') reply = exchange.accounts(++accountReads, url.searchParams.get('cursor'))
    else if (url.pathname === '/api/v3/brokerage/transaction_summary') reply = { body: { fee_tier: { taker_fee_rate: '0.006' } } }
    else if (url.pathname === '/api/v3/brokerage/orders' && method === 'POST') {
      lastCreate = JSON.parse(String(init!.body)) as CreateBody
      reply = exchange.create(lastCreate)
    } else if (url.pathname.startsWith('/api/v3/brokerage/orders/historical/')) reply = exchange.order(decodeURIComponent(url.pathname.split('/').pop()!))
    else throw new Error(`Unexpected request: ${method} ${url.pathname}`)
    if (reply instanceof Error) throw reply
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 })
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

let db: Db
beforeAll(async () => {
  db = await freshDb()
})

const today = () => new Date().toISOString().slice(0, 10)
const desk = (convictions: Record<string, number>): { id: string; report: DeskReport } => ({
  id: 'desk-1',
  report: {
    asOf: new Date().toISOString(),
    source: 'quant',
    regime: 'risk_on',
    narrative: '',
    segments: [],
    signals: Object.entries(convictions).map(([productId, conviction]) => ({ productId, quantScore: conviction, aiView: null, conviction, word: 'BULLISH', rationale: '' })),
  },
})

/** An active agent trading for real without approvals, with everything live trading needs and a $1,000 live book. */
async function liveAgent(id: string) {
  const userId = await seedUser(db, id)
  await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId))
  await db.insert(subscriptions).values({ userId, plan: 'pilot', status: 'active' })
  await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: `cb_${id}`, scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
  const agent = await ensureAgent(db, userId)
  await db.update(agents).set({ status: 'active', mode: 'auto', riskAcknowledgedAt: new Date() }).where(eq(agents.id, agent.id))
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: '1000', peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: today() })
  return { userId, agentId: agent.id }
}
const ordersOf = (agentId: string) => db.select().from(orders).where(eq(orders.agentId, agentId))
const linkOf = async (userId: string) => (await db.select().from(coinbaseConnections).where(eq(coinbaseConnections.userId, userId)))[0]!
const buyBtc = (run = 'run') => ({ clientOrderId: `sc-${run}-BTC-USD-BUY`, ticket: { productId: 'BTC-USD', side: 'BUY', baseSize: '0.001', limitPrice: '60100.00', notionalUsd: '60.10' } as OrderTicket })

describe('an order that was never sent', () => {
  it('is failed, not unsettled, when the balance read before sending fails, and the next run trades', async () => {
    const { agentId } = await liveAgent('u_balance_503')
    // The first read is the risk engine's; the second is the broker's, just before it would send.
    exchange.accounts = (nth) => (nth === 2 ? { status: 503 } : funded)

    const first = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(first).toMatchObject({ outcome: 'ok', summary: { approved: 1, filled: 0 } })
    expect(created()).toHaveLength(0)
    const [refused] = await ordersOf(agentId)
    expect(refused).toMatchObject({ status: 'failed', exchangeOrderId: null, error: 'Not sent: Coinbase answered 503' })
    expect(refused!.completedAt).not.toBeNull()

    const second = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(second).toMatchObject({ outcome: 'ok', summary: { approved: 1, filled: 1 } })
    expect(created()).toHaveLength(1)
    expect((await ordersOf(agentId)).map((o) => o.status).sort()).toEqual(['failed', 'filled'])
  })

  it('is failed when the balance read times out', async () => {
    const { userId } = await liveAgent('u_balance_timeout')
    const broker = (await createCoinbaseBroker(db, userId))!
    exchange.accounts = () => timedOut()

    expect(await broker.placeOrder(buyBtc())).toEqual({ status: 'failed', reason: 'Not sent: The operation was aborted due to timeout' })
    expect(created()).toHaveLength(0)
  })

  it('is failed when the link has no usable token at the moment of sending', async () => {
    const { userId } = await liveAgent('u_no_token')
    const broker = (await createCoinbaseBroker(db, userId))!
    tokens = [null]

    expect(await broker.placeOrder(buyBtc())).toEqual({ status: 'failed', reason: 'Not sent: no usable Coinbase link.' })
    expect(requests).toHaveLength(0)
    // A token that could not be refreshed just now is not proof that the link is over.
    expect((await linkOf(userId)).status).toBe('active')
  })
})

describe('an order the exchange definitely refused', () => {
  it('is failed when Coinbase answers the create request with 401, and the link is flagged for renewal', async () => {
    const { userId, agentId } = await liveAgent('u_create_401')
    exchange.create = () => ({ status: 401 })

    await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(created()).toHaveLength(1)
    const [refused] = await ordersOf(agentId)
    expect(refused).toMatchObject({ status: 'failed', exchangeOrderId: null })
    expect(refused!.error).toMatch(/rejected the token/)
    expect((await linkOf(userId)).status).toBe('needs_reauth')
  })

  it.each([400, 403, 422])('is failed when Coinbase answers the create request with %i', async (status) => {
    const { userId } = await liveAgent(`u_create_${status}`)
    const broker = (await createCoinbaseBroker(db, userId))!
    exchange.create = () => ({ status })

    expect(await broker.placeOrder(buyBtc())).toEqual({ status: 'failed', reason: `Coinbase refused the order (HTTP ${status}).` })
  })
})

describe('an order whose outcome is unknown', () => {
  it('stays unsettled when the create request times out', async () => {
    const { agentId } = await liveAgent('u_create_timeout')
    exchange.create = () => timedOut()

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(run.summary).toMatchObject({ stopped: 'order_outcome_unknown' })
    const [unknown] = await ordersOf(agentId)
    expect(unknown).toMatchObject({ status: 'submitted', exchangeOrderId: null, error: 'The operation was aborted due to timeout', completedAt: null })
  })

  it.each([429, 500, 503, 404])('is thrown as unknown, never reported as failed, when the create request gets %i', async (status) => {
    const { userId } = await liveAgent(`u_create_${status}`)
    const broker = (await createCoinbaseBroker(db, userId))!
    exchange.create = () => ({ status })

    await expect(broker.placeOrder(buyBtc())).rejects.toBeInstanceOf(OrderOutcomeUnknownError)
  })

  it('is thrown as unknown when Coinbase reports success without an order id', async () => {
    const { userId } = await liveAgent('u_create_no_id')
    const broker = (await createCoinbaseBroker(db, userId))!
    exchange.create = () => ({ body: { success: true } })

    await expect(broker.placeOrder(buyBtc())).rejects.toBeInstanceOf(OrderOutcomeUnknownError)
  })

  it('keeps the exchange order id on the order when the status read after creating throws', async () => {
    const { agentId } = await liveAgent('u_read_throws')
    exchange.create = (body) => ({ body: { success: true, success_response: { order_id: 'ex-accepted-9', product_id: body.product_id, side: body.side } } })
    exchange.order = () => ({ status: 429 })

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(run.summary).toMatchObject({ stopped: 'order_outcome_unknown' })
    const [accepted] = await ordersOf(agentId)
    expect(accepted).toMatchObject({ status: 'submitted', exchangeOrderId: 'ex-accepted-9', completedAt: null })
  })
})

describe('a fill reported without its value', () => {
  it('is booked at average price times size, not at zero cost', async () => {
    const { agentId } = await liveAgent('u_fill_no_value')
    exchange.order = (id) => ({ body: { order: { order_id: id, status: 'FILLED', filled_size: lastCreate!.order_configuration.sor_limit_ioc.base_size, average_filled_price: '60000', total_fees: '0.25' } } })

    await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    const [filled] = await ordersOf(agentId)
    expect(filled).toMatchObject({ status: 'filled', exchangeOrderId: 'ex-1' })
    const cost = dec(filled!.filledBaseSize!).times(60_000)
    expect(cost.gt(10)).toBe(true)
    expect(dec(filled!.filledQuoteUsd!).eq(cost)).toBe(true)
    const [live] = await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
    expect(dec(live!.cashUsd).eq(dec(1000).minus(cost).minus('0.25'))).toBe(true)
  })

  it.each([
    ['is missing', undefined],
    ['is not a number', 'n/a'],
    ['is zero', '0'],
  ])('uses the average price when the value %s', async (_case, filled_value) => {
    exchange.order = (id) => ({ body: { order: { order_id: id, status: 'FILLED', filled_size: '0.002', average_filled_price: '60000', filled_value, total_fees: '0.25' } } })
    const result = await readOrder('token-1', 'ex-2')
    expect(result.status).toBe('filled')
    if (result.status !== 'filled') return
    expect(result.fill.quoteUsd.toFixed()).toBe('120')
    expect(result.fill.price.toFixed()).toBe('60000')
  })

  it('is left unsettled, with its id, when there is no average price to derive the value from either', async () => {
    exchange.order = (id) => ({ body: { order: { order_id: id, status: 'FILLED', filled_size: '0.002', total_fees: '0.25' } } })
    expect(await readOrder('token-1', 'ex-3')).toEqual({ status: 'submitted', exchangeOrderId: 'ex-3' })
  })
})

describe('reading balances', () => {
  it('reads every page of accounts', async () => {
    exchange.accounts = (_nth, cursor) => (cursor === null ? { body: { accounts: [account('DOGE', '5'), account('ETH', '10')], has_more: true, cursor: 'page/2' } } : { body: { accounts: [account('USD', '250.50'), account('BTC', '0.75')], has_more: false, cursor: '' } })

    const balances = await fetchBalances('token-1')
    expect(requests.map((r) => r.path)).toEqual(['/api/v3/brokerage/accounts?limit=250', '/api/v3/brokerage/accounts?limit=250&cursor=page%2F2'])
    expect(balances.portfolioId).toBe('pf-1')
    expect(balances.usd.toFixed()).toBe('250.5')
    expect(balances.base['BTC-USD']?.toFixed()).toBe('0.75')
    expect(balances.base['ETH-USD']?.toFixed()).toBe('10')
  })

  it('fails instead of reporting partial balances when the pages never end', async () => {
    exchange.accounts = (nth) => ({ body: { accounts: [account('USD', '100')], has_more: true, cursor: `page-${nth + 1}` } })

    await expect(fetchBalances('token-1')).rejects.toThrow(/more than 5000 accounts/)
    expect(requests).toHaveLength(20)
  })

  it('fails when Coinbase says there is more but gives no cursor', async () => {
    exchange.accounts = () => ({ body: { accounts: [account('USD', '100')], has_more: true, cursor: '' } })

    await expect(fetchBalances('token-1')).rejects.toThrow(/no cursor/)
  })
})
