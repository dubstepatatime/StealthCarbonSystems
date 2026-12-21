import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { subscriptions } from '@/lib/db/schema'
import { seedUser } from '../db/helpers'
import { serverInstance } from './instances'

const PRICE = 'price_desk_test'
vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_only')
vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test_only')
vi.stubEnv('STRIPE_PRICE_DESK', PRICE)

// As in tests/billing/webhook.test.ts: the one Stripe call a sync makes, subscriptions.list, is a fake.
const h = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('stripe', () => ({ default: class { subscriptions = { list: h.list } } }))

const { syncCustomer } = await import('@/lib/billing/stripe')

const sub = (id: string, status: string) => ({ id, status, cancel_at_period_end: false, items: { data: [{ price: { id: PRICE }, current_period_end: 1_900_000_000 }] } })

let a: Db
let b: Db
beforeAll(() => {
  a = serverInstance()
  b = serverInstance()
})

describe('Stripe sync on Postgres, across server instances', () => {
  it('keeps the later read from Stripe when two instances sync one customer at once', async () => {
    const userId = await seedUser(a, 'u_billing_pg')
    await a.insert(subscriptions).values({ userId, stripeCustomerId: 'cus_pg', plan: 'desk', status: 'active', stripeSubscriptionId: 'sub_pg', priceId: PRICE })
    // Stripe changes between the two reads; the first read is the slow one and returns the older state.
    let releaseFirstRead!: () => void
    const firstReadHeld = new Promise<void>((resolve) => (releaseFirstRead = resolve))
    h.list.mockImplementationOnce(async () => {
      await firstReadHeld
      return { data: [sub('sub_pg', 'active')] }
    })
    h.list.mockImplementationOnce(async () => ({ data: [sub('sub_pg', 'canceled')] }))

    const both = Promise.all([syncCustomer(a, 'cus_pg'), syncCustomer(b, 'cus_pg')])
    await vi.waitFor(() => expect(h.list).toHaveBeenCalled())
    // Time for the other instance to overtake the first, if nothing makes it wait.
    await new Promise((resolve) => setTimeout(resolve, 300))
    releaseFirstRead()
    await both

    expect(h.list).toHaveBeenCalledTimes(2)
    const [row] = await a.select().from(subscriptions).where(eq(subscriptions.userId, userId))
    expect(row).toMatchObject({ status: 'canceled', stripeSubscriptionId: 'sub_pg' })
  })
})
