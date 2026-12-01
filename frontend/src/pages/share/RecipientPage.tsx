import { useState, type FormEvent } from 'react'
import { useParams } from 'react-router'
import { Brand, SkipLink } from '../../components/AppShell'
import { TextField } from '../../components/Field'
import { Player } from '../../components/Player'
import { Loadable, Notice } from '../../components/ui'
import { api } from '../../lib/api'
import { ApiError, messageOf } from '../../lib/errors'
import { formatDateTime, formatDuration } from '../../lib/format'
import type { Playback, ShareLanding, ShareStatus, ShareVerified } from '../../lib/types'
import { useResource } from '../../lib/useResource'

const UNAVAILABLE: Record<Exclude<ShareStatus, 'active'>, string> = {
  revoked: 'The sender has switched this link off.',
  expired: 'This link has expired. Ask the sender for a new one.',
  exhausted: 'This link has reached its view limit. Ask the sender if you need to watch again.',
  unavailable: 'This video is not available right now.',
}

/** media-service error codes for a link that stopped working (playback.ts linkStatusError). */
const STATUS_BY_CODE: Record<string, Exclude<ShareStatus, 'active'>> = {
  link_revoked: 'revoked',
  link_expired: 'expired',
  link_exhausted: 'exhausted',
  video_unavailable: 'unavailable',
}

// The viewer token lives only in this tab's memory: closing the tab means a new code next time.
type Verified = ShareVerified & { slug: string }

/**
 * The page a share invitation links to. The recipient proves they own the address with a code
 * sent to it, then watches with their email shown on the picture.
 */
export function RecipientPage() {
  const { slug = '' } = useParams()
  const [verified, setVerified] = useState<Verified | null>(null)
  const landing = useResource<ShareLanding>(slug, (signal) => api<ShareLanding>(`/api/media/share/${encodeURIComponent(slug)}`, { auth: false, signal }))

  return (
    <div className="app app--public">
      <SkipLink />
      <header className="topbar topbar--public">
        <span className="topbar__brand">
          <Brand />
        </span>
      </header>
      <main id="main" className="main main--public" tabIndex={-1}>
        <Loadable
          loading={landing.loading && !landing.data}
          error={landing.error instanceof ApiError && landing.error.status === 404 ? null : landing.data ? null : landing.error}
          onRetry={() => void landing.reload()}
        >
          {landing.error instanceof ApiError && landing.error.status === 404 ? (
            <div className="auth-card card">
              <h1 className="auth-card__title">Link not found</h1>
              <p>Check that you opened the whole link from your invitation email.</p>
            </div>
          ) : verified ? (
            <Watch verified={verified} />
          ) : landing.data ? (
            <Verify slug={slug} landing={landing.data} onVerified={(v) => setVerified({ ...v, slug })} />
          ) : null}
        </Loadable>
      </main>
    </div>
  )
}

function Verify({ slug, landing, onVerified }: { slug: string; landing: ShareLanding; onVerified: (v: ShareVerified) => void }) {
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (landing.status !== 'active') {
    return (
      <div className="auth-card card">
        <h1 className="auth-card__title">This video cannot be opened</h1>
        <Notice kind="warning">{UNAVAILABLE[landing.status]}</Notice>
        <p className="muted">Shared by {landing.shared_by}.</p>
      </div>
    )
  }

  const sendCode = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await api<{ sent_to: string }>(`/api/media/share/${encodeURIComponent(slug)}/code`, { method: 'POST', auth: false })
      setSentTo(res.sent_to)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const verify = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const res = await api<ShareVerified>(`/api/media/share/${encodeURIComponent(slug)}/verify`, { method: 'POST', body: { code: code.trim() }, auth: false })
      onVerified(res)
    } catch (err) {
      const left = err instanceof ApiError ? (err.details as { attempts_left?: number } | undefined)?.attempts_left : undefined
      setError(left !== undefined ? `${messageOf(err)} ${left} ${left === 1 ? 'try' : 'tries'} left.` : messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-card card">
      <h1 className="auth-card__title">{landing.shared_by} shared a confidential video with you</h1>
      <p>
        This link is for <strong>{landing.recipient}</strong>.
        {landing.expires_at ? ` It works until ${formatDateTime(landing.expires_at)}.` : ''}
      </p>
      {sentTo ? (
        <form className="stack" onSubmit={verify}>
          <Notice kind="info">We sent a 6-digit code to {sentTo}. It expires in 10 minutes.</Notice>
          <TextField
            label="Code"
            name="one-time-code"
            autoComplete="one-time-code"
            inputMode="numeric"
            pattern="[0-9]{6}"
            maxLength={6}
            required
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            error="Enter the 6 digits from the email."
            serverError={error}
          />
          <button type="submit" className="button button--primary button--block" disabled={busy}>
            {busy ? 'Checking…' : 'Watch video'}
          </button>
          <button type="button" className="link-button" onClick={() => void sendCode()} disabled={busy}>
            Send a new code
          </button>
        </form>
      ) : (
        <div className="stack">
          <p className="muted">To open it, confirm it is you: we will email a one-time code to that address.</p>
          {error ? <Notice kind="error">{error}</Notice> : null}
          <button type="button" className="button button--primary button--block" onClick={() => void sendCode()} disabled={busy}>
            {busy ? 'Sending…' : 'Email me a code'}
          </button>
        </div>
      )}
    </div>
  )
}

function Watch({ verified }: { verified: Verified }) {
  const [ended, setEnded] = useState<string | null>(null)

  const start = async () => {
    try {
      return await api<Playback>(`/api/media/share/${encodeURIComponent(verified.slug)}/playback`, { method: 'POST', token: verified.viewer_token })
    } catch (err) {
      const status = err instanceof ApiError ? STATUS_BY_CODE[err.code ?? ''] : undefined
      if (status) setEnded(UNAVAILABLE[status])
      else if (err instanceof ApiError && err.status === 401) setEnded('Your access to this video has ended. Reload the page to get a new code.')
      throw err
    }
  }

  return (
    <article className="recipient-watch">
      <h1 className="page-header__title">{verified.video.title}</h1>
      {verified.video.duration_seconds ? <p className="muted">{formatDuration(verified.video.duration_seconds)}</p> : null}
      {ended ? <Notice kind="warning">{ended}</Notice> : <Player title={verified.video.title} poster={verified.video.poster_url} start={start} />}
    </article>
  )
}
