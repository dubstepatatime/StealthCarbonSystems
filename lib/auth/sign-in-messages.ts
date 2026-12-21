/**
 * What the sign-in form says when Better Auth refuses a request. The answer is
 * a fixed sentence chosen by the response's status and error code; the
 * server's own text is never shown.
 */

/** The `error` of a Better Auth client call: the HTTP status, plus the server's error code and text when it sent them. */
export type AuthError = { status: number; code?: string; message?: string }

/** The form step that sent the request: the password step, account creation, or the two-factor code prompt. */
export type SignInStep = 'sign-in' | 'create' | 'code'

export type SignInFailure = {
  /** The sentence to show. */
  message: string
  /** The code prompt can no longer be used, so the form goes back to the password step. */
  restart: boolean
}

export const SIGN_IN_MESSAGES = {
  wrongCredentials: 'Email or password is incorrect.',
  wrongCode: 'That code was not accepted.',
  createFailed: 'Could not create the account. If you already have one, sign in instead.',
  tooManyAttempts: 'Too many attempts. Wait a minute and try again.',
  tooManySignUps: 'Too many attempts. Try again later.',
  locked: 'Too many wrong codes. Wait 15 minutes and try again.',
  promptEnded: 'Your sign-in timed out or had too many wrong codes. Sign in again.',
  failed: 'Something went wrong. Try again.',
} as const

const M = SIGN_IN_MESSAGES

export function signInFailure(step: SignInStep, error: AuthError): SignInFailure {
  if (step === 'create') {
    // One answer for every refusal, so the form never says whether an email already has an account.
    // The sign-up rate limit counts requests per network address, not per email, so that answer may say to wait.
    return { message: error.status === 429 ? M.tooManySignUps : M.createFailed, restart: false }
  }
  // Ten wrong codes in a row lock two-factor sign-in for 15 minutes (Better Auth's default; lib/auth/server.ts does not change it).
  if (error.code === 'ACCOUNT_TEMPORARILY_LOCKED') return { message: M.locked, restart: false }
  // lib/auth/server.ts allows five requests a minute per network address to /sign-in/email and to /two-factor/*.
  if (error.status === 429) return { message: M.tooManyAttempts, restart: false }
  // A code prompt lasts ten minutes and takes five wrong codes. After that it refuses every code, even a right one,
  // until the user signs in again.
  if (error.code === 'INVALID_TWO_FACTOR_COOKIE' || error.code === 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE') return { message: M.promptEnded, restart: true }
  if (error.status >= 500) return { message: M.failed, restart: false }
  // One message for every credential failure, so the password step does not reveal which emails have accounts.
  return { message: step === 'code' ? M.wrongCode : M.wrongCredentials, restart: false }
}

/**
 * The two-factor setup form: the sentence for a refusal that is not about what the user typed (a rate
 * limit, the lock or a server failure), or null when the form's own "not accepted" sentence is right.
 */
export function setupRefusal(error: AuthError): string | null {
  if (error.code === 'ACCOUNT_TEMPORARILY_LOCKED') return M.locked
  if (error.status === 429) return M.tooManyAttempts
  if (error.status >= 500) return M.failed
  return null
}
