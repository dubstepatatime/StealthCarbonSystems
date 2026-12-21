/**
 * The authenticated Coinbase client and the live broker built on it.
 *
 * Deny by default: only the six requests listed in ROUTES can be made with a
 * user's token, the host is fixed, and bodies are built from validated,
 * typed values. Coinbase's trade scope also reaches futures and equities, so
 * "spot products from our allow-list only" is enforced here and in the risk
 * engine, not by Coinbase.
 */
import 'server-only'
import { z } from 'zod'
import type { Db } from '@/lib/db/client'
import { fetchProductSpecs, fetchSpotProducts, fetchTopOfBook } from '@/lib/markets/providers/coinbase'
import { OrderOutcomeUnknownError, parseChange24hPct, type Broker, type OrderLookup, type PlaceOrderRequest, type PlaceOrderResult } from '@/lib/trading/broker'
import { TRADABLE_PRODUCTS } from '@/lib/trading/limits'
import { dec, tryDec, ZERO, type Big } from '@/lib/trading/money'
import type { TopOfBook } from '@/lib/trading/types'
import { getAccessToken, markNeedsReauth } from './connection'

const HOST = 'https://api.coinbase.com'
const ID_RE = /^[A-Za-z0-9-]{1,64}$/
const ALLOWED_PRODUCTS: ReadonlySet<string> = new Set(TRADABLE_PRODUCTS)
const ACCOUNTS_PAGE_SIZE = 250
/** Hard bound on the accounts read: 5,000 accounts. Beyond it the read fails rather than report partial balances. */
const MAX_ACCOUNT_PAGES = 20
const ORDERS_PAGE_SIZE = 100
/** Hard bound on the orders read: 2,000 orders. Beyond it the read fails rather than report "not listed" from a partial list. */
const MAX_ORDER_PAGES = 20
/** Our clock and Coinbase's need not agree, so an order is looked for from a little before we recorded it. */
const ORDER_SEARCH_MARGIN_MS = 5 * 60_000

type Route = { method: 'GET' | 'POST'; path: string }
const ROUTES = {
  user: (): Route => ({ method: 'GET', path: '/v2/user' }),
  accounts: (cursor?: string): Route => {
    if (cursor !== undefined && (cursor.length < 1 || cursor.length > 512)) throw new Error('Bad accounts cursor')
    return { method: 'GET', path: `/api/v3/brokerage/accounts?limit=${ACCOUNTS_PAGE_SIZE}${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}` }
  },
  fees: (): Route => ({ method: 'GET', path: '/api/v3/brokerage/transaction_summary?product_type=SPOT' }),
  createOrder: (): Route => ({ method: 'POST', path: '/api/v3/brokerage/orders' }),
  order: (id: string): Route => {
    if (!ID_RE.test(id)) throw new Error('Bad order id')
    return { method: 'GET', path: `/api/v3/brokerage/orders/historical/${encodeURIComponent(id)}` }
  },
  /** Read-only: one product's orders created at or after `since`, a page at a time. */
  ordersSince: (productId: string, since: Date, cursor?: string): Route => {
    if (!ALLOWED_PRODUCTS.has(productId)) throw new Error('Product is not on the allow-list.')
    if (Number.isNaN(since.getTime())) throw new Error('Bad orders start date')
    if (cursor !== undefined && (cursor.length < 1 || cursor.length > 512)) throw new Error('Bad orders cursor')
    const query = `product_ids=${encodeURIComponent(productId)}&start_date=${encodeURIComponent(since.toISOString())}&limit=${ORDERS_PAGE_SIZE}`
    return { method: 'GET', path: `/api/v3/brokerage/orders/historical/batch?${query}${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}` }
  },
}

export class CoinbaseAuthError extends Error {}
/** Coinbase answered, and not with a 2xx. */
export class CoinbaseHttpError extends Error {
  constructor(readonly status: number) {
    super(`Coinbase answered ${status}`)
  }
}
/** Answers to the create request that mean no order exists. A 401 is the fourth; `call` raises it as CoinbaseAuthError. */
const CREATE_REFUSED: ReadonlySet<number> = new Set([400, 403, 422])

