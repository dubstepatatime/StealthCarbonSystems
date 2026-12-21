import { afterEach, describe, expect, it, vi } from 'vitest'
import { env } from '@/lib/env'

type GatewayVar = 'AI_GATEWAY_API_KEY' | 'VERCEL' | 'VERCEL_OIDC_TOKEN'

/** Sets exactly these variables and clears the others, so nothing leaks in from the shell. */
function only(vars: Partial<Record<GatewayVar, string>>) {
  for (const name of ['AI_GATEWAY_API_KEY', 'VERCEL', 'VERCEL_OIDC_TOKEN'] as const) vi.stubEnv(name, vars[name] ?? '')
}

describe('env.aiEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is off with no gateway key when not running on Vercel', () => {
    only({})
    expect(env.aiEnabled()).toBe(false)
  })

  it('is on with a gateway key', () => {
    only({ AI_GATEWAY_API_KEY: 'test-key' })
    expect(env.aiEnabled()).toBe(true)
  })

  it('is on in a Vercel function without a key, which has no VERCEL_OIDC_TOKEN variable: the gateway reads the token from the request', () => {
    only({ VERCEL: '1' })
    expect(env.aiEnabled()).toBe(true)
  })
})
