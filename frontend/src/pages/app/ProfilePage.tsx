import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useMe, useSession } from '../../auth/SessionContext'
import { PageHeader } from '../../components/ui'
import { formatDateTime } from '../../lib/format'
import { ROLE_LABELS } from '../admin/roles'

export function ProfilePage() {
  const me = useMe()
  const { signOut } = useSession()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)

  const end = async (everywhere: boolean) => {
    setBusy(true)
    await signOut(everywhere)
    navigate('/login', { replace: true })
  }

  return (
    <>
      <PageHeader title="Your account" />
      <dl className="details card">
        <div>
          <dt>Email</dt>
          <dd>{me.user.email}</dd>
        </div>
        <div>
          <dt>Company</dt>
          <dd>
            {me.company.name} ({me.company.domain})
          </dd>
        </div>
        <div>
          <dt>Role</dt>
          <dd>{ROLE_LABELS[me.user.role]}</dd>
        </div>
        <div>
          <dt>Signs in with</dt>
          <dd>{me.company.sso.enabled ? 'Company single sign-on' : 'Email link'}</dd>
        </div>
        <div>
          <dt>Last sign-in</dt>
          <dd>{formatDateTime(me.user.last_login_at)}</dd>
        </div>
      </dl>

      <section className="section" aria-labelledby="sessions-title">
        <h2 id="sessions-title" className="section__title">
          Sessions
        </h2>
        <p className="muted">Signing out everywhere ends your sessions on every device and browser, including this one.</p>
        <div className="actions actions--start">
          <button type="button" className="button button--secondary" onClick={() => void end(false)} disabled={busy}>
            Sign out
          </button>
          <button type="button" className="button button--danger-outline" onClick={() => void end(true)} disabled={busy}>
            Sign out everywhere
          </button>
        </div>
      </section>
    </>
  )
}
