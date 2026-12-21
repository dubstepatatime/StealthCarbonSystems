import { eq } from 'drizzle-orm'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { agents, subscriptions } from '@/lib/db/schema'
import type { Broker } from '@/lib/trading/broker'
import type { DeskReport } from '@/lib/trading/desk'
import { dec } from '@/lib/trading/money'
import { freshDb, seedUser } from '../db/helpers'
import { BTC, ETH, quote } from './helpers'

// How long the stand-ins take, in milliseconds of the (faked) clock. Zero outside the cron tests.
let reportTakesMs = 0
let tickTakesMs = 0
const spend = (ms: number) => {
  if (ms) vi.setSystemTime(Date.now() + ms)
}

const paper: Broker = {
  ledger: 'paper',
  getProducts: async () => ({ 'BTC-USD': BTC, 'ETH-USD': ETH }),
  getTopOfBook: async () => {
    spend(tickTakesMs)
    return { 'BTC-USD': quote(59_990, 60_010), 'ETH-USD': quote(1_699, 1_701) }
  },
  getFeeRate: async () => dec('0.012'),
  placeOrder: async () => ({ status: 'cancelled', exchangeOrderId: null, reason: 'not used' }),
}
// No signals: every run ends as "no_trades", which is all the schedule needs.
const desk: { id: string; report: DeskReport } = { id: 'desk-1', report: { asOf: new Date().toISOString(), source: 'quant', regime: 'risk_on', narrative: '', segments: [], signals: [] } }

let db: Db
vi.mock('@/lib/trading/paper-broker', () => ({ createPaperBroker: () => paper }))
vi.mock('@/lib/coinbase/api', () => ({ createCoinbaseBroker: async () => null }))
vi.mock('@/lib/db/client', async (original) => ({ ...(await original<typeof import('@/lib/db/client')>()), getDb: async () => db }))
vi.mock('@/lib/trading/desk', () => ({
  getDeskReport: async () => {
    spend(reportTakesMs)
    return desk
  },
}))

const { claimDueAgents, ensureAgent, runAgentTick } = await import('@/lib/trading/engine')
const { GET, maxDuration } = await import('@/app/api/cron/tick/route')
const { env } = await import('@/lib/env')

let seq = 0
/** An active agent that is due now unless told otherwise. */
async function activeAgent(over: Partial<typeof agents.$inferInsert> = {}): Promise<string> {
  const agent = await ensureAgent(db, await seedUser(db, `u_sched_${++seq}`))
  await db.update(agents).set({ status: 'active', ...over }).where(eq(agents.id, agent.id))
  return agent.id
}
const load = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!
const at = (iso: string) => new Date(iso)

beforeAll(async () => {
  db = await freshDb()
})
beforeEach(async () => {
  // Agents left by earlier tests must not be picked up by later ones.
  await db.update(agents).set({ status: 'paused' })
})

describe('agent schedule', () => {
  it('has a daily agent due again when the next day\'s cron fires a little earlier in the day', async () => {
    const id = await activeAgent()
    expect(await claimDueAgents(db, 5, at('2026-12-01T13:05:01Z'))).toEqual([id])
    await runAgentTick(db, id, desk, 'scheduled', at('2026-12-01T13:05:20Z'))

    expect(await claimDueAgents(db, 5, at('2026-12-01T19:00:00Z'))).toEqual([]) // not twice in one day
    expect(await claimDueAgents(db, 5, at('2026-12-02T13:05:02Z'))).toEqual([id])
  })

  it('leaves the schedule alone on a manual run', async () => {
    const due = at('2026-12-02T11:05:20Z')
    const id = await activeAgent({ nextRunAt: due })
    const result = await runAgentTick(db, id, desk, 'manual', at('2026-12-01T15:00:00Z'))

    expect(result.outcome).toBe('no_trades')
    expect(await load(id)).toMatchObject({ nextRunAt: due, lastRunAt: at('2026-12-01T15:00:00Z'), leaseUntil: null })
    expect(await claimDueAgents(db, 5, at('2026-12-02T13:05:02Z'))).toEqual([id])
  })

  it('takes the cadence from the plan at run time, not from the copy stored on the agent', async () => {
    const id = await activeAgent({ cadenceMinutes: 1440 })
    const { userId } = await load(id)
    await db.insert(subscriptions).values({ userId, plan: 'desk', status: 'active' }) // upgraded; settings never re-saved
    await runAgentTick(db, id, desk, 'scheduled', at('2026-12-01T13:05:20Z'))

    // four hours less the one-hour tolerance for a cron that starts early
    expect((await load(id)).nextRunAt).toEqual(at('2026-12-01T16:05:20Z'))
    expect(await claimDueAgents(db, 5, at('2026-12-01T17:05:02Z'))).toEqual([id])
  })

  it('claims live agents before paper ones, then whichever has waited longest', async () => {
    const now = at('2026-12-01T13:05:00Z')
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000)
    const paperOld = await activeAgent({ nextRunAt: hoursAgo(72) })
    const paperNever = await activeAgent({ nextRunAt: null })
    const liveNew = await activeAgent({ mode: 'auto', nextRunAt: hoursAgo(1) })
    const liveOld = await activeAgent({ mode: 'approval', nextRunAt: hoursAgo(30) })

    expect(await claimDueAgents(db, 1, now)).toEqual([liveOld])
    expect(await claimDueAgents(db, 5, now)).toEqual([liveNew, paperNever, paperOld])
  })
})

describe('cron tick', () => {
  const call = () => GET(new Request('http://localhost/api/cron/tick', { headers: { authorization: `Bearer ${env.cronSecret()}` } }))
  const ran = (body: { outcomes: Record<string, number> }) => Object.values(body.outcomes).reduce((a, b) => a + b, 0)

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    reportTakesMs = 0
    tickTakesMs = 0
  })

  it('still has time for agents after a slow desk report, and leaves the ones it cannot reach unclaimed', async () => {
    const ids = [await activeAgent(), await activeAgent(), await activeAgent(), await activeAgent(), await activeAgent(), await activeAgent()]
    reportTakesMs = 35_000
    tickTakesMs = 3_000
    const entered = Date.now()
    const response = await call()

    expect(ran(await response.json())).toBe(2) // 35s and 38s after entry; none starts from 40s, 20s before the stop
    expect(Date.now() - entered).toBeLessThan(maxDuration * 1000)
    const after = await Promise.all(ids.map(load))
    expect(after.filter((a) => a.leaseUntil)).toEqual([]) // nobody is left locked out of "Run now"
    expect(after.filter((a) => a.nextRunAt === null)).toHaveLength(4) // still due for the next cron
  })

  it('keeps going past 25 agents while there is time', async () => {
    for (let i = 0; i < 30; i++) await activeAgent()
    tickTakesMs = 1_000
    const response = await call()

    expect(await response.json()).toMatchObject({ outcomes: { no_trades: 30 } })
  })

  it('rejects a caller without the cron secret', async () => {
    expect((await GET(new Request('http://localhost/api/cron/tick'))).status).toBe(401)
  })
})
