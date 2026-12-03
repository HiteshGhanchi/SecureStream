import { useState, type FormEvent } from 'react'
import { Dialog } from '../../components/Dialog'
import { TextAreaField, TextField } from '../../components/Field'
import { Notice } from '../../components/ui'
import { api } from '../../lib/api'
import { hasRole, useMe } from '../../auth/SessionContext'
import { errorWithPlanHint } from '../../lib/limits'
import { MANAGERS } from '../../lib/types'
import { toLocalInputValue } from '../../lib/format'
import type { Share } from '../../lib/types'

/** "a@x.com, b@y.com\nc@z.com" → unique, trimmed, lower-cased addresses. */
export function parseEmails(raw: string): string[] {
  const seen = new Set<string>()
  for (const part of raw.split(/[\s,;]+/)) {
    const email = part.trim().toLowerCase()
    if (email) seen.add(email)
  }
  return [...seen]
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
// media-service limits (sharing.ts createSharesBody).
const MAX_RECIPIENTS = 20
const MAX_MESSAGE = 500

type Props = { videoId: string; open: boolean; onClose: () => void; onShared: (shares: Share[]) => void }

export function ShareDialog({ videoId, open, onClose, onShared }: Props) {
  return (
    <Dialog open={open} title="Share with people outside your company" onClose={onClose}>
      <ShareForm videoId={videoId} onShared={onShared} onClose={onClose} />
    </Dialog>
  )
}

function ShareForm({ videoId, onShared, onClose }: { videoId: string; onShared: (shares: Share[]) => void; onClose: () => void }) {
  const me = useMe()
  const canManageBilling = hasRole(me.user.role, MANAGERS)
  const [emails, setEmails] = useState('')
  const [expires, setExpires] = useState('')
  const [maxViews, setMaxViews] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<Share[] | null>(null)

  // Computed once when the form opens (reading the clock during every render is impure).
  const [minExpiry] = useState(() => toLocalInputValue(new Date(Date.now() + 5 * 60_000)))

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const list = parseEmails(emails)
    const bad = list.filter((x) => !EMAIL.test(x))
    if (list.length === 0) return setError('Enter at least one email address.')
    if (bad.length) return setError(`These do not look like email addresses: ${bad.join(', ')}`)
    if (list.length > MAX_RECIPIENTS) return setError(`Share with at most ${MAX_RECIPIENTS} people at a time.`)
    setBusy(true)
    setError(null)
    try {
      const body: Record<string, unknown> = { emails: list }
      if (expires) body.expires_at = new Date(expires).toISOString()
      if (maxViews) body.max_views = Number(maxViews)
      if (message.trim()) body.message = message.trim()
      const res = await api<{ shares: Share[] }>(`/api/media/videos/${videoId}/shares`, { method: 'POST', body })
      setCreated(res.shares)
      onShared(res.shares)
    } catch (err) {
      setError(errorWithPlanHint(err, canManageBilling))
    } finally {
      setBusy(false)
    }
  }

  if (created) {
    const failed = created.filter((s) => s.email_sent === false)
    return (
      <div className="stack">
        <Notice kind={failed.length ? 'warning' : 'success'}>
          {failed.length
            ? `Links created. The invitation email could not be sent to ${failed.map((s) => s.recipient_email).join(', ')}; copy their link and send it yourself.`
            : `Sent ${created.length === 1 ? 'an invitation' : `${created.length} invitations`}. Each person gets their own link.`}
        </Notice>
        <ul className="link-list">
          {created.map((s) => (
            <li key={s.id}>
              <span>{s.recipient_email}</span>
              <CopyButton text={s.url} />
            </li>
          ))}
        </ul>
        <div className="actions">
          <button type="button" className="button button--primary" onClick={onClose} autoFocus>
            Done
          </button>
        </div>
      </div>
    )
  }

  return (
    <form className="stack" onSubmit={submit}>
      <TextAreaField
        label="Recipients"
        hint={`Up to ${MAX_RECIPIENTS} email addresses, separated by commas or new lines. Each person gets their own link and confirms a code sent to that address.`}
        rows={3}
        required
        autoFocus
        value={emails}
        onChange={(e) => setEmails(e.target.value)}
        error="Enter at least one email address."
      />
      <div className="grid-2">
        <TextField
          label="Link expires"
          hint="Optional. Your local time."
          type="datetime-local"
          min={minExpiry}
          value={expires}
          onChange={(e) => setExpires(e.target.value)}
          error="Pick a time in the future."
        />
        <TextField
          label="View limit"
          hint="Optional. Views per link."
          type="number"
          inputMode="numeric"
          min={1}
          max={1000}
          value={maxViews}
          onChange={(e) => setMaxViews(e.target.value)}
          error="Enter a number from 1 to 1000."
        />
      </div>
      <TextAreaField label="Message" hint="Optional. Added to the invitation email." rows={2} maxLength={MAX_MESSAGE} value={message} onChange={(e) => setMessage(e.target.value)} />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="actions">
        <button type="submit" className="button button--primary" disabled={busy}>
          {busy ? 'Sharing…' : 'Send invitations'}
        </button>
      </div>
    </form>
  )
}

export function CopyButton({ text, label = 'Copy link' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="button button--secondary button--small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          setCopied(true)
          window.setTimeout(() => setCopied(false), 2000)
        } catch {
          window.prompt('Copy this link:', text)
        }
      }}
    >
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </button>
  )
}
