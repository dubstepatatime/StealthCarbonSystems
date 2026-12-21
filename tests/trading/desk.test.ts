import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MIGRATIONS_FOLDER, type Db } from '@/lib/db/client'
import * as schema from '@/lib/db/schema'
import { INSTRUMENTS } from '@/lib/markets/instruments'
import type { DailySeries } from '@/lib/markets/types'
import { computeFeatures } from '@/lib/trading/indicators'
import { TRADABLE_PRODUCTS } from '@/lib/trading/limits'
import { quantScore } from '@/lib/trading/signals'

type History = Record<string, DailySeries>

/** What the desk's two outside dependencies do in a test, and how often they were asked. */
const fake = vi.hoisted(() => ({
  historyCalls: 0,
  history: (): Promise<unknown> => Promise.reject(new Error('no history set for this test')),
  modelCalls: 0,
  model: (): Promise<unknown> => Promise.reject(new Error('no model set for this test')),
}))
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
    return fake.model()
  },
}))

const { buildDeskReport, getDeskReport, DESK_TTL_MS } = await import('@/lib/trading/desk')
const { deskRuns } = schema

const DAY = 86_400
const NOW = new Date('2026-11-26T12:00:00Z')
// deterministic wobble so volatility is never zero
const wobble = (i: number) => 1 + 0.01 * Math.sin(i * 1.7)
const closes = (f: (i: number) => number) => Array.from({ length: 260 }, (_, i) => f(i) * wobble(i))
const UP = closes((i) => 100 * 1.004 ** i)
const FLAT = closes(() => 100)
const CALM_VIX = closes(() => 15)

const seriesOf = (id: string, c: number[]): DailySeries => ({ id, symbol: INSTRUMENTS.find((i) => i.id === id)!.symbol, t: c.map((_, i) => 1_700_000_000 + i * DAY), c })
/** Every instrument has history; `trend` is what all but the volatility index are doing. */
const completeHistory = (trend = UP): History => Object.fromEntries(INSTRUMENTS.map((i) => [i.id, seriesOf(i.id, i.id === 'vix' ? CALM_VIX : trend)]))
const without = (history: History, ids: string[]): History => Object.fromEntries(Object.entries(history).filter(([id]) => !ids.includes(id)))
const YAHOO_IDS = INSTRUMENTS.filter((i) => i.source === 'yahoo').map((i) => i.id)
const REGIME_IDS = ['vix', 'spx', 'ixic', 'ftse', 'dax', 'n225', 'hsi']

const modelSays = (regime: string) => async () => ({ output: { regime, narrative: 'Model narrative.', assets: [{ productId: 'BTC-USD', view: 0.2, rationale: 'Model reason.' }] } })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}
const settle = () => new Promise((r) => setTimeout(r, 50))

beforeEach(() => {
  fake.historyCalls = 0
  fake.modelCalls = 0
  fake.history = () => Promise.reject(new Error('no history set for this test'))
  fake.model = () => Promise.reject(new Error('no model set for this test'))
  delete process.env.AI_GATEWAY_API_KEY
  delete process.env.VERCEL_OIDC_TOKEN
  // On Vercel the analyst is on without a key, so a run on Vercel would call the gateway in the no-AI cases.
  delete process.env.VERCEL
})
afterEach(() => {
  delete process.env.AI_GATEWAY_API_KEY
})

describe('desk report: complete data', () => {
  it('reads the regime and every tradable product from the rules, as before', async () => {
    const history = completeHistory()
    const report = await buildDeskReport(history, NOW)
    const score = quantScore(computeFeatures(UP.map((c, i) => ({ t: i, o: c, h: c, l: c, c, v: 0 })))!)
    expect(score).toBeGreaterThan(0.4)
    expect(report).toMatchObject({
      asOf: NOW.toISOString(),
      source: 'quant',
      regime: 'risk_on',
      narrative: 'Rules-based read: the regime is risk-on. us BULLISH, global BULLISH, crypto BULLISH, metals BULLISH.',
      segments: ['us', 'global', 'crypto', 'metals'].map((segment) => ({ segment, score, word: 'BULLISH' })),
    })
    expect(report.signals.map((s) => s.productId)).toEqual([...TRADABLE_PRODUCTS])
    for (const s of report.signals) expect(s).toMatchObject({ quantScore: score, aiView: null, conviction: score, word: 'BULLISH' })
  })

  it('lists nothing as missing', async () => {
    expect((await buildDeskReport(completeHistory(), NOW)).missingInputs).toEqual([])
  })
})

