/**
 * The real Coinbase broker against a fake exchange: `fetch` is replaced, nothing else in lib/coinbase/api.ts is.
 * What matters here is which failures mean "no order exists" and which mean "an order may exist".
 */
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, auditEvents, coinbaseConnections, ledgers, orders, positions, subscriptions, user } from '@/lib/db/schema'
import { OrderOutcomeUnknownError } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { RISK_DISCLOSURE_VERSION } from '@/lib/trading/disclosure'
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
const { disconnect } = await import('@/lib/coinbase/connection')
const { ensureAgent, runAgentTick } = await import('@/lib/trading/engine')

type Reply = { status?: number; body?: unknown } | Error
const account = (currency: string, value: string, portfolio = 'pf-1') => ({ currency, available_balance: { value }, retail_portfolio_id: portfolio, platform: 'ACCOUNT_PLATFORM_CONSUMER', active: true })
const funded = { body: { accounts: [account('USD', '10000'), account('BTC', '1'), account('ETH', '10')], has_more: false, cursor: '' } }
const timedOut = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')

/** The fake exchange. Each test replaces the answers it cares about. */
let exchange: {
  accounts: (nth: number, cursor: string | null) => Reply
  create: (body: CreateBody) => Reply
  order: (id: string) => Reply | Promise<Reply>
  list: (query: URLSearchParams) => Reply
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
    // By default the exchange lists no orders at all.
    list: () => ({ body: { orders: [], has_next: false, cursor: '' } }),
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
    } else if (url.pathname === '/api/v3/brokerage/orders/historical/batch') reply = exchange.list(url.searchParams)
    else if (url.pathname.startsWith('/api/v3/brokerage/orders/historical/')) reply = await exchange.order(decodeURIComponent(url.pathname.split('/').pop()!))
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
  await db.update(agents).set({ status: 'active', mode: 'auto', riskAcknowledgedAt: new Date(), riskDisclosureVersion: RISK_DISCLOSURE_VERSION }).where(eq(agents.id, agent.id))
  await db.insert(ledgers).values({ agentId: agent.id, ledger: 'live', cashUsd: '1000', capitalUsd: '1000', peakEquityUsd: '1000', dayStartEquityUsd: '1000', dayStartDate: today() })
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
    // The reason is shown on the desk, so it is a fixed sentence and not the error's own text.
    expect(refused).toMatchObject({ status: 'failed', exchangeOrderId: null, error: 'Not sent: Coinbase could not be reached.' })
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

    expect(await broker.placeOrder(buyBtc())).toEqual({ status: 'failed', reason: 'Not sent: Coinbase could not be reached.' })
    expect(created()).toHaveLength(0)
  })

  it('is failed, with a sentence that asks for a new link, when the balance read is unauthorized', async () => {
    const { userId } = await liveAgent('u_balance_401')
    const broker = (await createCoinbaseBroker(db, userId))!
    exchange.accounts = () => ({ status: 401 })

    expect(await broker.placeOrder(buyBtc())).toEqual({ status: 'failed', reason: 'Not sent: the Coinbase link needs to be renewed.' })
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

  it('is failed when Coinbase answers the create request with a refusal, and keeps none of Coinbase\'s own wording', async () => {
    const { userId } = await liveAgent('u_create_refused')
    const broker = (await createCoinbaseBroker(db, userId))!
    exchange.create = () => ({ body: { success: false, error_response: { error: 'INSUFFICIENT_FUND', message: 'Insufficient balance in source account', new_order_failure_reason: 'INSUFFICIENT_FUND' } } })

    expect(await broker.placeOrder(buyBtc())).toEqual({ status: 'failed', reason: 'Coinbase refused the order.' })
  })
})

