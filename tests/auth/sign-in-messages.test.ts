import { TWO_FACTOR_ERROR_CODES as TF } from 'better-auth/client/plugins'
import { describe, expect, it } from 'vitest'
import { type AuthError, SIGN_IN_MESSAGES as M, setupRefusal, signInFailure } from '@/lib/auth/sign-in-messages'

/**
 * Refusals as Better Auth 1.7 sends them. The rate limiter answers 429 with no
 * code (api/rate-limiter). The two-factor plugin sends ACCOUNT_TEMPORARILY_LOCKED
 * as 429, TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE as 400 and INVALID_TWO_FACTOR_COOKIE
 * as 401 (plugins/two-factor/verify-two-factor). The two-factor codes come from
 * the library itself, so a renamed code fails here.
 */
const twoFactor = (status: number, { code, message }: { code: string; message: string }): AuthError => ({ status, code, message })
const rateLimited: AuthError = { status: 429, message: 'Too many requests. Please try again later.' }
const locked = twoFactor(429, TF.ACCOUNT_TEMPORARILY_LOCKED)
const tooManyCodes = twoFactor(400, TF.TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE)
const promptGone = twoFactor(401, TF.INVALID_TWO_FACTOR_COOKIE)
const wrongCode = twoFactor(401, TF.INVALID_CODE)
const wrongBackupCode = twoFactor(401, TF.INVALID_BACKUP_CODE)
const wrongPassword: AuthError = { status: 401, code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' }
const emailTaken: AuthError = { status: 422, code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL', message: 'User already exists. Use another email.' }
const serverDown: AuthError = { status: 500, message: 'relation "user" does not exist' }

describe('sign-in form messages', () => {
  it('tells a rate-limited user to wait a minute instead of calling the password or code wrong', () => {
    expect(signInFailure('sign-in', rateLimited)).toEqual({ message: M.tooManyAttempts, restart: false })
    expect(signInFailure('code', rateLimited)).toEqual({ message: M.tooManyAttempts, restart: false })
    expect(M.tooManyAttempts).toMatch(/wait a minute/i)
  })

  it('says that sign-in is locked, and for how long, after too many wrong codes', () => {
    expect(signInFailure('code', locked)).toEqual({ message: M.locked, restart: false })
    expect(M.locked).toMatch(/15 minutes/)
  })

  it('sends the user back to the password step when the code prompt has expired or is used up', () => {
    expect(signInFailure('code', promptGone)).toEqual({ message: M.promptEnded, restart: true })
    expect(signInFailure('code', tooManyCodes)).toEqual({ message: M.promptEnded, restart: true })
    expect(M.promptEnded).toMatch(/sign in again/i)
  })

  it('keeps one message for a wrong password and one for a wrong code, so neither reveals which emails have accounts', () => {
    expect(signInFailure('sign-in', wrongPassword)).toEqual({ message: M.wrongCredentials, restart: false })
    expect(signInFailure('sign-in', { status: 400, code: 'INVALID_EMAIL' })).toEqual({ message: M.wrongCredentials, restart: false })
    expect(signInFailure('code', wrongCode)).toEqual({ message: M.wrongCode, restart: false })
    expect(signInFailure('code', wrongBackupCode)).toEqual({ message: M.wrongCode, restart: false })
  })

  it('does not call a server failure a wrong password', () => {
    expect(signInFailure('sign-in', serverDown)).toEqual({ message: M.failed, restart: false })
    expect(signInFailure('code', serverDown)).toEqual({ message: M.failed, restart: false })
  })

  it('gives every failed account creation the same answer, so it never says an email is taken', () => {
    const taken = signInFailure('create', emailTaken)
    expect(taken).toEqual({ message: M.createFailed, restart: false })
    expect(taken.message).not.toMatch(/exists|another email/i)
    for (const other of [{ status: 400, code: 'PASSWORD_TOO_SHORT' }, { status: 400, code: 'INVALID_EMAIL' }, { status: 422, code: 'FAILED_TO_CREATE_USER' }, serverDown]) {
      expect(signInFailure('create', other)).toEqual(taken)
    }
  })

  it('may still say to wait when account creation is rate limited, since that says nothing about the email', () => {
    expect(signInFailure('create', rateLimited)).toEqual({ message: M.tooManySignUps, restart: false })
  })

  it('only ever shows one of its own sentences, never the server text', () => {
    const fixed: string[] = Object.values(M)
    for (const step of ['sign-in', 'create', 'code'] as const) {
      for (const error of [rateLimited, locked, tooManyCodes, promptGone, wrongCode, wrongBackupCode, wrongPassword, emailTaken, serverDown]) {
        expect(fixed).toContain(signInFailure(step, error).message)
      }
    }
  })
})

describe('two-factor setup form messages', () => {
  it('says to wait, not that the password or code was wrong, when the request was rate limited or locked', () => {
    expect(setupRefusal(rateLimited)).toBe(M.tooManyAttempts)
    expect(setupRefusal(locked)).toBe(M.locked)
  })

  it('does not call a server failure a wrong password or code', () => {
    expect(setupRefusal(serverDown)).toBe(M.failed)
  })

  it("leaves a refusal of what the user typed to the form's own sentence", () => {
    expect(setupRefusal(wrongPassword)).toBeNull()
    expect(setupRefusal(wrongCode)).toBeNull()
  })
})
