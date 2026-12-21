import { createHmac } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { billingEvents, subscriptions } from '@/lib/db/schema'
import { freshDb, seedUser } from '../db/helpers'

const WEBHOOK_SECRET = 'whsec_test_only'
const PRICE = { pilot: 'price_pilot_test', desk: 'price_desk_test' }
vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_only')
vi.stubEnv('STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET)
vi.stubEnv('STRIPE_PRICE_PILOT', PRICE.pilot)
vi.stubEnv('STRIPE_PRICE_DESK', PRICE.desk)

const h = vi.hoisted(() => ({ list: vi.fn(), db: undefined as unknown }))
// The Stripe client is replaced at the module boundary: signature checking is the library's own
// (it needs no network), and the one API call a delivery makes, subscriptions.list, is a fake.
vi.mock('stripe', async (importOriginal) => {
  const Real = (await importOriginal<typeof import('stripe')>()).default
  return { default: class { webhooks = Real.webhooks; subscriptions = { list: h.list } } }
})
vi.mock('@/lib/db/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db/client')>()), getDb: async () => h.db }))

import { maxDuration, POST } from '@/app/api/billing/webhook/route'
import { handleWebhook, STRIPE_MAX_RETRIES, STRIPE_TIMEOUT_MS } from '@/lib/billing/stripe'

type Sub = { id: string; status: string; cancel_at_period_end: boolean; items: { data: { price: { id: string }; current_period_end: number }[] } }
const PERIOD_END = 1_900_000_000
const sub = (id: string, status: string, price: string): Sub => ({ id, status, cancel_at_period_end: false, items: { data: [{ price: { id: price }, current_period_end: PERIOD_END }] } })

/** What Stripe would answer for each customer. */
const atStripe = new Map<string, Sub[]>()

