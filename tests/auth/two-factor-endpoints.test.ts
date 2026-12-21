/**
 * H5.1: once two-factor is on, the password alone cannot turn it off, read the authenticator secret back, or reissue
 * the backup codes. Better Auth serves all three to any signed-in session that sends the password and no code, and the
 * app never calls them, so lib/auth/server.ts switches them off. Setting two-factor up and proving a code still work.
 */
import { createHmac } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/db/client'
import { account, session, twoFactor, user } from '@/lib/db/schema'
import { freshDb } from '../db/helpers'

const h = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('@/lib/db/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db/client')>()), getDb: async () => h.db }))

import { DISABLED_PASSWORD_PATHS, DISABLED_TWO_FACTOR_PATHS, getAuth } from '@/lib/auth/server'

/** The auth instance is built once per process. Each test builds its own on its own database, so rate limits start over. */
const cached = globalThis as unknown as { __scAuth?: unknown }

beforeEach(async () => {
  h.db = await freshDb()
  cached.__scAuth = undefined
})
afterEach(() => {
  cached.__scAuth = undefined
})

const ORIGIN = 'http://localhost:3000'
const EMAIL = 'owner@example.test'
const PASSWORD = 'correct-horse-battery-0'

/** The cookies the browser would hold: each response's Set-Cookie replaces the value of that name, so a rotated session carries forward. */
type Jar = Map<string, string>

async function post(jar: Jar, path: string, body: unknown): Promise<Response> {
  const auth = await getAuth()
  const res = await auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: JSON.stringify(body),
    }),
  )
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(';')[0]
    const at = pair.indexOf('=')
    const name = pair.slice(0, at)
    const value = pair.slice(at + 1)
    if (value === '' || /max-age=0\b/i.test(line)) jar.delete(name)
    else jar.set(name, value)
  }
  return res
}

/** RFC 4648 base32, as the otpauth URI carries the secret. */
function base32Decode(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const c of text.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0')
  const bytes: number[] = []
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2))
  return Buffer.from(bytes)
}

/** The current RFC 6238 code (SHA-1, 30 seconds, 6 digits), as an authenticator app would show it. Better Auth's own helper is not a dependency of the project, so this stands in for it. */
function totpNow(totpURI: string): string {
  const key = base32Decode(new URL(totpURI).searchParams.get('secret') ?? '')
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const mac = createHmac('sha1', key).update(counter).digest()
  const offset = mac[mac.length - 1] & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** What the database holds for the account's second factor. */
async function stored() {
  const db = h.db as Db
  const [u] = await db.select().from(user).where(eq(user.email, EMAIL))
  const rows = await db.select().from(twoFactor).where(eq(twoFactor.userId, u.id))
  return { twoFactorEnabled: u.twoFactorEnabled, rows: rows.map((r) => ({ id: r.id, secret: r.secret, backupCodes: r.backupCodes, verified: r.verified })) }
}

/** Create an account and turn two-factor on the way the app does: enable with the password, then prove a code. */
async function signedInWithTwoFactor(): Promise<Jar> {
  const jar: Jar = new Map()
  expect((await post(jar, '/sign-up/email', { email: EMAIL, password: PASSWORD, name: 'Owner' })).status).toBe(200)
  expect(jar.size).toBeGreaterThan(0)

  const enabled = await post(jar, '/two-factor/enable', { password: PASSWORD })
  expect(enabled.status).toBe(200)
  const { totpURI } = (await enabled.json()) as { totpURI: string }
  expect((await post(jar, '/two-factor/verify-totp', { code: totpNow(totpURI) })).status).toBe(200)

  const state = await stored()
  expect(state.twoFactorEnabled).toBe(true)
  expect(state.rows).toHaveLength(1)
  expect(state.rows[0].verified).toBe(true)
  return jar
}

describe('the second factor cannot be removed, read or reissued with the password alone (H5.1)', () => {
  const paths = ['/two-factor/disable', '/two-factor/get-totp-uri', '/two-factor/generate-backup-codes']

  it('switches off exactly the three endpoints the app never calls', () => {
    expect([...DISABLED_TWO_FACTOR_PATHS].sort()).toEqual([...paths].sort())
  })

  it.each(paths)('POST %s with the right password answers 404 and changes nothing', async (path) => {
    const jar = await signedInWithTwoFactor()
    const before = await stored()

    const res = await post(jar, path, { password: PASSWORD })
    expect(res.status).toBe(404)
    expect(await res.text()).not.toMatch(/otpauth:|backupCodes/)

    expect(await stored()).toEqual(before)
  })
})

describe('the password alone cannot change the password and mint a fresh session', () => {
  it('switches off the password change the app never offers', () => {
    expect(DISABLED_PASSWORD_PATHS).toEqual(['/change-password'])
  })

  it('POST /change-password from a stale session answers 404 and keeps the password, the session and its age', async () => {
    const jar = await signedInWithTwoFactor()
    const db = h.db as Db
    const [u] = await db.select().from(user).where(eq(user.email, EMAIL))

    // Age the session past the recent-sign-in window, as a stolen cookie would be.
    const hourAgo = new Date(Date.now() - 3600_000)
    await db.update(session).set({ createdAt: hourAgo }).where(eq(session.userId, u.id))
    const sessionsBefore = await db.select({ id: session.id, token: session.token, createdAt: session.createdAt }).from(session).where(eq(session.userId, u.id))
    const [credentialBefore] = await db.select({ password: account.password }).from(account).where(eq(account.userId, u.id))
    const cookiesBefore = new Map(jar)

    const res = await post(jar, '/change-password', { currentPassword: PASSWORD, newPassword: 'attacker-chosen-pass-1', revokeOtherSessions: true })
    expect(res.status).toBe(404)

    expect(jar).toEqual(cookiesBefore)
    expect(await db.select({ id: session.id, token: session.token, createdAt: session.createdAt }).from(session).where(eq(session.userId, u.id))).toEqual(sessionsBefore)
    expect(sessionsBefore.every((s) => s.createdAt.getTime() === hourAgo.getTime())).toBe(true)
    expect(await db.select({ password: account.password }).from(account).where(eq(account.userId, u.id))).toEqual([credentialBefore])
    expect((await stored()).twoFactorEnabled).toBe(true)
  })
})
