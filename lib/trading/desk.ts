/**
 * The desk: one shared read of the markets that every agent uses.
 *
 * It is built from market data only and never sees anything about a user.
 * The numbers come from the rules in ./signals. When an AI model is
 * configured it may tilt each conviction by a bounded amount and writes the
 * narrative; if it is missing, slow or returns nonsense, the desk falls back
 * to the rules alone and records why with the run.
 *
 * Missing market data fails closed: without the volatility index or any
 * equity index the regime is risk-off and the model may not move it, and the
 * report lists what it was built without.
 */
import 'server-only'
import { generateText, Output } from 'ai'
import { desc, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db, DbOrTx } from '@/lib/db/client'
import { deskRuns } from '@/lib/db/schema'
import { env } from '@/lib/env'
import { INSTRUMENTS } from '@/lib/markets/instruments'
import { getDailyHistory } from '@/lib/markets/service'
import type { DailySeries, Segment } from '@/lib/markets/types'
import { computeFeatures, type Features } from './indicators'
import { TRADABLE_PRODUCTS } from './limits'
import { boundRegime, buildAssetSignal, quantRegime, quantScore, regimeInputsMissing, signalWord } from './signals'
import type { AssetSignal, Regime, SignalWord } from './types'

export interface DeskReport {
  asOf: string
  source: 'ai+quant' | 'quant'
  regime: Regime
  narrative: string
  segments: { segment: Segment; score: number; word: SignalWord }[]
  signals: AssetSignal[]
  /**
   * What the report had to be built without: regime inputs by instrument id
   * ('vix', 'spx', ...) and tradable products with no price history by product
   * id ('BTC-USD'). Reports stored before this field existed do not have it;
   * getDeskReport reads that as empty.
   */
  missingInputs?: string[]
}

/** How long a desk report is reused before a new one is built. */
export const DESK_TTL_MS = 4 * 3_600_000

/** The equity indices the regime is read from, with the volatility index. */
const REGIME_EQUITY_IDS = ['spx', 'ixic', 'ftse', 'dax', 'n225', 'hsi']

const featuresOf = (s: DailySeries | undefined): Features | null => (s ? computeFeatures(s.c.map((c, i) => ({ t: s.t[i]!, o: c, h: c, l: c, c, v: 0 }))) : null)

const aiSchema = z.object({
  regime: z.enum(['risk_on', 'neutral', 'risk_off']),
  narrative: z.string().max(700),
  assets: z.array(z.object({ productId: z.enum(TRADABLE_PRODUCTS), view: z.number().min(-1).max(1), rationale: z.string().max(240) })).max(TRADABLE_PRODUCTS.length),
})

