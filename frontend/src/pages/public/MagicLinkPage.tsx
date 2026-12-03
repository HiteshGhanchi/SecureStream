import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { useSession } from '../../auth/SessionContext'
import { PublicShell } from '../../components/AppShell'
import { Notice, Spinner } from '../../components/ui'
import { api } from '../../lib/api'
import { ApiError, messageOf } from '../../lib/errors'
import { acceptTokenResponse } from '../../lib/session'

const CONSUME_ERRORS: Record<string, string> = {
  invalid: 'This link has expired or was already used. Request a new one.',
  sso_required: 'Your company signs in with single sign-on. Sign in with your work email to be taken there.',
  account_disabled: 'This account has been deactivated. Ask your company administrator.',
  seat_limit: 'Your company has no free seat for a new member. Ask a company admin to free one or choose a bigger plan.',
}

// A link works once. React runs effects twice in development, so remember tokens already sent.
const consumed = new Set<string>()

/**
 * The page a sign-in or sign-up email links to. The token is POSTed by the page rather than
 * used by opening the link, so mail scanners that open links do not use it up.
 */
export function MagicLinkPage() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const { reload, status } = useSession()
  const token = params.get('token') ?? ''
  const malformed = token.length < 20
  const [error, setError] = useState<string | null>(malformed ? (CONSUME_ERRORS.invalid ?? null) : null)
  const started = useRef(false)

  useEffect(() => {
    // Wait for the start-up session check: its refresh answer (and the cookie it may clear)
    // must not land after this sign-in and undo it.
    if (status === 'loading' || malformed || started.current || consumed.has(token)) return
    started.current = true
    consumed.add(token)
    api<{ access_token: string; expires_in: number }>('/auth/magic-link/consume', { method: 'POST', body: { token }, auth: false })
      .then(async (body) => {
        acceptTokenResponse(body)
        await reload()
        navigate('/videos', { replace: true })
      })
      .catch((err: unknown) => {
        const code = err instanceof ApiError ? err.code : null
        setError((code && CONSUME_ERRORS[code]) || messageOf(err))
      })
  }, [status, token, malformed, navigate, reload])

  return (
    <PublicShell>
      <div className="auth-card card">
        <h1 className="auth-card__title">Signing you in</h1>
        {error ? (
          <>
            <Notice kind="error">{error}</Notice>
            <p className="auth-card__footer">
              <Link to="/login">Back to sign in</Link>
            </p>
          </>
        ) : (
          <div className="loading-block">
            <Spinner label="Signing you in" />
          </div>
        )}
      </div>
    </PublicShell>
  )
}