describe('desk report: missing inputs fail closed', () => {
  it('is risk-off and says what was missing when there is no Yahoo data at all', async () => {
    const report = await buildDeskReport(without(completeHistory(), YAHOO_IDS), NOW)
    expect(report.regime).toBe('risk_off')
    expect(report.missingInputs).toEqual(REGIME_IDS)
    expect(report.narrative).toContain('held at risk-off')
    // crypto history is still there, so the products still get their signals
    expect(report.signals.map((s) => s.productId)).toEqual([...TRADABLE_PRODUCTS])
  })

  it('is risk-off without the volatility index, and without any equity index', async () => {
    const noVix = await buildDeskReport(without(completeHistory(), ['vix']), NOW)
    expect(noVix).toMatchObject({ regime: 'risk_off', missingInputs: ['vix'] })
    const noEquities = await buildDeskReport(without(completeHistory(), REGIME_IDS.slice(1)), NOW)
    expect(noEquities).toMatchObject({ regime: 'risk_off', missingInputs: REGIME_IDS.slice(1) })
  })

  it('still reads the regime when only some equity indices are missing, and lists them', async () => {
    const report = await buildDeskReport(without(completeHistory(), ['dax', 'hsi']), NOW)
    expect(report).toMatchObject({ regime: 'risk_on', missingInputs: ['dax', 'hsi'] })
    expect(report.narrative).not.toContain('held at risk-off')
  })

  it('gives a tradable product with no history no signal, and lists it', async () => {
    const report = await buildDeskReport(without(completeHistory(), ['btc']), NOW)
    expect(report.signals.map((s) => s.productId)).toEqual(['ETH-USD', 'SOL-USD', 'PAXG-USD'])
    expect(report.missingInputs).toEqual(['BTC-USD'])
    expect(report.regime).toBe('risk_on')
  })
})

describe('desk report: the AI analyst', () => {
  beforeEach(() => {
    process.env.AI_GATEWAY_API_KEY = 'test-key'
  })

  it('may move a regime read from data by one step', async () => {
    fake.model = modelSays('risk_on')
    const report = await buildDeskReport(completeHistory(FLAT), NOW)
    expect(fake.modelCalls).toBe(1)
    expect(report).toMatchObject({ source: 'ai+quant', regime: 'risk_on', narrative: 'Model narrative.' })
  })

  it('cannot move a risk-off that was forced by missing inputs', async () => {
    for (const said of ['risk_on', 'neutral']) {
      fake.model = modelSays(said)
      const report = await buildDeskReport(without(completeHistory(), YAHOO_IDS), NOW)
      expect(report).toMatchObject({ source: 'ai+quant', regime: 'risk_off' })
      // the model's view of a product still counts; only the regime is held
      expect(report.signals.find((s) => s.productId === 'BTC-USD')).toMatchObject({ aiView: 0.2, rationale: 'Model reason.' })
    }
    expect(fake.modelCalls).toBe(2)
  })
})

