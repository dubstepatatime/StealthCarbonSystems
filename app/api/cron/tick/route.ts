import { NextResponse } from 'next/server'
import { getDb } from '@/lib/db/client'
import { env } from '@/lib/env'
import { safeEqual } from '@/lib/security/crypto'
import { getDeskReport } from '@/lib/trading/desk'
import { claimDueAgents, expireProposals, platformHalted, runAgentTick } from '@/lib/trading/engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Time for running agents, counted from when the desk report is ready (building it can take half a minute). */
const RUN_BUDGET_MS = 40_000
/**
 * No new run starts this close to the platform's stop at maxDuration. That is room for a paper run or a live
 * run's usual few requests, not a guarantee: a live run that meets slow responses can still be stopped by the
 * platform. Its lease then expires after five minutes, and an order it sent stays unsettled until the next
 * live run settles it with Coinbase.
 */
const RESERVE_MS = 20_000

/** The scheduler entry point. Only the platform's cron, which holds CRON_SECRET, may call it. */
export async function GET(request: Request) {
  const sent = request.headers.get('authorization') ?? ''
  if (!safeEqual(sent, `Bearer ${env.cronSecret()}`)) return new Response(null, { status: 401 })
  const lastStart = Date.now() + maxDuration * 1000 - RESERVE_MS
  const db = await getDb()
  await expireProposals(db)
  if (await platformHalted(db)) return NextResponse.json({ halted: true })
  const desk = await getDeskReport(db)
  const deadline = Math.min(Date.now() + RUN_BUDGET_MS, lastStart)
  const outcomes: Record<string, number> = {}
  // One agent at a time: an agent this invocation does not reach is never leased, so it stays
  // available to its owner and due for the next cron. Live agents and the longest overdue go first.
  while (Date.now() < deadline) {
    const [id] = await claimDueAgents(db, 1)
    if (!id) break
    const { outcome } = await runAgentTick(db, id, desk, 'scheduled')
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
  }
  return NextResponse.json({ regime: desk.report.regime, outcomes })
}