const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`)

/** The model's answer, or the reason there is none. The reason is stored with the run, so "Rules only" is never silent. */
type AnalystResult = { output: z.infer<typeof aiSchema>; error: null } | { output: null; error: string }

async function askModel(lines: string[], regime: Regime, regimeForced: boolean): Promise<AnalystResult> {
  if (!env.aiEnabled()) return { output: null, error: 'AI analyst skipped: no AI Gateway credentials (AI_GATEWAY_API_KEY is not set and the app is not running on Vercel)' }
  try {
    const { output } = await generateText({
      model: env.aiModel(),
      output: Output.object({ schema: aiSchema }),
      abortSignal: AbortSignal.timeout(20_000),
      system:
        'You are a cross-market analyst. You are given only computed statistics. Return a market regime, a short plain narrative with no promises or advice, and for each crypto product a view from -1 (strongly negative) to 1 (strongly positive) with a one-sentence reason. Be conservative: when the evidence is mixed, stay near zero.',
      prompt: `Rules-based regime: ${regime}${regimeForced ? ' (held there because the volatility index or every equity index is missing; it will not be changed)' : ''}\n\n${lines.join('\n')}`,
    })
    return { output, error: null }
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error'
    return { output: null, error: `AI analyst failed: ${detail}`.slice(0, 500) }
  }
}

/** A desk report, with the reason the AI analyst took no part in it (null when it did). */
export async function buildDeskRun(history: Record<string, DailySeries>, now = new Date()): Promise<{ report: DeskReport; analystError: string | null }> {
  const features = new Map<string, Features>()
  for (const i of INSTRUMENTS) {
    const f = featuresOf(history[i.id])
    if (f) features.set(i.id, f)
  }
  const score = (id: string) => (features.has(id) ? quantScore(features.get(id)!) : null)
  const regimeInputs = { equityScores: REGIME_EQUITY_IDS.map(score).filter((v): v is number => v !== null), vix: features.get('vix')?.last ?? null }
  const baseRegime = quantRegime(regimeInputs)
  // Missing regime inputs force the most cautious regime, and the model may not move it.
  const regimeForced = regimeInputsMissing(regimeInputs)
  const missingInputs = ['vix', ...REGIME_EQUITY_IDS].filter((id) => !features.has(id))

  const lines = INSTRUMENTS.filter((i) => features.has(i.id)).map((i) => {
    const f = features.get(i.id)!
    return `${i.name} (${i.symbol}, ${i.segment}): 30-session return ${pct(f.ret30d)}, 7-session ${pct(f.ret7d)}, vs 50-session mean ${pct(f.sma50Dist)}, RSI ${f.rsi14?.toFixed(0) ?? 'n/a'}, from 90-session high ${pct(f.drawdown90d)}, rules score ${quantScore(f)}`
  })
  const { output: ai, error: analystError } = await askModel(lines, baseRegime, regimeForced)

  const signals: AssetSignal[] = []
  for (const productId of TRADABLE_PRODUCTS) {
    const instrument = INSTRUMENTS.find((i) => i.symbol === productId)
    const f = instrument ? features.get(instrument.id) : undefined
    if (!f) {
      // No history, no signal: the allocator holds what it has. The gap is recorded, not silent.
      missingInputs.push(productId)
      continue
    }
    const view = ai?.assets.find((a) => a.productId === productId)
    signals.push(buildAssetSignal(productId, f, view ? { view: view.view, rationale: view.rationale } : null))
  }

  const segments = (['us', 'global', 'crypto', 'metals'] as Segment[]).map((segment) => {
    const scores = INSTRUMENTS.filter((i) => i.segment === segment && i.id !== 'vix').map((i) => score(i.id)).filter((v): v is number => v !== null)
    const mean = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 1000) / 1000 : 0
    return { segment, score: mean, word: signalWord(mean) }
  })
  const regime = boundRegime(baseRegime, ai?.regime ?? null, regimeForced)
  const narrative = ai?.narrative ?? `Rules-based read: the regime is ${regime.replace('_', '-')}. ${segments.map((s) => `${s.segment} ${s.word}`).join(', ')}.`
  const report: DeskReport = {
    asOf: now.toISOString(),
    source: ai ? 'ai+quant' : 'quant',
    regime,
    narrative: regimeForced ? `Market data needed to read the regime is missing, so it is held at risk-off. ${narrative}` : narrative,
    segments,
    signals,
    missingInputs,
  }
  return { report, analystError }
}

export async function buildDeskReport(history: Record<string, DailySeries>, now = new Date()): Promise<DeskReport> {
  return (await buildDeskRun(history, now)).report
}

/**
 * The current report, as getDeskReport hands it out. Why the AI analyst took no part stays in
 * desk_runs.error and never leaves this module: the report is shared by every user, and that text can
 * hold a provider's own message. Only whether the analyst took part does.
 */
export interface StoredDesk {
  id: string
  report: DeskReport & { missingInputs: string[] }
  /** The AI analyst's answer went into this report. */
  analystUsed: boolean
  /** The regime is held at risk-off because the volatility index, or every equity index, was missing. */
  regimeHeld: boolean
}

function storedDesk(id: string, report: DeskReport, error: string | null): StoredDesk {
  const missingInputs = report.missingInputs ?? []
  return {
    id,
    report: { ...report, missingInputs },
    // A run stored before the reason was recorded has no error either, so the report's own source decides too.
    analystUsed: error === null && report.source === 'ai+quant',
    regimeHeld: missingInputs.includes('vix') || REGIME_EQUITY_IDS.every((i) => missingInputs.includes(i)),
  }
}

/** The stored report, if it is still inside its reuse window. */
async function freshStoredReport(db: DbOrTx, now: Date): Promise<StoredDesk | null> {
  const [latest] = await db.select().from(deskRuns).orderBy(desc(deskRuns.createdAt)).limit(1)
  if (!latest || now.getTime() - latest.createdAt.getTime() >= DESK_TTL_MS) return null
  return storedDesk(latest.id, latest.report as DeskReport, latest.error)
}

/** Postgres advisory-lock key for "a desk report is being rebuilt". Any fixed number no other lock uses. */
const DESK_REBUILD_LOCK = 7_316_004_001

/**
 * Build and store a new report, unless another server instance did so while
 * this one waited. The transaction-scoped advisory lock lets one instance
 * build at a time; the rest block on it, then find the stored report on the
 * re-read. The lock goes with the transaction, so a builder that dies cannot
 * leave it held. tests/postgres/desk.test.ts checks this on a real Postgres
 * server; the embedded test database runs transactions one at a time.
 */
async function rebuild(db: Db, now: Date): Promise<StoredDesk> {
  return db.transaction(async (tx) => {
    // Waiting for another instance's build can outlast the pool's statement timeout (a build includes a 20s model call).
    await tx.execute(sql`set local statement_timeout = 60000`)
    await tx.execute(sql`select pg_advisory_xact_lock(${DESK_REBUILD_LOCK})`)
    const stored = await freshStoredReport(tx, now)
    if (stored) return stored
    const { report, analystError } = await buildDeskRun(await getDailyHistory(), now)
    const [row] = await tx
      .insert(deskRuns)
      .values({ source: report.source, regime: report.regime, report, marketAsOf: now, models: report.source === 'ai+quant' ? { orchestrator: env.aiModel() } : undefined, error: analystError })
      .returning({ id: deskRuns.id })
    return storedDesk(row!.id, report, analystError)
  })
}

/** One rebuild per database handle in this process; every caller that finds the report stale shares it. */
const rebuilding = new WeakMap<Db, Promise<StoredDesk>>()

/** The current desk report: the stored one if it is fresh, otherwise a new one — built once however many callers ask. */
export async function getDeskReport(db: Db, now = new Date()): Promise<StoredDesk> {
  const stored = await freshStoredReport(db, now)
  if (stored) return stored
  let pending = rebuilding.get(db)
  if (!pending) {
    pending = rebuild(db, now).finally(() => rebuilding.delete(db))
    rebuilding.set(db, pending)
  }
  return pending
}
