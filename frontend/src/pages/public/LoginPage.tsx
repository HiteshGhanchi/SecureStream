import { useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import { safeNext } from '../../auth/guards'
import { PublicShell } from '../../components/AppShell'
import { TextField } from '../../components/Field'
import { Notice } from '../../components/ui'
import { api } from '../../lib/api'
import { messageOf } from '../../lib/errors'

type LoginMethod = { method: 'sso' | 'email'; redirect_url?: string | null }

/** Errors the SSO callback sends back (auth's LOGIN_ERROR_REDIRECT_URL?error=<code>). */
export const LOGIN_ERRORS: Record<string, string> = {
  idp_error: 'Your company sign-in was cancelled or refused. Try again.',
  state_mismatch: 'That sign-in attempt expired or came from another tab. Start again here.',
  login_rejected: 'Your company sign-in did not confirm this account. Check you used your work email.',
  account_disabled: 'This account has been deactivated. Ask your company administrator.',
  idp_timeout: 'Your company sign-in did not answer in time. Try again.',
  idp_unavailable: 'Your company sign-in is unavailable right now. Try again shortly.',
  sso_not_configured: 'Single sign-on is not set up for your company any more. Sign in again to get an email link.',
  seat_limit: 'Your company has no free seat for a new member. Ask a company admin to free one or choose a bigger plan.',
  login_failed: 'Signing in failed. Try again.',
}

export function LoginPage() {
  const [params] = useSearchParams()
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const callbackError = params.get('error')

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const answer = await api<LoginMethod>('/auth/login-init', { method: 'POST', body: { email: email.trim() }, auth: false })
      if (answer.method === 'sso' && answer.redirect_url) {
        // Remember where to land; the IdP sends the browser back to the app's home page.
        sessionStorage.setItem('securestream.next', safeNext(params.get('next')))
        window.location.assign(answer.redirect_url)
        return
      }
      setSentTo(email.trim())
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <PublicShell>
      <div className="auth-card card">
        <h1 className="auth-card__title">Sign in</h1>
        {callbackError ? <Notice kind="error">{LOGIN_ERRORS[callbackError] ?? LOGIN_ERRORS.login_failed}</Notice> : null}
        {sentTo ? (
          <Notice kind="success">
            <p>
              Check your inbox at <strong>{sentTo}</strong>. If this address can sign in with an email link, we have sent one.
              It works once, within 15 minutes.
            </p>
            <p>
              <button type="button" className="link-button" onClick={() => setSentTo(null)}>
                Use another address
              </button>
            </p>
          </Notice>
        ) : (
          <form onSubmit={submit} className="stack">
            <p className="muted">Enter your work email. If your company uses single sign-on, we will take you to it.</p>
            <TextField
              label="Work email"
              type="email"
              name="email"
              autoComplete="email"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              error="Enter an email address in the format you@company.com."
              serverError={error}
            />
            <button type="submit" className="button button--primary button--block" disabled={busy}>
              {busy ? 'Continuing…' : 'Continue'}
            </button>
          </form>
        )}
        <p className="auth-card__footer">
          New to SecureStream? <Link to="/signup">Create an account for your company</Link>
        </p>
      </div>
    </PublicShell>
  )
}
