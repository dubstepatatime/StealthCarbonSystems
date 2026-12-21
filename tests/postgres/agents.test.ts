import { eq, inArray } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents } from '@/lib/db/schema'
import { claimDueAgents } from '@/lib/trading/engine'
import { acquireLease } from '@/lib/trading/lease'
import { defaultPolicy } from '@/lib/trading/limits'
import { seedUser } from '../db/helpers'
import { serverInstance } from './instances'

let a: Db
let b: Db
beforeAll(() => {
  a = serverInstance()
  b = serverInstance()
})

let seq = 0
async function agent(status: 'active' | 'paused' = 'paused'): Promise<string> {
  const userId = await seedUser(a, `u_agents_${++seq}`)
  const [row] = await a.insert(agents).values({ userId, status, policy: defaultPolicy('conservative', 1_000) }).returning({ id: agents.id })
  return row!.id
}

describe('agent leases on Postgres, across server instances', () => {
  it('gives one agent to exactly one of 40 concurrent callers', async () => {
    const id = await agent()
    const now = new Date()
    const won = await Promise.all(Array.from({ length: 40 }, (_, i) => acquireLease(i % 2 ? a : b, id, now)))
    expect(won.filter(Boolean)).toHaveLength(1)
    const [row] = await a.select({ leaseUntil: agents.leaseUntil }).from(agents).where(eq(agents.id, id))
    expect(row!.leaseUntil!.getTime()).toBeGreaterThan(now.getTime())
  })

  it('has four concurrent workers claim each due agent exactly once', async () => {
    const due = await Promise.all(Array.from({ length: 30 }, () => agent('active')))
    const now = new Date()
    const claims = await Promise.all([a, b, a, b].map((db) => claimDueAgents(db, 10, now)))
    const all = claims.flat()
    expect(all).toHaveLength(due.length)
    expect([...all].sort()).toEqual([...due].sort())
    // Every claim holds a lease, so none of them is due again.
    expect(await claimDueAgents(a, 10, now)).toEqual([])
    const leased = await a.select({ leaseUntil: agents.leaseUntil }).from(agents).where(inArray(agents.id, due))
    expect(leased.every((r) => r.leaseUntil && r.leaseUntil > now)).toBe(true)
  })
})
