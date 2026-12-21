import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { deskRuns } from '@/lib/db/schema'
import { INSTRUMENTS } from '@/lib/markets/instruments'
import type { DailySeries } from '@/lib/markets/types'
import { serverInstance } from './instances'

// As in tests/trading/desk.test.ts: the desk's two outside dependencies are fakes, so nothing goes to the network.
const fake = vi.hoisted(() => ({ historyCalls: 0, history: (): Promise<unknown> => Promise.reject(new Error('no history set for this test')), modelCalls: 0 }))
vi.mock('@/lib/markets/service', () => ({
  getDailyHistory: () => {
    fake.historyCalls += 1
    return fake.history()
  },
}))
vi.mock('ai', async (original) => ({
  ...(await original<typeof import('ai')>()),
  generateText: () => {
    fake.modelCalls += 1
    return Promise.reject(new Error('the model is not used in this test'))
  },
}))

const { getDeskReport } = await import('@/lib/trading/desk')

type History = Record<string, DailySeries>
const closes = Array.from({ length: 260 }, (_, i) => 100 * 1.004 ** i * (1 + 0.01 * Math.sin(i * 1.7)))
const history = (): History => Object.fromEntries(INSTRUMENTS.map((i) => [i.id, { id: i.id, symbol: i.symbol, t: closes.map((_, n) => 1_700_000_000 + n * 86_400), c: i.id === 'vix' ? closes.map(() => 15) : closes }]))

let a: Db
let b: Db
beforeAll(() => {
  delete process.env.AI_GATEWAY_API_KEY
  delete process.env.VERCEL
  a = serverInstance()
  b = serverInstance()
})

describe('desk report on Postgres, across server instances', () => {
  it('builds one report when two server instances both find it stale', async () => {
    let releaseHistory!: (h: History) => void
    const held = new Promise<History>((resolve) => (releaseHistory = resolve))
    fake.history = () => held

    const calls = [getDeskReport(a), getDeskReport(b), getDeskReport(a), getDeskReport(b)]
    await vi.waitFor(() => expect(fake.historyCalls).toBeGreaterThan(0))
    // Time for the other instance to start a build of its own, if nothing makes it wait.
    await new Promise((resolve) => setTimeout(resolve, 300))
    releaseHistory(history())
    const results = await Promise.all(calls)

    expect(fake.historyCalls).toBe(1)
    expect(fake.modelCalls).toBe(0)
    expect(await a.select().from(deskRuns)).toHaveLength(1)
    expect(new Set(results.map((r) => r.id)).size).toBe(1)
  })
})
