import { useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { PublicShell } from '../../components/AppShell'
import { TextField } from '../../components/Field'
import { Notice } from '../../components/ui'
import { api } from '../../lib/api'
import { messageOf } from '../../lib/errors'

export function SignupPage() {
  const [email, setEmail] = useState('')
  const [company, setCompany] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sentTo, setSentTo] = useState<string | null>(null)

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api('/auth/signup', { method: 'POST', body: { email: email.trim(), company_name: company.trim() }, auth: false })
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
        <h1 className="auth-card__title">Create your company's account</h1>
        {sentTo ? (
          <Notice kind="success">
            <p>
              We sent an email to <strong>{sentTo}</strong>. Open the link in it to finish creating your account. It works once,
              within 15 minutes.
            </p>
          </Notice>
        ) : (
          <form onSubmit={submit} className="stack">
            <p className="muted">
              You become the owner. Afterwards you prove you own your email domain and, if you like, connect your company's single
              sign-on.
            </p>
            <TextField
              label="Company name"
              name="organization"
              autoComplete="organization"
              required
              maxLength={200}
              autoFocus
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              error="Enter your company's name."
            />
            <TextField
              label="Your work email"
              hint="Use your address at your company's domain, not a personal one."
              type="email"
              name="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              error="Enter an email address in the format you@company.com."
              serverError={error}
            />
            <button type="submit" className="button button--primary button--block" disabled={busy}>
              {busy ? 'Sending…' : 'Email me a sign-up link'}
            </button>
          </form>
        )}
        <p className="auth-card__footer">
          Already have an account? <Link to="/login">Sign in</Link>
        </p>
      </div>
    </PublicShell>
  )
}
