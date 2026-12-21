import { NextResponse } from 'next/server'
import { getMarketSnapshot } from '@/lib/markets/service'

// Runs on every request that reaches the origin; freshness is decided by the service's own cache.
export const dynamic = 'force-dynamic'

/**
 * A shared cache may answer for five seconds and keep answering for a further
 * 25 while it fetches a new copy, so a burst of anonymous requests reaches this
 * function a handful of times, not once per request. The response is the same
 * for every caller and sets no cookie.
 *
 * It is sent twice: as Cache-Control, which next.config.mjs leaves alone on
 * this one path (every other /api route gets no-store there, and a header set
 * by routing wins over the handler's), and as CDN-Cache-Control for Vercel's
 * cache. max-age=0 makes a browser ask again each time, which suits a client
 * that polls.
 */
const SHARED_CACHE = 'public, max-age=0, s-maxage=5, stale-while-revalidate=25'

/** Public, read-only, takes no input. The service caches and backs off, so traffic here does not multiply upstream calls. */
export async function GET() {
  try {
    return NextResponse.json(await getMarketSnapshot(), { headers: { 'Cache-Control': SHARED_CACHE, 'CDN-Cache-Control': SHARED_CACHE } })
  } catch {
    return NextResponse.json({ error: 'Market data is unavailable.' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'CDN-Cache-Control': 'no-store' } })
  }
}