describe('an order whose outcome is unknown', () => {
  it('stays unsettled when the create request times out', async () => {
    const { agentId } = await liveAgent('u_create_timeout')
    exchange.create = () => timedOut()

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(run.summary).toMatchObject({ stopped: 'order_outcome_unknown' })
    const [unknown] = await ordersOf(agentId)
    // A fixed sentence, never the error's own text, which can carry parts of Coinbase's answer.
    expect(unknown).toMatchObject({ status: 'submitted', exchangeOrderId: null, error: 'Outcome unknown: Coinbase did not confirm this order. The next live run checks it with Coinbase before sending anything else.', completedAt: null })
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

/** A live BTC buy an earlier run sent `minutesAgo` and never learned the outcome of. */
async function unsettled(agentId: string, userId: string, order: { clientOrderId: string; minutesAgo: number; exchangeOrderId?: string }) {
  const sentAt = new Date(Date.now() - order.minutesAgo * 60_000)
  const values = { agentId, userId, ledger: 'live' as const, clientOrderId: order.clientOrderId, productId: 'BTC-USD', side: 'BUY' as const, status: 'submitted' as const, baseSize: '0.001', limitPrice: '60100.00', notionalUsd: '60.10', reason: 'test', riskChecks: [] }
  const [row] = await db.insert(orders).values({ ...values, exchangeOrderId: order.exchangeOrderId ?? null, error: 'The operation was aborted due to timeout', createdAt: sentAt, submittedAt: sentAt }).returning()
  return row!
}
/** An order as the exchange reports it: by default 0.001 BTC bought for $60 with a $0.36 fee. */
const reported = (clientOrderId: string, over: Record<string, unknown> = {}) => ({ order_id: `ex-${clientOrderId}`, client_order_id: clientOrderId, product_id: 'BTC-USD', side: 'BUY', status: 'FILLED', filled_size: '0.001', average_filled_price: '60000', filled_value: '60', total_fees: '0.36', ...over })
const liveBook = async (agentId: string) => (await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live'))))[0]!
const held = (agentId: string) => db.select().from(positions).where(and(eq(positions.agentId, agentId), eq(positions.ledger, 'live')))
const audited = (orderId: string, action: string) => db.select().from(auditEvents).where(and(eq(auditEvents.targetId, orderId), eq(auditEvents.action, action)))
const listings = () => requests.filter((r) => r.path.startsWith('/api/v3/brokerage/orders/historical/batch'))

describe('an unsettled order the exchange gave an id to', () => {
  it('is booked into the live book when the exchange now reports it filled, and the run then trades', async () => {
    const { userId, agentId } = await liveAgent('u_settle_filled')
    const old = await unsettled(agentId, userId, { clientOrderId: 'sc-old-filled', exchangeOrderId: 'ex-old-filled', minutesAgo: 30 })
    const fresh = exchange.order
    exchange.order = (id) => (id === 'ex-old-filled' ? { body: { order: reported('sc-old-filled', { order_id: id }) } } : fresh(id))

    const run = await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    expect(run).toMatchObject({ outcome: 'ok', summary: { approved: 1, filled: 1 } })
    // It was read by its id, before anything new was sent, and nothing was searched for.
    expect(requests.findIndex((r) => r.path === '/api/v3/brokerage/orders/historical/ex-old-filled')).toBeLessThan(requests.findIndex((r) => r.method === 'POST'))
    expect(listings()).toHaveLength(0)
    expect(created()).toHaveLength(1)

    const rows = await ordersOf(agentId)
    const settled = rows.find((o) => o.id === old.id)!
    const next = rows.find((o) => o.id !== old.id)!
    expect(settled).toMatchObject({ status: 'filled', exchangeOrderId: 'ex-old-filled' })
    expect(settled.completedAt).not.toBeNull()
    expect([dec(settled.filledBaseSize!).toFixed(), dec(settled.filledQuoteUsd!).toFixed(), dec(settled.feeUsd!).toFixed()]).toEqual(['0.001', '60', '0.36'])
    expect(next).toMatchObject({ status: 'filled', productId: 'ETH-USD' })
    const btc = (await held(agentId)).find((p) => p.productId === 'BTC-USD')!
    expect([dec(btc.qty).toFixed(), dec(btc.costUsd).toFixed()]).toEqual(['0.001', '60.36'])
    expect(dec((await liveBook(agentId)).cashUsd).eq(dec(1000).minus('60.36').minus(next.filledQuoteUsd!).minus(next.feeUsd!))).toBe(true)
    expect(await audited(old.id, 'agent.order.filled')).toHaveLength(1)
  })

  it('is closed without touching the book when the exchange reports it cancelled with no fill', async () => {
    const { userId, agentId } = await liveAgent('u_settle_cancelled')
    const old = await unsettled(agentId, userId, { clientOrderId: 'sc-old-cancelled', exchangeOrderId: 'ex-old-cancelled', minutesAgo: 30 })
    exchange.order = (id) => ({ body: { order: reported('sc-old-cancelled', { order_id: id, status: 'CANCELLED', filled_size: '0', filled_value: '0', average_filled_price: '0', total_fees: '0' }) } })

    const run = await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(run.outcome).toBe('no_trades')
    const [closed] = await ordersOf(agentId)
    expect(closed).toMatchObject({ id: old.id, status: 'cancelled', exchangeOrderId: 'ex-old-cancelled' })
    expect(dec(closed!.filledBaseSize).eq(0)).toBe(true)
    expect(closed!.completedAt).not.toBeNull()
    expect(dec((await liveBook(agentId)).cashUsd).eq(1000)).toBe(true)
    expect(await held(agentId)).toHaveLength(0)
    expect(created()).toHaveLength(0)
  })

  it('stays unsettled and keeps blocking while the exchange reports it still open', async () => {
    const { userId, agentId } = await liveAgent('u_settle_open')
    await unsettled(agentId, userId, { clientOrderId: 'sc-old-open', exchangeOrderId: 'ex-old-open', minutesAgo: 30 })
    exchange.order = (id) => ({ body: { order: reported('sc-old-open', { order_id: id, status: 'OPEN', filled_size: '0', filled_value: '0', total_fees: '0' }) } })

    const run = await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    expect(run).toMatchObject({ outcome: 'skipped', summary: { note: expect.stringMatching(/still unsettled/) } })
    expect((await ordersOf(agentId)).map((o) => o.status)).toEqual(['submitted'])
    expect(created()).toHaveLength(0)
  })
})

describe('an unsettled order with no exchange id', () => {
  it('is failed as never placed, and stops blocking, when the exchange lists no such order ten minutes on', async () => {
    const { userId, agentId } = await liveAgent('u_never_placed')
    const old = await unsettled(agentId, userId, { clientOrderId: 'sc-old-never', minutesAgo: 15 })

    const run = await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    expect(run).toMatchObject({ outcome: 'ok', summary: { approved: 1, filled: 1 } })
    // The search: that product's orders since shortly before ours was recorded.
    const since = new Date(old.createdAt.getTime() - 5 * 60_000).toISOString()
    expect(listings().map((r) => r.path)).toEqual([`/api/v3/brokerage/orders/historical/batch?product_ids=BTC-USD&start_date=${encodeURIComponent(since)}&limit=100`])

    const rows = await ordersOf(agentId)
    const closed = rows.find((o) => o.id === old.id)!
    expect(closed).toMatchObject({ status: 'failed', exchangeOrderId: null })
    expect(dec(closed.filledBaseSize).eq(0)).toBe(true)
    expect(closed.error).toMatch(/never placed/i)
    expect(closed.completedAt).not.toBeNull()
    expect(await audited(old.id, 'agent.order.never_placed')).toHaveLength(1)
    // Nothing was booked for it, and it was not sent again: the one request that created an order is the new ETH buy.
    expect((await held(agentId)).map((p) => p.productId)).toEqual(['ETH-USD'])
    expect(created()).toHaveLength(1)
    expect(lastCreate).toMatchObject({ product_id: 'ETH-USD' })
    expect(lastCreate!.client_order_id).not.toBe('sc-old-never')
  })

  it('still blocks while it is younger than ten minutes, even though the exchange does not list it', async () => {
    const { userId, agentId } = await liveAgent('u_too_young')
    await unsettled(agentId, userId, { clientOrderId: 'sc-old-young', minutesAgo: 2 })

    const run = await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    expect(run).toMatchObject({ outcome: 'skipped', summary: { note: expect.stringMatching(/still unsettled/) } })
    expect(listings()).toHaveLength(1)
    expect(await ordersOf(agentId)).toMatchObject([{ status: 'submitted', completedAt: null }])
    expect(created()).toHaveLength(0)
  })

  it.each([
    ['the exchange cannot be asked', (): Reply => ({ status: 503 })],
    ['the list says more orders follow but gives no way to read them', (): Reply => ({ body: { orders: [], has_next: true, cursor: '' } })],
    ['the list does not say whether more orders follow', (): Reply => ({ body: { orders: [] } })],
  ])('still blocks, however old it is, when %s', async (_case, list) => {
    const { userId, agentId } = await liveAgent(`u_cannot_ask_${_case.length}`)
    await unsettled(agentId, userId, { clientOrderId: `sc-old-unasked-${_case.length}`, minutesAgo: 600 })
    exchange.list = list

    const run = await runAgentTick(db, agentId, desk({ 'ETH-USD': 1 }), 'scheduled')
    expect(run.outcome).toBe('skipped')
    expect(await ordersOf(agentId)).toMatchObject([{ status: 'submitted', completedAt: null }])
    expect(created()).toHaveLength(0)
  })

  it('is found by its client order id and booked once, even when reconciling runs twice', async () => {
    const { userId, agentId } = await liveAgent('u_found_by_client_id')
    const old = await unsettled(agentId, userId, { clientOrderId: 'sc-old-found', minutesAgo: 15 })
    // The order is on the second page, behind somebody else's.
    exchange.list = (query) => (query.get('cursor') === null ? { body: { orders: [reported('sc-not-ours')], has_next: true, cursor: 'page/2' } } : { body: { orders: [reported('sc-old-found')], has_next: false, cursor: '' } })

    expect((await runAgentTick(db, agentId, desk({}), 'scheduled')).outcome).toBe('no_trades')
    expect(listings().map((r) => new URLSearchParams(r.path.split('?')[1]).get('cursor'))).toEqual([null, 'page/2'])
    expect((await runAgentTick(db, agentId, desk({}), 'scheduled')).outcome).toBe('no_trades')
    // The second run had nothing left to ask about.
    expect(listings()).toHaveLength(2)

    expect(await ordersOf(agentId)).toMatchObject([{ id: old.id, status: 'filled', exchangeOrderId: 'ex-sc-old-found' }])
    const [btc] = await held(agentId)
    expect([btc!.productId, dec(btc!.qty).toFixed(), dec(btc!.costUsd).toFixed()]).toEqual(['BTC-USD', '0.001', '60.36'])
    expect(dec((await liveBook(agentId)).cashUsd).toFixed()).toBe('939.64')
    expect(await audited(old.id, 'agent.order.filled')).toHaveLength(1)
    expect(created()).toHaveLength(0)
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

describe('unlinking Coinbase with live orders open (lease-01)', () => {
  it('closes an unsettled live order and a waiting live proposal with their reasons, and the next live run is not blocked', async () => {
    const { userId, agentId } = await liveAgent('u_unlink_open')
    const sent = await unsettled(agentId, userId, { clientOrderId: 'sc-unlinked-sent', exchangeOrderId: 'ex-unlinked-sent', minutesAgo: 30 })
    const [proposal] = await db
      .insert(orders)
      .values({ agentId, userId, ledger: 'live', clientOrderId: 'sc-unlinked-proposal', productId: 'ETH-USD', side: 'BUY', status: 'awaiting_approval', notionalUsd: '50', reason: 'test', riskChecks: [], expiresAt: new Date(Date.now() + 3_600_000) })
      .returning()

    expect(await disconnect(db, userId)).toBe('unlinked')

    const closed = await ordersOf(agentId)
    expect(closed.find((o) => o.id === sent.id)).toMatchObject({ status: 'cancelled', error: 'Closed when the Coinbase link was removed; check that Coinbase account for the outcome.', completedAt: expect.any(Date) })
    expect(closed.find((o) => o.id === proposal!.id)).toMatchObject({ status: 'expired', error: 'Expired when the Coinbase link was removed.', completedAt: expect.any(Date) })
    const entries = await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.action, 'agent.orders.closed')))
    expect(entries).toHaveLength(1)
    expect(entries[0]!.metadata).toEqual({ closedOrders: 1, expiredProposals: 1 })
    expect(entries[0]!.summary).toBe('The Coinbase link was removed. Closed 1 live order the agent can no longer settle; check that Coinbase account for the outcome. Expired 1 live proposal.')
    // The live book is gone, the agent is back on paper, and unlinking let go of the agent.
    expect(await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))).toEqual([])
    expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject({ mode: 'paper', leaseUntil: null })

    // Linked again, to an account that has never heard of the old order, and trading live again.
    await db.insert(coinbaseConnections).values({ userId, coinbaseUserId: 'cb_u_unlink_open_2', scopes: 'wallet:buys:create wallet:sells:create', accessTokenEnc: 'sealed', accessExpiresAt: new Date(Date.now() + 3_600_000) })
    await db.update(agents).set({ mode: 'auto' }).where(eq(agents.id, agentId))
    const fill = exchange.order
    exchange.order = (id) => (id === 'ex-unlinked-sent' ? { status: 404 } : fill(id))

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(run).toMatchObject({ outcome: 'ok', summary: { approved: 1, filled: 1 } })
    expect(requests.filter((r) => r.path.includes('ex-unlinked-sent'))).toEqual([])
  })
})

describe('a fill whose live book was removed while the order was out (lease-01)', () => {
  it('is not booked: the booking throws, and no position is written', async () => {
    const { agentId } = await liveAgent('u_book_removed')
    const fill = exchange.order
    // The status read after sending is the last step before booking. The live book goes first.
    exchange.order = async (id) => {
      await db.delete(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))
      return fill(id)
    }

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')

    expect(run).toMatchObject({ outcome: 'error', summary: { filled: 0, note: 'No order was recorded as filled.' }, error: 'The live book no longer exists, so this fill was not booked.' })
    expect(created()).toHaveLength(1)
    expect(await held(agentId)).toEqual([])
    expect(await db.select().from(ledgers).where(and(eq(ledgers.agentId, agentId), eq(ledgers.ledger, 'live')))).toEqual([])
    const [order] = await ordersOf(agentId)
    expect(order).toMatchObject({ status: 'submitted', completedAt: null })
    expect(await audited(order!.id, 'agent.order.filled')).toEqual([])
  })
})

describe('a fill Coinbase reported that cannot be booked', () => {
  /** What the order row says when Coinbase filled a buy that costs more than the live book's cash. */
  const OVER_CASH = 'Filled at Coinbase but could not be booked: it cost more than the agent has in cash. No new live orders are sent until it is resolved.'

  it('keeps the exchange id and a fixed reason when the fees exceed the cash, and is never closed as never placed', async () => {
    const { agentId } = await liveAgent('u_fee_over_cash')
    // The fee charged is far more than the rate read before sending, and more than the whole book.
    exchange.order = (id) => {
      const { base_size, limit_price } = lastCreate!.order_configuration.sor_limit_ioc
      return { body: { order: { order_id: id, status: 'FILLED', filled_size: base_size, average_filled_price: limit_price, filled_value: dec(base_size).times(limit_price).toFixed(), total_fees: '5000' } } }
    }

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    expect(run).toMatchObject({ outcome: 'error', summary: { filled: 0 } })
    expect(created()).toHaveLength(1)
    const [unbooked] = await ordersOf(agentId)
    expect(unbooked).toMatchObject({ status: 'submitted', exchangeOrderId: 'ex-1', error: OVER_CASH, completedAt: null })
    expect(await held(agentId)).toEqual([])
    expect(dec((await liveBook(agentId)).cashUsd).eq(1000)).toBe(true)

    // Eleven minutes on, the exchange's order list has nothing under its client order id. The order is read by its id instead, and keeps blocking.
    const later = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled', new Date(Date.now() + 11 * 60_000))
    expect(later).toMatchObject({ outcome: 'skipped', summary: { note: expect.stringMatching(/still unsettled/) } })
    expect(listings()).toHaveLength(0)
    expect(requests.filter((r) => r.path === '/api/v3/brokerage/orders/historical/ex-1')).toHaveLength(2)
    expect(await ordersOf(agentId)).toMatchObject([{ id: unbooked!.id, status: 'submitted', exchangeOrderId: 'ex-1', error: OVER_CASH, completedAt: null }])
    expect(await audited(unbooked!.id, 'agent.order.never_placed')).toEqual([])
    expect(created()).toHaveLength(1)
  })

  it('keeps the exchange id and the holdings sentence when Coinbase reports a sale larger than the agent holds', async () => {
    const { agentId } = await liveAgent('u_sell_over_holdings')
    await db.insert(positions).values({ agentId, ledger: 'live', productId: 'BTC-USD', qty: '0.01', costUsd: '600' })
    // Coinbase reports half a bitcoin sold; the book holds a hundredth.
    exchange.order = (id) => {
      const { limit_price } = lastCreate!.order_configuration.sor_limit_ioc
      return { body: { order: { order_id: id, status: 'FILLED', filled_size: '0.5', average_filled_price: limit_price, filled_value: dec('0.5').times(limit_price).toFixed(), total_fees: '0.25' } } }
    }

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': -1 }), 'scheduled')
    expect(run).toMatchObject({ outcome: 'error', summary: { filled: 0 } })
    expect(lastCreate).toMatchObject({ product_id: 'BTC-USD', side: 'SELL' })
    const [unbooked] = await ordersOf(agentId)
    expect(unbooked).toMatchObject({
      side: 'SELL',
      status: 'submitted',
      exchangeOrderId: 'ex-1',
      error: 'Filled at Coinbase but could not be booked: it sold more than the agent holds. No new live orders are sent until it is resolved.',
      completedAt: null,
    })
    expect((await held(agentId)).map((p) => p.qty)).toEqual([dec('0.01').toFixed(18)])
    expect(dec((await liveBook(agentId)).cashUsd).eq(1000)).toBe(true)
  })

  it('keeps the exchange id and a fixed reason when the database fails while booking, and the next run books it', async () => {
    const { agentId } = await liveAgent('u_db_fails_booking')
    const fill = exchange.order
    let failed = false
    // The status read after sending is the last step before booking: the booking's transaction is the next one, and it fails.
    exchange.order = (id) => {
      if (!failed) {
        failed = true
        vi.spyOn(db, 'transaction').mockImplementationOnce((() => Promise.reject(new Error('Connection terminated unexpectedly'))) as never)
      }
      return fill(id)
    }

    const run = await runAgentTick(db, agentId, desk({ 'BTC-USD': 1 }), 'scheduled')
    vi.restoreAllMocks()
    expect(run).toMatchObject({ outcome: 'error', summary: { filled: 0 } })
    const [unbooked] = await ordersOf(agentId)
    expect(unbooked).toMatchObject({ status: 'submitted', exchangeOrderId: 'ex-1', error: 'Not booked yet: Coinbase reported this order, but it could not be recorded. The next run will try again.', completedAt: null })
    expect(await held(agentId)).toEqual([])

    const next = await runAgentTick(db, agentId, desk({}), 'scheduled')
    expect(next.outcome).toBe('no_trades')
    expect(listings()).toHaveLength(0)
    expect(await ordersOf(agentId)).toMatchObject([{ id: unbooked!.id, status: 'filled', exchangeOrderId: 'ex-1' }])
    expect((await held(agentId)).map((p) => p.productId)).toEqual(['BTC-USD'])
    expect(await audited(unbooked!.id, 'agent.order.filled')).toHaveLength(1)
    expect(created()).toHaveLength(1)
  })
})

describe('a fill booked a second time against an order already settled', () => {
  it('changes nothing: one position, one audit entry, and the same live book', async () => {
    const { userId, agentId } = await liveAgent('u_booked_twice')
    const old = await unsettled(agentId, userId, { clientOrderId: 'sc-old-twice', exchangeOrderId: 'ex-old-twice', minutesAgo: 30 })
    // Two runs both find the order unsettled and ask about it. The first books it; only then does the second hear back, with the same fill.
    let asked = 0
    let bothAsked!: () => void
    const both = new Promise<void>((resolve) => (bothAsked = resolve))
    let firstDone!: () => void
    const done = new Promise<void>((resolve) => (firstDone = resolve))
    exchange.order = async (id) => {
      const nth = ++asked
      if (nth === 2) bothAsked()
      await both
      if (nth === 2) await done
      return { body: { order: reported('sc-old-twice', { order_id: id }) } }
    }

    let afterFirst: typeof ledgers.$inferSelect | undefined
    const first = runAgentTick(db, agentId, desk({}), 'scheduled').then(async (r) => {
      afterFirst = await liveBook(agentId)
      firstDone()
      return r
    })
    const second = runAgentTick(db, agentId, desk({}), 'scheduled')
    expect((await Promise.all([first, second])).map((r) => r.outcome)).toEqual(['no_trades', 'no_trades'])
    expect(asked).toBe(2)

    expect(await ordersOf(agentId)).toMatchObject([{ id: old.id, status: 'filled', exchangeOrderId: 'ex-old-twice' }])
    const positionsHeld = await held(agentId)
    expect(positionsHeld.map((p) => [p.productId, dec(p.qty).toFixed(), dec(p.costUsd).toFixed()])).toEqual([['BTC-USD', '0.001', '60.36']])
    expect(await audited(old.id, 'agent.order.filled')).toHaveLength(1)
    const afterSecond = await liveBook(agentId)
    expect(dec(afterFirst!.cashUsd).toFixed()).toBe('939.64')
    expect([dec(afterSecond.cashUsd).toFixed(), dec(afterSecond.realizedPnlUsd).toFixed()]).toEqual([dec(afterFirst!.cashUsd).toFixed(), dec(afterFirst!.realizedPnlUsd).toFixed()])
    expect(created()).toHaveLength(0)
  })
})
