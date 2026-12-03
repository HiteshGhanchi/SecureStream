import { useState, type FormEvent } from 'react'
import { useMe } from '../../auth/SessionContext'
import { Dialog } from '../../components/Dialog'
import { SelectField, TextField } from '../../components/Field'
import { Loadable, Notice, PageHeader } from '../../components/ui'
import { api } from '../../lib/api'
import { errorWithPlanHint } from '../../lib/limits'
import { formatDateTime } from '../../lib/format'
import type { Role, User } from '../../lib/types'
import { useResource } from '../../lib/useResource'
import { grantableRoles, ROLE_HELP, ROLE_LABELS } from './roles'

export function UsersPage() {
  const me = useMe()
  const users = useResource<User[]>('users', async (signal) => (await api<{ users: User[] }>('/auth/company/users', { signal })).users)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const canInvite = me.company.domain_verified
  const grantable = grantableRoles(me.user.role)

  const update = async (user: User, change: { role?: Role; is_active?: boolean }) => {
    setError(null)
    setNotice(null)
    try {
      const res = await api<{ user: User }>(`/auth/company/users/${user.id}`, { method: 'PATCH', body: change })
      users.set((users.data ?? []).map((u) => (u.id === user.id ? res.user : u)))
      if (change.is_active === false) setNotice(`${user.email} is deactivated. Their sessions are ended; open pages stop working within 10 minutes.`)
      if (change.role) setNotice(`${user.email} is now ${ROLE_LABELS[change.role].toLowerCase()}. It applies at their next sign-in or within 10 minutes.`)
    } catch (err) {
      setError(errorWithPlanHint(err, true))
    }
  }

  return (
    <>
      <PageHeader
        title="People"
        actions={
          <button type="button" className="button button--primary" onClick={() => setInviteOpen(true)} disabled={!canInvite}>
            Invite someone
          </button>
        }
      >
        Everyone in {me.company.name}.
      </PageHeader>
      {!canInvite ? <Notice kind="info">Verify your email domain on the Company page before inviting people.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {notice ? <Notice kind="success">{notice}</Notice> : null}

      <Loadable loading={users.loading && !users.data} error={users.data ? null : users.error} onRetry={() => void users.reload()}>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Email</th>
                <th scope="col">Role</th>
                <th scope="col">Status</th>
                <th scope="col">Last sign-in</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {(users.data ?? []).map((user) => {
                const self = user.id === me.user.id
                const editable = !self && (me.user.role === 'owner' || !['owner', 'admin'].includes(user.role))
                return (
                  <tr key={user.id}>
                    <td>
                      {user.email} {self ? <span className="muted">(you)</span> : null}
                    </td>
                    <td>
                      {editable ? (
                        <label>
                          <span className="visually-hidden">Role for {user.email}</span>
                          <select className="input input--compact" value={user.role} onChange={(e) => void update(user, { role: e.target.value as Role })}>
                            {grantable.map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABELS[r]}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : (
                        ROLE_LABELS[user.role]
                      )}
                    </td>
                    <td>
                      {user.is_active ? (
                        user.last_login_at ? (
                          <span className="badge badge--success">Active</span>
                        ) : (
                          <span className="badge badge--info">Invited</span>
                        )
                      ) : (
                        <span className="badge badge--neutral">Deactivated</span>
                      )}
                    </td>
                    <td>{formatDateTime(user.last_login_at)}</td>
                    <td className="table__actions">
                      {editable ? (
                        user.is_active ? (
                          <button type="button" className="button button--danger-outline button--small" onClick={() => void update(user, { is_active: false })}>
                            Deactivate
                          </button>
                        ) : (
                          <button type="button" className="button button--secondary button--small" onClick={() => void update(user, { is_active: true })}>
                            Reactivate
                          </button>
                        )
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Loadable>

      <section className="section" aria-labelledby="roles-title">
        <h2 id="roles-title" className="section__title">
          Roles
        </h2>
        <dl className="details">
          {(Object.keys(ROLE_LABELS) as Role[]).map((r) => (
            <div key={r}>
              <dt>{ROLE_LABELS[r]}</dt>
              <dd>{ROLE_HELP[r]}</dd>
            </div>
          ))}
        </dl>
      </section>

      <Dialog open={inviteOpen} title="Invite someone" onClose={() => setInviteOpen(false)}>
        <InviteForm
          domain={me.company.domain}
          roles={grantable}
          onInvited={(user) => {
            users.set([...(users.data ?? []), user])
            setNotice(`Invitation sent to ${user.email}.`)
            setInviteOpen(false)
          }}
        />
      </Dialog>
    </>
  )
}

function InviteForm({ domain, roles, onInvited }: { domain: string; roles: Role[]; onInvited: (u: User) => void }) {
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('creator')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const res = await api<{ user: User }>('/auth/company/users', { method: 'POST', body: { email: email.trim(), role } })
      onInvited(res.user)
    } catch (err) {
      setError(errorWithPlanHint(err, true))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="stack" onSubmit={submit}>
      <TextField
        label="Email"
        hint={`An address at @${domain}.`}
        type="email"
        required
        autoFocus
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        error={`Enter an address at @${domain}.`}
        serverError={error}
      />
      <SelectField label="Role" hint={ROLE_HELP[role]} value={role} onChange={(e) => setRole(e.target.value as Role)}>
        {roles.map((r) => (
          <option key={r} value={r}>
            {ROLE_LABELS[r]}
          </option>
        ))}
      </SelectField>
      <div className="actions">
        <button type="submit" className="button button--primary" disabled={busy}>
          {busy ? 'Inviting…' : 'Send invitation'}
        </button>
      </div>
    </form>
  )
}