let seq = 0
const event = (type: string, customer: string, extra: Record<string, unknown> = {}) => ({ id: `evt_${++seq}`, object: 'event', type, data: { object: { id: 'obj_1', customer, ...extra } } })
const sign = (body: string, secret = WEBHOOK_SECRET): string => {
  const t = Math.floor(Date.now() / 1000)
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`
}
const deliver = (to: Db, evt: { id: string }): Promise<number> => {
  const body = JSON.stringify(evt)
  return handleWebhook(to, body, sign(body))
}

let db: Db
beforeAll(async () => {
  db = await freshDb()
  h.db = db
})
beforeEach(() => {
  atStripe.clear()
  h.list.mockReset()
  h.list.mockImplementation(async ({ customer }: { customer: string }) => ({ data: atStripe.get(customer) ?? [] }))
})

/** A user with a billing account: new as createCheckout leaves it, or already subscribed to a plan. */
async function customer(name: string, subscribedTo?: 'pilot' | 'desk'): Promise<{ userId: string; customerId: string; subId: string }> {
  const userId = await seedUser(db, `u_${name}`)
  const [customerId, subId] = [`cus_${name}`, `sub_${name}`]
  await db.insert(subscriptions).values({ userId, stripeCustomerId: customerId, ...(subscribedTo ? { plan: subscribedTo, status: 'active', stripeSubscriptionId: subId, priceId: PRICE[subscribedTo] } : {}) })
  return { userId, customerId, subId }
}
const rowOf = async (userId: string) => (await db.select().from(subscriptions).where(eq(subscriptions.userId, userId)))[0]
const markerOf = async (id: string) => (await db.select().from(billingEvents).where(eq(billingEvents.id, id)))[0]

describe('Stripe webhook', () => {
  it('copies the subscription from Stripe and marks the event processed', async () => {
    const { userId, customerId, subId } = await customer('new')
    atStripe.set(customerId, [sub(subId, 'active', PRICE.desk)])
    const evt = event('customer.subscription.created', customerId)

    expect(await deliver(db, evt)).toBe(200)

    expect(await rowOf(userId)).toMatchObject({ plan: 'desk', status: 'active', stripeSubscriptionId: subId, priceId: PRICE.desk, currentPeriodEnd: new Date(PERIOD_END * 1000) })
    expect((await markerOf(evt.id))?.processedAt).toBeInstanceOf(Date)
    expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ customer: customerId }))
  })

  it('does nothing when a processed event is delivered again', async () => {
    const { userId, customerId, subId } = await customer('replay')
    atStripe.set(customerId, [sub(subId, 'active', PRICE.pilot)])
    const evt = event('invoice.paid', customerId)
    expect(await deliver(db, evt)).toBe(200)
    const after = await rowOf(userId)
    const marker = await markerOf(evt.id)

    // A second sync would be visible: Stripe now says something else.
    atStripe.set(customerId, [sub(subId, 'canceled', PRICE.pilot)])
    expect(await deliver(db, evt)).toBe(200)

    expect(h.list).toHaveBeenCalledTimes(1)
    expect(await rowOf(userId)).toEqual(after)
    expect(await markerOf(evt.id)).toEqual(marker)
  })

  it('processes an event whose earlier delivery was cut short before it finished', async () => {
    const { userId, customerId, subId } = await customer('interrupted', 'desk')
    atStripe.set(customerId, [sub(subId, 'canceled', PRICE.desk)])
    const evt = event('customer.subscription.deleted', customerId)
    // The first delivery wrote its marker and then died: no sync, no processedAt.
    await db.insert(billingEvents).values({ id: evt.id, type: evt.type })

    expect(await deliver(db, evt)).toBe(200)

    expect((await rowOf(userId))?.status).toBe('canceled')
    expect((await markerOf(evt.id))?.processedAt).toBeInstanceOf(Date)
  })

  it('rejects a delivery that is not signed by Stripe and writes nothing', async () => {
    const { userId, customerId, subId } = await customer('forged')
    atStripe.set(customerId, [sub(subId, 'active', PRICE.desk)])
    const before = await rowOf(userId)
    const evt = event('customer.subscription.created', customerId)
    const body = JSON.stringify(evt)

    expect(await handleWebhook(db, body, sign(body, 'whsec_someone_elses'))).toBe(400)
    expect(await handleWebhook(db, body, null)).toBe(400)
    expect(await handleWebhook(db, body, 'not a signature')).toBe(400)
    // A real signature over a different body does not cover this one.
    expect(await handleWebhook(db, body, sign(JSON.stringify({ ...evt, type: 'invoice.paid' })))).toBe(400)

    expect(await markerOf(evt.id)).toBeUndefined()
    expect(await rowOf(userId)).toEqual(before)
    expect(h.list).not.toHaveBeenCalled()
  })

  it('answers with an error when Stripe cannot be read, and the retry then does the work', async () => {
    const { userId, customerId, subId } = await customer('stripe_down', 'desk')
    atStripe.set(customerId, [sub(subId, 'past_due', PRICE.desk)])
    const evt = event('invoice.payment_failed', customerId)
    h.list.mockRejectedValueOnce(new Error('Stripe timed out'))

    expect(await deliver(db, evt)).toBe(500)
    expect((await rowOf(userId))?.status).toBe('active')
    expect((await markerOf(evt.id))?.processedAt ?? null).toBeNull()

    expect(await deliver(db, evt)).toBe(200)
    expect((await rowOf(userId))?.status).toBe('past_due')
    expect((await markerOf(evt.id))?.processedAt).toBeInstanceOf(Date)
  })

  it('still lets the retry through when the database fails after the marker is written', async () => {
    const { userId, customerId, subId } = await customer('db_down', 'desk')
    atStripe.set(customerId, [sub(subId, 'canceled', PRICE.desk)])
    const evt = event('customer.subscription.deleted', customerId)
    // The marker insert gets through; every statement after it fails, including any attempt to tidy up.
    let down = true
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (down && prop !== 'insert') {
          return () => {
            throw new Error('connection terminated unexpectedly')
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await expect(deliver(flaky, evt)).resolves.toBe(500)
    expect(await markerOf(evt.id)).toMatchObject({ processedAt: null })
    expect((await rowOf(userId))?.status).toBe('active')

    down = false
    expect(await deliver(flaky, evt)).toBe(200)
    expect((await rowOf(userId))?.status).toBe('canceled')
    expect((await markerOf(evt.id))?.processedAt).toBeInstanceOf(Date)
  })

  it('keeps the later read from Stripe when the same event is delivered twice at once to one embedded database, which runs transactions one at a time (the lock across server instances is tested in tests/postgres)', async () => {
    const { userId, customerId, subId } = await customer('twice')
    const evt = event('customer.subscription.updated', customerId)
    // Stripe changes between the two reads; the first answer is the slow one.
    let releaseFirstRead!: () => void
    const firstReadHeld = new Promise<void>((resolve) => (releaseFirstRead = resolve))
    h.list.mockImplementationOnce(async () => {
      await firstReadHeld
      return { data: [sub(subId, 'active', PRICE.desk)] }
    })
    h.list.mockImplementationOnce(async () => ({ data: [sub(subId, 'canceled', PRICE.desk)] }))

    const both = Promise.all([deliver(db, evt), deliver(db, evt)])
    await vi.waitFor(() => expect(h.list).toHaveBeenCalled())
    // Time for the second delivery to overtake the first, if nothing makes it wait.
    await new Promise((resolve) => setTimeout(resolve, 150))
    releaseFirstRead()

    expect(await both).toEqual([200, 200])
    expect((await rowOf(userId))?.status).toBe('canceled')
    expect((await markerOf(evt.id))?.processedAt).toBeInstanceOf(Date)
  })

  it("changes only the row of the user the event's customer belongs to", async () => {
    const a = await customer('a')
    const b = await customer('b', 'pilot')
    atStripe.set(a.customerId, [sub(a.subId, 'active', PRICE.desk)])
    atStripe.set(b.customerId, [sub(b.subId, 'canceled', PRICE.pilot)])
    const bBefore = await rowOf(b.userId)

    // Everything in the payload that names user B is ignored: only the customer id is looked up.
    const evt = event('checkout.session.completed', a.customerId, { client_reference_id: b.userId, metadata: { userId: b.userId }, subscription: b.subId })
    expect(await deliver(db, evt)).toBe(200)

    expect(await rowOf(a.userId)).toMatchObject({ plan: 'desk', status: 'active', stripeSubscriptionId: a.subId })
    expect(await rowOf(b.userId)).toEqual(bBefore)
    expect(h.list.mock.calls.map(([args]) => args.customer)).toEqual([a.customerId])

    // A customer nobody here is bound to changes nothing at all.
    h.list.mockClear()
    expect(await deliver(db, event('customer.subscription.updated', 'cus_unknown'))).toBe(200)
    expect(h.list).not.toHaveBeenCalled()
    expect(await rowOf(b.userId)).toEqual(bBefore)
  })
})

describe('POST /api/billing/webhook', () => {
  it('is allowed to run for longer than the slowest Stripe call it can make', () => {
    // Every attempt can run to the timeout, and the client waits at most 5 s between attempts.
    const slowestCallMs = (STRIPE_MAX_RETRIES + 1) * STRIPE_TIMEOUT_MS + STRIPE_MAX_RETRIES * 5_000
    expect(maxDuration * 1000).toBeGreaterThan(slowestCallMs)
  })

  it('answers with the status the handler decides', async () => {
    const { userId, customerId, subId } = await customer('route')
    atStripe.set(customerId, [sub(subId, 'trialing', PRICE.pilot)])
    const body = JSON.stringify(event('customer.subscription.created', customerId))
    const post = (signature: string) => POST(new Request('https://desk.test/api/billing/webhook', { method: 'POST', body, headers: { 'stripe-signature': signature } }))

    expect((await post('t=1,v1=00')).status).toBe(400)
    expect(await rowOf(userId)).toMatchObject({ plan: 'free', status: 'none' })
    expect((await post(sign(body))).status).toBe(200)
    expect(await rowOf(userId)).toMatchObject({ plan: 'pilot', status: 'trialing' })
  })
})
