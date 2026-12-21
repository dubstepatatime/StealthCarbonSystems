/**
 * Authentication (Better Auth): email and password, database sessions in
 * HttpOnly cookies, TOTP two-factor, and rate limits on every auth endpoint.
 */
import 'server-only'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { nextCookies } from 'better-auth/next-js'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { getDb } from '@/lib/db/client'
import { account, rateLimit, session, twoFactor as twoFactorTable, user, verification } from '@/lib/db/schema'
import { env, isProd } from '@/lib/env'
import { authIpHeaders } from '@/lib/security/request'

export const MIN_PASSWORD_LENGTH = 12
/** A session younger than this may perform sensitive actions without re-entering the password. */
export const FRESH_SESSION_SECONDS = 10 * 60
/**
 * Two-factor endpoints the app never calls. Each accepts a signed-in session plus the password and no code, so a
 * stolen cookie and a known password could turn two-factor off (and get a fresh session that passes the go-live
 * gate), read the authenticator secret back, or mint new backup codes. Switched off, they answer 404.
 */
export const DISABLED_TWO_FACTOR_PATHS = ['/two-factor/disable', '/two-factor/get-totp-uri', '/two-factor/generate-backup-codes']
/**
 * Password change, which the app never offers. It needs only a signed-in session and the current password, and with
 * revokeOtherSessions it signs every other device out and hands back a brand-new session, so a stolen cookie and a
 * known password would get a fresh session past the go-live gate and lock the owner out. Switched off, it answers 404.
 */
export const DISABLED_PASSWORD_PATHS = ['/change-password']

async function build() {
  const db = await getDb()
  return betterAuth({
    appName: 'Agentic Trading Desk',
    baseURL: env.appUrl(),
    secret: env.authSecret(),
    trustedOrigins: [env.appUrl()],
    disabledPaths: [...DISABLED_TWO_FACTOR_PATHS, ...DISABLED_PASSWORD_PATHS],
    database: drizzleAdapter(db, { provider: 'pg', schema: { user, session, account, verification, twoFactor: twoFactorTable, rateLimit } }),
    emailAndPassword: { enabled: true, minPasswordLength: MIN_PASSWORD_LENGTH, maxPasswordLength: 128, autoSignIn: true },
    session: { expiresIn: 7 * 24 * 3600, updateAge: 24 * 3600, freshAge: FRESH_SESSION_SECONDS },
    rateLimit: {
      enabled: true,
      storage: 'database',
      window: 60,
      max: 60,
      customRules: {
        '/sign-in/email': { window: 60, max: 5 },
        '/sign-up/email': { window: 3600, max: 5 },
        '/two-factor/*': { window: 60, max: 5 },
      },
    },
    // The rate limits above count per client address, so it comes only from a header the hosting edge sets: on
    // Vercel, x-vercel-forwarded-for. Anywhere else no header is read, and Better Auth counts every client in one
    // allowance per path (logging once that it does) instead of letting a forged header buy a fresh one.
    advanced: { useSecureCookies: isProd(), cookiePrefix: 'sc', ipAddress: { ipAddressHeaders: authIpHeaders() } },
    plugins: [twoFactor({ issuer: 'Agentic Trading Desk' }), nextCookies()],
  })
}

type Auth = Awaited<ReturnType<typeof build>>
const g = globalThis as unknown as { __scAuth?: Promise<Auth> }

export function getAuth(): Promise<Auth> {
  if (!g.__scAuth) {
    g.__scAuth = build()
    g.__scAuth.catch(() => {
      g.__scAuth = undefined
    })
  }
  return g.__scAuth
}