async function call<T>(token: string, route: Route, schema: z.ZodType<T>, body?: unknown): Promise<T> {
  const res = await fetch(HOST + route.path, {
    method: route.method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'CB-VERSION': '2024-01-01', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 401) throw new CoinbaseAuthError('Coinbase rejected the token')
  const text = await res.text()
  if (!res.ok) throw new CoinbaseHttpError(res.status)
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('Coinbase did not return JSON')
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new Error('Coinbase returned an unexpected shape')
  return parsed.data
}

const userSchema = z.object({ data: z.object({ id: z.string().min(1) }).passthrough() })
export const fetchCoinbaseUserId = async (token: string) => (await call(token, ROUTES.user(), userSchema)).data.id

const accountsSchema = z.object({
  accounts: z.array(z.object({ currency: z.string(), available_balance: z.object({ value: z.string() }), retail_portfolio_id: z.string().nullish(), platform: z.string().nullish(), active: z.boolean().nullish() }).passthrough()),
  has_more: z.boolean().nullish(),
  cursor: z.string().nullish(),
})
const feesSchema = z.object({ fee_tier: z.object({ taker_fee_rate: z.string() }).passthrough() }).passthrough()
const createSchema = z
  .object({
    success: z.boolean(),
    success_response: z.object({ order_id: z.string(), product_id: z.string().nullish(), side: z.string().nullish(), client_order_id: z.string().nullish() }).passthrough().nullish(),
    error_response: z.object({ error: z.string().nullish(), message: z.string().nullish(), new_order_failure_reason: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough()
const orderFields = z
  .object({ order_id: z.string(), status: z.string(), filled_size: z.string().nullish(), filled_value: z.string().nullish(), average_filled_price: z.string().nullish(), total_fees: z.string().nullish(), client_order_id: z.string().nullish(), product_id: z.string().nullish(), side: z.string().nullish() })
  .passthrough()
type ExchangeOrder = z.infer<typeof orderFields>
const orderSchema = z.object({ order: orderFields })
/** `has_next` is required: a page that does not say whether more follow cannot support "this order is not listed". */
const ordersSchema = z.object({ orders: z.array(orderFields), has_next: z.boolean(), cursor: z.string().nullish() })

export interface Balances {
  usd: Big
  base: Record<string, Big | undefined>
  portfolioId: string | null
}

/** Every account the token can see. A missing account would read as a zero balance, so this never returns a partial list. */
async function fetchAccounts(token: string) {
  const accounts: z.infer<typeof accountsSchema>['accounts'] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_ACCOUNT_PAGES; page++) {
    const res = await call(token, ROUTES.accounts(cursor), accountsSchema)
    accounts.push(...res.accounts)
    if (!res.has_more) return accounts
    if (!res.cursor) throw new Error('Coinbase reported more accounts but gave no cursor')
    cursor = res.cursor
  }
  throw new Error(`Coinbase reports more than ${MAX_ACCOUNT_PAGES * ACCOUNTS_PAGE_SIZE} accounts; balances were not read`)
}

export async function fetchBalances(token: string): Promise<Balances> {
  const accounts = await fetchAccounts(token)
  const spot = accounts.filter((a) => a.active !== false && (!a.platform || a.platform === 'ACCOUNT_PLATFORM_CONSUMER'))
  const base: Record<string, Big | undefined> = {}
  let usd = ZERO
  let portfolioId: string | null = null
  // Pin one portfolio (the one holding the USD the agent spends) and read every balance from it,
  // so a sell is never approved against coins that sit in a different portfolio than the order goes to.
  const usdAccount = spot.find((a) => a.currency === 'USD' && a.retail_portfolio_id)
  portfolioId = usdAccount?.retail_portfolio_id ?? null
  if (usdAccount) usd = tryDec(usdAccount.available_balance.value) ?? ZERO
  for (const a of spot) {
    if (a.currency === 'USD' || !portfolioId || a.retail_portfolio_id !== portfolioId) continue
    base[`${a.currency}-USD`] = tryDec(a.available_balance.value) ?? ZERO
  }
  return { usd, base, portfolioId }
}

const reasonOf = (err: unknown) => (err instanceof Error && err.message ? err.message : 'Coinbase request failed')

/** The live broker for one user. Returns null when there is no usable Coinbase link. */
export async function createCoinbaseBroker(db: Db, userId: string): Promise<Broker | null> {
  const first = await getAccessToken(db, userId)
  if (!first) return null
  const withToken = async <T>(fn: (token: string) => Promise<T>): Promise<T> => {
    const token = await getAccessToken(db, userId)
    if (!token) throw new CoinbaseAuthError('No usable Coinbase link')
    try {
      return await fn(token)
    } catch (err) {
      if (err instanceof CoinbaseAuthError) await markNeedsReauth(db, userId, 'unauthorized')
      throw err
    }
  }
  /** A 401 ends the link. Recording that is best effort: it must never turn a known outcome into a thrown one. */
  const flagIfUnauthorized = async (err: unknown) => {
    if (err instanceof CoinbaseAuthError) await markNeedsReauth(db, userId, 'unauthorized').catch(() => {})
  }

  return {
    ledger: 'live',
    getProducts: (ids) => fetchProductSpecs(ids.filter((id) => ALLOWED_PRODUCTS.has(id))),
    async getTopOfBook(ids) {
      const allowed = ids.filter((id) => ALLOWED_PRODUCTS.has(id))
      const products = await fetchSpotProducts(allowed)
      const out: Record<string, TopOfBook> = {}
      await Promise.all(
        allowed.map(async (id) => {
          out[id] = await fetchTopOfBook(id, {}, parseChange24hPct(products.get(id)?.price_percentage_change_24h))
        }),
      )
      return out
    },
    getFeeRate: () => withToken(async (t) => dec((await call(t, ROUTES.fees(), feesSchema)).fee_tier.taker_fee_rate)),
    getAvailable: () => withToken(async (t) => fetchBalances(t)),
    /**
     * Three stages, told apart because the engine blocks all live trading on an order whose outcome is unknown:
     * before the create request nothing was sent, so every failure is `failed`; the create request itself is
     * `failed` on a definite refusal and throws on anything that may have reached the book; and once Coinbase
     * has returned an order id, that id is always handed back.
     */
    async placeOrder({ clientOrderId, ticket }: PlaceOrderRequest): Promise<PlaceOrderResult> {
      if (!ALLOWED_PRODUCTS.has(ticket.productId)) return { status: 'failed', reason: 'Product is not on the allow-list.' }
      let token: string
      let portfolioId: string | null
      try {
        const current = await getAccessToken(db, userId)
        if (!current) return { status: 'failed', reason: 'Not sent: no usable Coinbase link.' }
        token = current
        portfolioId = (await fetchBalances(token)).portfolioId
      } catch (err) {
        await flagIfUnauthorized(err)
        // The reason is kept on the order and shown on the desk, so it is a fixed sentence, never the error's own text.
        return { status: 'failed', reason: err instanceof CoinbaseAuthError ? 'Not sent: the Coinbase link needs to be renewed.' : 'Not sent: Coinbase could not be reached.' }
      }
      if (!portfolioId) return { status: 'failed', reason: 'No USD spot portfolio is shared with this app.' }
      // An immediate-or-cancel limit order: it trades inside the price collar right now or not at all.
      const body = {
        client_order_id: clientOrderId,
        product_id: ticket.productId,
        side: ticket.side,
        retail_portfolio_id: portfolioId,
        order_configuration: { sor_limit_ioc: { base_size: ticket.baseSize, limit_price: ticket.limitPrice } },
      }
      let created: z.infer<typeof createSchema>
      try {
        created = await call(token, ROUTES.createOrder(), createSchema, body)
      } catch (err) {
        await flagIfUnauthorized(err)
        if (err instanceof CoinbaseAuthError) return { status: 'failed', reason: 'Coinbase rejected the token; the order was refused.' }
        if (err instanceof CoinbaseHttpError && CREATE_REFUSED.has(err.status)) return { status: 'failed', reason: `Coinbase refused the order (HTTP ${err.status}).` }
        // A timeout, a dropped connection, 429, 5xx or an unreadable answer: the order may be on the book.
        throw new OrderOutcomeUnknownError(reasonOf(err))
      }
      // Coinbase's own wording is not shown on the desk; the refusal is.
      if (!created.success) return { status: 'failed', reason: 'Coinbase refused the order.' }
      const ok = created.success_response
      if (!ok) throw new OrderOutcomeUnknownError('Coinbase reported success without an order id')
      // A replayed client order id returns the original order: make sure it is the one we meant.
      if ((ok.product_id && ok.product_id !== ticket.productId) || (ok.side && ok.side !== ticket.side)) return { status: 'failed', reason: 'Exchange returned a different order for this id.' }
      // The order exists. Its id is the only handle for settling it later, so nothing below may throw it away.
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
          const result = await readOrder(token, ok.order_id)
          if (result.status !== 'submitted') return result
        }
      } catch (err) {
        await flagIfUnauthorized(err)
      }
      return { status: 'submitted', exchangeOrderId: ok.order_id }
    },
    /** Read-only. By the exchange's id when we have it, otherwise by searching the product's orders for our client order id. */
    findOrder: (lookup: OrderLookup) =>
      withToken(async (token) => {
        if (lookup.exchangeOrderId) return readOrder(token, lookup.exchangeOrderId)
        const match = await findByClientOrderId(token, lookup)
        return match ? outcomeOf(match) : { status: 'not_found' as const }
      }),
  }
}

/**
 * The order Coinbase created for one of our client order ids, or null when it lists none.
 *
 * Coinbase has no lookup by client order id, but List Orders returns each order's `client_order_id` and
 * filters by product and creation time. Every page is read before the answer is "none": a partial list
 * would turn an order that exists into one that was never placed.
 */
async function findByClientOrderId(token: string, lookup: OrderLookup): Promise<ExchangeOrder | null> {
  const since = new Date(lookup.createdAt.getTime() - ORDER_SEARCH_MARGIN_MS)
  let cursor: string | undefined
  for (let page = 0; page < MAX_ORDER_PAGES; page++) {
    const res = await call(token, ROUTES.ordersSince(lookup.productId, since, cursor), ordersSchema)
    const match = res.orders.find((o) => o.client_order_id === lookup.clientOrderId)
    if (match) {
      // Client order ids are ours and unique, so anything else under this one is not an order we can book.
      if ((match.product_id && match.product_id !== lookup.productId) || (match.side && match.side !== lookup.side)) throw new Error('Exchange lists a different order under this client order id')
      return match
    }
    if (!res.has_next) return null
    if (!res.cursor) throw new Error('Coinbase reported more orders but gave no cursor')
    cursor = res.cursor
  }
  throw new Error(`Coinbase lists more than ${MAX_ORDER_PAGES * ORDERS_PAGE_SIZE} orders since this one was sent; it was not looked up`)
}

const positive = (value: string | null | undefined): Big | null => {
  const parsed = tryDec(value ?? '')
  return parsed && parsed.gt(0) ? parsed : null
}

/** Read an order's outcome. Used right after placing and again when reconciling. */
export async function readOrder(token: string, orderId: string): Promise<PlaceOrderResult> {
  return outcomeOf((await call(token, ROUTES.order(orderId), orderSchema)).order)
}

/** What an order as Coinbase reports it means for our book. Anything not finished, or not priceable, is still `submitted`. */
function outcomeOf(order: ExchangeOrder): PlaceOrderResult {
  const baseSize = tryDec(order.filled_size ?? '') ?? ZERO
  const feeUsd = tryDec(order.total_fees ?? '') ?? ZERO
  const done = ['FILLED', 'CANCELLED', 'EXPIRED', 'FAILED'].includes(order.status)
  if (!done) return { status: 'submitted', exchangeOrderId: order.order_id }
  if (!baseSize.gt(0)) return order.status === 'FAILED' ? { status: 'failed', exchangeOrderId: order.order_id, reason: 'Order failed at the exchange.' } : { status: 'cancelled', exchangeOrderId: order.order_id, reason: 'No price inside the collar.' }
  // Something traded, so it cost something. A fill is never booked at zero: without a usable value it is
  // priced from the average fill price, and without that either it stays unsettled.
  const avgPrice = positive(order.average_filled_price)
  const quoteUsd = positive(order.filled_value) ?? (avgPrice ? avgPrice.times(baseSize) : null)
  if (!quoteUsd) return { status: 'submitted', exchangeOrderId: order.order_id }
  const fill = { baseSize, quoteUsd, feeUsd, price: avgPrice ?? quoteUsd.div(baseSize) }
  return order.status === 'FILLED' ? { status: 'filled', exchangeOrderId: order.order_id, fill } : { status: 'partially_filled', exchangeOrderId: order.order_id, fill }
}
