'use client'

import { useState, type FormEvent } from 'react'
import { authClient } from '@/lib/auth/client'
import { SIGN_IN_MESSAGES, signInFailure } from '@/lib/auth/sign-in-messages'

type Mode = 'sign-in' | 'create' | 'code'
const MIN_PASSWORD = 12

export function SignInForm({ initialMode }: { initialMode: 'sign-in' | 'create' }) {
  const [mode, setMode] = useState<Mode>(initialMode)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const get = (k: string) => String(form.get(k) ?? '')
    setBusy(true)
    setError(null)
    try {
      if (mode === 'code') {
        const code = get('code').replace(/\s/g, '')
        // Six digits is an authenticator code; anything else is one of the saved backup codes.
        const { error } = /^\d{6}$/.test(code) ? await authClient.twoFactor.verifyTotp({ code }) : await authClient.twoFactor.verifyBackupCode({ code })
        if (error) {
          const failure = signInFailure('code', error)
          // An expired or used-up prompt refuses every code; only a new sign-in gives a new one.
          if (failure.restart) setMode('sign-in')
          return setError(failure.message)
        }
      } else if (mode === 'create') {
        const { error } = await authClient.signUp.email({ name: get('name'), email: get('email'), password: get('password') })
        if (error) return setError(signInFailure('create', error).message)
      } else {
        const { data, error } = await authClient.signIn.email({ email: get('email'), password: get('password') })
        if (error) return setError(signInFailure('sign-in', error).message)
        if ((data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) return setMode('code')
      }
      window.location.assign('/desk')
    } catch {
      setError(SIGN_IN_MESSAGES.failed)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form method="post" className="sc-form" onSubmit={submit} noValidate={false}>
      <h1 className="sc-h2">{mode === 'create' ? 'Create your account' : mode === 'code' ? 'Enter your code' : 'Sign in'}</h1>
      {mode === 'code' ? (
        <div className="sc-field">
          <label htmlFor="code">6-digit code from your authenticator app, or a backup code</label>
          <input className="sc-input" id="code" name="code" autoComplete="one-time-code" maxLength={40} required autoFocus />
        </div>
      ) : (
        <>
          {mode === 'create' && (
            <div className="sc-field">
              <label htmlFor="name">Name</label>
              <input className="sc-input" id="name" name="name" autoComplete="name" maxLength={80} required />
            </div>
          )}
          <div className="sc-field">
            <label htmlFor="email">Email</label>
            <input className="sc-input" id="email" name="email" type="email" autoComplete="email" maxLength={254} required />
          </div>
          <div className="sc-field">
            <label htmlFor="password">Password{mode === 'create' ? ` (at least ${MIN_PASSWORD} characters)` : ''}</label>
            <input className="sc-input" id="password" name="password" type="password" autoComplete={mode === 'create' ? 'new-password' : 'current-password'} minLength={mode === 'create' ? MIN_PASSWORD : 1} maxLength={128} required />
          </div>
        </>
      )}
      {error && <p className="sc-note sc-note--error" role="alert">{error}</p>}
      <div className="sc-inline">
        <button className="cds--btn cds--btn--primary" type="submit" disabled={busy}>{busy ? 'Working…' : mode === 'create' ? 'Create account' : mode === 'code' ? 'Verify' : 'Sign in'}</button>
        <button className="cds--btn cds--btn--ghost" type="button" onClick={() => { setError(null); setMode(mode === 'sign-in' ? 'create' : 'sign-in') }}>
          {mode === 'code' ? 'Back to sign in' : mode === 'create' ? 'I have an account' : 'Create an account'}
        </button>
      </div>
      {mode === 'create' && <p className="sc-legal">You must be 18 or older and in the United States. New accounts start in paper trading. Automated trading can lose money.</p>}
    </form>
  )
}
