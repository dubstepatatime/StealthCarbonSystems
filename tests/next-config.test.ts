import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import nextConfig from '@/next.config.mjs'

// Next's own routing code, required as the CommonJS it ships as.
const require = createRequire(import.meta.url)
const { default: loadCustomRoutes } = require('next/dist/lib/load-custom-routes') as typeof import('next/dist/lib/load-custom-routes')
const { buildCustomRoute: toManifestRoute } = require('next/dist/lib/build-custom-route') as typeof import('next/dist/lib/build-custom-route')
const { buildCustomRoute: toServerRoute } = require('next/dist/server/lib/router-utils/filesystem') as typeof import('next/dist/server/lib/router-utils/filesystem')

/**
 * The headers next.config.mjs gives a path: the rules as a build validates and
 * processes them, matched as `next start` matches them, a later rule replacing
 * an earlier one's value. The regex the build writes to routes-manifest.json
 * for the deployment must agree on every rule.
 */
async function headersFor(pathname: string): Promise<Record<string, string>> {
  const { headers } = await loadCustomRoutes(nextConfig)
  const out: Record<string, string> = {}
  for (const route of headers) {
    const matched = Boolean(toServerRoute('header', route).match(pathname))
    expect(new RegExp(toManifestRoute('header', route).regex).test(pathname), `${route.source} on ${pathname}`).toBe(matched)
    if (matched) for (const { key, value } of route.headers) out[key.toLowerCase()] = value
  }
  return out
}

describe('next.config.mjs headers', () => {
  it('keeps no-store on every API path but /api/markets, whose own shared-cache header must not be replaced', async () => {
    for (const path of ['/api/auth/x', '/api/billing/webhook', '/api/cron/tick', '/api/coinbase/callback']) {
      expect((await headersFor(path))['cache-control'], path).toBe('no-store')
    }

    const markets = await headersFor('/api/markets')
    expect(markets['cache-control']).toBeUndefined()
    // It keeps the API's content policy and the site-wide security headers.
    expect(markets['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'")
    expect(markets['strict-transport-security']).toMatch(/^max-age=\d+/)
  })
})
