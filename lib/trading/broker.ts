/**
 * The broker boundary. The engine talks to this interface only; whether an
 * order is simulated or sent to Coinbase is decided by which implementation it
 * is handed, never by a flag inside the order.
 */
import { bpsOf, dec, maxBig, minBig, toNumber, tryDec, type Big } from './money'
import type { Fill, Ledger, OrderTicket, ProductSpec, Side, TopOfBook } from './types'

/**
 * The venue's 24-hour change in percent, as it enters a quote. Null unless it is a plain decimal.
 *
 * Never `Number(value)`: that reads null and the empty string as 0, a calm market, and the risk engine
 * pauses buys on a figure that is not reported.
 */
export function parseChange24hPct(value: unknown): number | null {
  const parsed = tryDec(value)
  return parsed ? toNumber(parsed) : null
}

export interface PlaceOrderRequest {
  /** Idempotency key. The same key must never create two orders. */
  clientOrderId: string
  ticket: OrderTicket
}

export type PlaceOrderResult =
  | { status: 'filled'; exchangeOrderId: string; fill: Fill }
  | { status: 'partially_filled'; exchangeOrderId: string; fill: Fill }
  /** Accepted by the exchange; the fill is not known yet and must be reconciled. */
  | { status: 'submitted'; exchangeOrderId: string }
  /**
   * The order did not trade (an immediate-or-cancel order that found no price inside the collar).
   * `reason` here and on `failed` is kept on the order and shown to its owner: a fixed sentence, never an error's or the exchange's own text.
   */
  | { status: 'cancelled'; exchangeOrderId: string | null; reason: string }
  /**
   * Nothing happened: the order was never sent, or the exchange refused it. Safe to plan again.
   * Carries the exchange's id when the exchange created the order and then failed it.
   */
  | { status: 'failed'; reason: string; exchangeOrderId?: string }

/**
 * The order was sent, or may have been, and what became of it is not known.
 *
 * This is the only reason `placeOrder` may throw (any other throw is treated the same way). A failure
 * that happens before anything is sent must be returned as `failed` instead, because an order with an
 * unknown outcome blocks every later live order until it is settled.
 */
export class OrderOutcomeUnknownError extends Error {
  constructor(
    message: string,
    /** The exchange's id for the order, when it was learned before things went wrong. */
    readonly exchangeOrderId?: string,
  ) {
    super(message)
    this.name = 'OrderOutcomeUnknownError'
  }
}

/** An order sent earlier whose outcome was never learned. */
export interface OrderLookup {
  clientOrderId: string
  /** The exchange's id for it, when that was learned. Without it the order has to be found by its client order id. */
  exchangeOrderId: string | null
  productId: string
  side: Side
  /** When our record of the order was created. The order cannot exist at the exchange from before then. */
  createdAt: Date
}

/** `not_found`: the exchange lists no order under that client order id. Whether that means "never placed" is the caller's call. */
export type FindOrderResult = PlaceOrderResult | { status: 'not_found' }

export interface Broker {
  readonly ledger: Ledger
  getProducts(productIds: string[]): Promise<Record<string, ProductSpec>>
  getTopOfBook(productIds: string[]): Promise<Record<string, TopOfBook>>
  /** Taker fee as a fraction. */
  getFeeRate(): Promise<Big>
  /** Resolves with what is known. Rejects only when the outcome is unknown; see OrderOutcomeUnknownError. */
  placeOrder(request: PlaceOrderRequest): Promise<PlaceOrderResult>
  /**
   * Live only: ask the exchange what became of an order sent earlier. Read-only: it never sends, resends
   * or cancels anything. Rejects when the exchange could not be asked, which says nothing about the order.
   */
  findOrder?(lookup: OrderLookup): Promise<FindOrderResult>
  /** Live only: balances the exchange reports as available. */
  getAvailable?(productIds: string[]): Promise<{ usd: Big; base: Record<string, Big | undefined> }>
}

/** Fee assumed for paper trading: a conservative retail taker rate, so paper results are not flattered. */
export const PAPER_TAKER_FEE_BPS = 120
/** Extra adverse price movement assumed on every paper fill. */
export const PAPER_SLIPPAGE_BPS = 5

/**
 * Fill an immediate-or-cancel limit order against a top-of-book quote, the way
 * the paper ledger does. Returns null when the price is outside the limit.
 */
export function simulateFill(ticket: OrderTicket, quote: TopOfBook, feeRate: Big, slippageBps = PAPER_SLIPPAGE_BPS): Fill | null {
  const limit = dec(ticket.limitPrice)
  const baseSize = dec(ticket.baseSize)
  const slip = bpsOf(slippageBps)
  let price: Big
  if (ticket.side === 'BUY') {
    if (quote.ask.gt(limit)) return null
    price = minBig(limit, quote.ask.times(dec(1).plus(slip)))
  } else {
    if (quote.bid.lt(limit)) return null
    price = maxBig(limit, quote.bid.times(dec(1).minus(slip)))
  }
  const quoteUsd = baseSize.times(price)
  return { baseSize, price, quoteUsd, feeUsd: quoteUsd.times(feeRate) }
}