describe('getDeskReport', () => {
  let client: PGlite
  let db: Db
  const connect = () => drizzle({ client, schema }) as unknown as Db
  const HOUR = 3_600_000
  const legacyReport = { asOf: new Date(Date.now() - 5 * HOUR).toISOString(), source: 'quant', regime: 'neutral', narrative: 'Stored before the field existed.', segments: [], signals: [] }
  const store = (ageMs: number) => db.insert(deskRuns).values({ source: 'quant', regime: 'neutral', report: legacyReport, marketAsOf: new Date(Date.now() - ageMs), createdAt: new Date(Date.now() - ageMs) })
  const rows = () => db.select().from(deskRuns)

  beforeAll(async () => {
    client = new PGlite()
    await migrate(drizzle({ client, schema }), { migrationsFolder: MIGRATIONS_FOLDER })
    db = connect()
  })
  beforeEach(async () => {
    await db.delete(deskRuns)
    fake.history = async () => completeHistory()
  })

  it('loads a stored report from before missingInputs existed, reading it as empty', async () => {
    await store(HOUR)
    const { report } = await getDeskReport(db)
    expect(report).toEqual({ ...legacyReport, missingInputs: [] })
    expect(fake.historyCalls).toBe(0)
  })

  it('builds one report for 20 concurrent callers that find it stale', async () => {
    expect(DESK_TTL_MS).toBeLessThan(5 * HOUR)
    await store(5 * HOUR)
    process.env.AI_GATEWAY_API_KEY = 'test-key'
    fake.model = modelSays('risk_on')
    const gate = deferred<History>()
    fake.history = () => gate.promise

    // Waiters must share the build in this process, not each hold a pooled connection queueing on the database lock.
    const transactions = vi.spyOn(db, 'transaction')
    const calls = Array.from({ length: 20 }, () => getDeskReport(db))
    await settle() // every caller has read the stale report and is waiting on the build
    gate.resolve(completeHistory())
    const results = await Promise.all(calls)

    expect(fake.historyCalls).toBe(1)
    expect(fake.modelCalls).toBe(1)
    expect(transactions).toHaveBeenCalledTimes(1)
    expect(await rows()).toHaveLength(2) // the stale one and one new one
    expect(new Set(results.map((r) => r.id)).size).toBe(1)
    expect(results[0]!.report.source).toBe('ai+quant')
    // and the next caller reuses what was stored
    expect((await getDeskReport(db)).id).toBe(results[0]!.id)
    expect(fake.historyCalls).toBe(1)
  })

  it('builds one report when two handles on one embedded database, which runs transactions one at a time, both find it stale (the lock across server instances is tested in tests/postgres)', async () => {
    const other = connect() // a second handle: nothing in-process is shared with `db`
    const gate = deferred<History>()
    fake.history = () => gate.promise

    const calls = [getDeskReport(db), getDeskReport(other), getDeskReport(db), getDeskReport(other)]
    await settle()
    gate.resolve(completeHistory())
    const results = await Promise.all(calls)

    expect(fake.historyCalls).toBe(1)
    expect(await rows()).toHaveLength(1)
    expect(new Set(results.map((r) => r.id)).size).toBe(1)
  })

  it('does not keep a failed build: the next caller tries again', async () => {
    fake.history = () => Promise.reject(new Error('No market history available'))
    const failed = await Promise.allSettled([getDeskReport(db), getDeskReport(db)])
    expect(failed.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(fake.historyCalls).toBe(1)
    expect(await rows()).toHaveLength(0)

    fake.history = async () => completeHistory()
    expect((await getDeskReport(db)).report.regime).toBe('risk_on')
  })

  it('records why the AI analyst took no part, and still returns the rules-only report', async () => {
    const skipped = await getDeskReport(db)
    expect(skipped.report.source).toBe('quant')
    expect(fake.modelCalls).toBe(0)
    expect((await rows())[0]).toMatchObject({ id: skipped.id, source: 'quant', error: expect.stringMatching(/^AI analyst skipped: no AI Gateway credentials/) })

    await db.delete(deskRuns)
    process.env.AI_GATEWAY_API_KEY = 'test-key'
    fake.model = () => Promise.reject(new Error('gateway said no'))
    const failed = await getDeskReport(db)
    expect(failed.report).toMatchObject({ source: 'quant', regime: 'risk_on' })
    expect((await rows())[0]).toMatchObject({ id: failed.id, source: 'quant', error: 'AI analyst failed: Error: gateway said no' })

    await db.delete(deskRuns)
    fake.model = modelSays('risk_on')
    const tilted = await getDeskReport(db)
    expect((await rows())[0]).toMatchObject({ id: tilted.id, source: 'ai+quant', error: null })
    // what the desk is told: whether the analyst took part, never why not
    expect([skipped.analystUsed, failed.analystUsed, tilted.analystUsed]).toEqual([false, false, true])
    expect(JSON.stringify(failed)).not.toContain('gateway said no')
  })

  it('says whether the AI analyst took part in a stored report, and never why not (gap-09)', async () => {
    const cases = [
      { source: 'quant', error: 'AI analyst failed: Error: the provider said something', analystUsed: false },
      { source: 'ai+quant', error: null, analystUsed: true },
      // stored before the reason was recorded: no error, and the rules alone built it
      { source: 'quant', error: null, analystUsed: false },
      // a stored error counts whatever the source says
      { source: 'ai+quant', error: 'AI analyst failed: Error: the provider said something', analystUsed: false },
    ] as const
    for (const c of cases) {
      await db.delete(deskRuns)
      await db.insert(deskRuns).values({ source: c.source, regime: 'neutral', report: { ...legacyReport, source: c.source }, marketAsOf: new Date(), error: c.error })
      const desk = await getDeskReport(db)
      expect(desk.analystUsed).toBe(c.analystUsed)
      expect(JSON.stringify(desk)).not.toContain('the provider said')
    }
    expect(fake.historyCalls).toBe(0)
  })

  it('says a stored report holds the regime only when the volatility index or every equity index was missing (markets-02)', async () => {
    const cases: [string[] | undefined, boolean][] = [
      [['vix'], true],
      [REGIME_IDS.slice(1), true],
      [['dax', 'hsi'], false], // the other equity indices still give the regime
      [['BTC-USD'], false],
      [[], false],
      [undefined, false], // stored before the field existed
    ]
    for (const [missingInputs, held] of cases) {
      await db.delete(deskRuns)
      await db.insert(deskRuns).values({ source: 'quant', regime: 'risk_off', report: { ...legacyReport, ...(missingInputs && { missingInputs }) }, marketAsOf: new Date() })
      expect((await getDeskReport(db)).regimeHeld).toBe(held)
    }
  })

  it('hands out a newly built report as held exactly when the build held its regime at risk-off', async () => {
    for (const [gone, held] of [[YAHOO_IDS, true], [['vix'], true], [['dax', 'hsi'], false]] as const) {
      await db.delete(deskRuns)
      fake.history = async () => without(completeHistory(), [...gone])
      const desk = await getDeskReport(db)
      expect(desk.regimeHeld).toBe(held)
      expect(desk.report.regime === 'risk_off').toBe(held)
    }
  })
})
