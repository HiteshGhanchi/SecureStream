import { useState, type FormEvent } from 'react'
import { useMe, useSession } from '../../auth/SessionContext'
import { SelectField, TextField } from '../../components/Field'
import { Notice, PageHeader } from '../../components/ui'
import { api } from '../../lib/api'
import { DEV_TOOLS } from '../../lib/config'
import { messageOf } from '../../lib/errors'
import type { Company } from '../../lib/types'
import { CopyButton } from '../app/ShareDialog'
import { ROLE_LABELS } from './roles'

export function CompanyPage() {
  const me = useMe()
  const company = me.company
  return (
    <>
      <PageHeader title="Company">Settings for {company.name}.</PageHeader>
      <GeneralSection company={company} />
      <DomainSection company={company} isOwner={me.user.role === 'owner'} />
      <SsoSection company={company} isOwner={me.user.role === 'owner'} />
    </>
  )
}

function GeneralSection({ company }: { company: Company }) {
  const { reload } = useSession()
  const [name, setName] = useState(company.name)
  const [defaultRole, setDefaultRole] = useState(company.default_role)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setMessage(null)
    try {
      await api<Company>('/auth/company', { method: 'PATCH', body: { name: name.trim(), default_role: defaultRole } })
      await reload()
      setMessage({ kind: 'success', text: 'Saved.' })
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="section card" aria-labelledby="general-title">
      <h2 id="general-title" className="section__title">
        General
      </h2>
      <form className="stack" onSubmit={submit}>
        <TextField label="Company name" required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} error="Enter a name." />
        <SelectField
          label="Role for people who join by themselves"
          hint={`People at @${company.domain} who sign in for the first time get this role. You can change it per person later.`}
          value={defaultRole}
          onChange={(e) => setDefaultRole(e.target.value as Company['default_role'])}
        >
          <option value="creator">{ROLE_LABELS.creator}: uploads and shares</option>
          <option value="viewer">{ROLE_LABELS.viewer}: watches only</option>
        </SelectField>
        {message ? <Notice kind={message.kind}>{message.text}</Notice> : null}
        <div className="actions actions--start">
          <button type="submit" className="button button--primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </section>
  )
}

function DomainSection({ company, isOwner }: { company: Company; isOwner: boolean }) {
  const { reload } = useSession()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(null)
  const record = company.domain_verification

  const verify = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const updated = await api<Company>('/auth/company/domain/verify', { method: 'POST' })
      await reload()
      setMessage(
        updated.domain_verified
          ? { kind: 'success', text: `${company.domain} is verified.` }
          : { kind: 'info', text: 'The record was not found yet. DNS changes can take a while; try again later.' },
      )
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
      await reload()
    } finally {
      setBusy(false)
    }
  }

  const publishSimulated = async () => {
    if (!record) return
    setBusy(true)
    setMessage(null)
    try {
      await api('/auth/company/domain/simulated-txt', { method: 'PUT', body: { value: record.value } })
      setMessage({ kind: 'info', text: 'Simulated record published. Now check it.' })
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="section card" aria-labelledby="domain-title">
      <h2 id="domain-title" className="section__title">
        Email domain
      </h2>
      {company.domain_verified ? (
        <Notice kind="success">
          <strong>{company.domain}</strong> is verified. Anyone with an address at this domain can join your company.
        </Notice>
      ) : (
        <div className="stack">
          <p>
            Prove that your company owns <strong>{company.domain}</strong> by adding a DNS TXT record. Until then, only you and
            people you invite can sign in, and single sign-on cannot be connected.
          </p>
          {record ? (
            <dl className="details details--record">
              <div>
                <dt>Type</dt>
                <dd>{record.type}</dd>
              </div>
              <div>
                <dt>Name</dt>
                <dd>
                  <code>{record.name}</code> <CopyButton text={record.name} label="Copy" />
                </dd>
              </div>
              <div>
                <dt>Value</dt>
                <dd>
                  <code className="break">{record.value}</code> <CopyButton text={record.value} label="Copy" />
                </dd>
              </div>
            </dl>
          ) : (
            <p className="muted">Check the domain once to get the record to publish.</p>
          )}
          {message ? <Notice kind={message.kind}>{message.text}</Notice> : null}
          {isOwner ? (
            <div className="actions actions--start">
              <button type="button" className="button button--primary" onClick={() => void verify()} disabled={busy}>
                {busy ? 'Checking…' : record ? 'Check DNS record' : 'Get my record'}
              </button>
              {DEV_TOOLS && record ? (
                <button type="button" className="button button--secondary" onClick={() => void publishSimulated()} disabled={busy}>
                  Dev: publish simulated record
                </button>
              ) : null}
            </div>
          ) : (
            <p className="muted">Only the owner can verify the domain.</p>
          )}
        </div>
      )}
    </section>
  )
}

function SsoSection({ company, isOwner }: { company: Company; isOwner: boolean }) {
  const { reload } = useSession()
  const [issuer, setIssuer] = useState(company.sso.issuer_url ?? '')
  const [clientId, setClientId] = useState(company.sso.client_id ?? '')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  const connect = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setMessage(null)
    try {
      await api('/auth/company/sso', { method: 'PUT', body: { issuer_url: issuer.trim(), client_id: clientId.trim(), client_secret: secret } })
      setSecret('')
      await reload()
      setMessage({ kind: 'success', text: 'Single sign-on is connected. People at your domain now sign in through it.' })
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }

  const disconnect = async () => {
    setBusy(true)
    setMessage(null)
    try {
      await api('/auth/company/sso', { method: 'DELETE' })
      await reload()
      setMessage({ kind: 'success', text: 'Single sign-on is disconnected. People sign in with email links again.' })
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="section card" aria-labelledby="sso-title">
      <h2 id="sso-title" className="section__title">
        Single sign-on
      </h2>
      <p>
        Connect your identity provider (any OpenID Connect provider, such as Okta, Google Workspace, Microsoft Entra ID or
        Keycloak). Register this redirect URI in it:
      </p>
      <p className="record">
        <code className="break">{company.sso.redirect_uri}</code> <CopyButton text={company.sso.redirect_uri} label="Copy" />
      </p>
      {company.sso.enabled ? <Notice kind="success">Connected to {company.sso.issuer_url}.</Notice> : null}
      {!company.domain_verified ? (
        <Notice kind="info">Verify your email domain first.</Notice>
      ) : (
        <form className="stack" onSubmit={connect}>
          <TextField
            label="Issuer URL"
            hint="From your provider's OpenID configuration, for example https://login.example.com/realms/acme"
            type="url"
            required
            value={issuer}
            onChange={(e) => setIssuer(e.target.value)}
            error="Enter the issuer URL, starting with https:// (or http:// for local development)."
          />
          <TextField label="Client ID" required value={clientId} onChange={(e) => setClientId(e.target.value)} error="Enter the client ID." autoComplete="off" />
          <TextField
            label="Client secret"
            hint={company.sso.enabled ? 'Stored encrypted and never shown again. Enter it again to change any setting.' : 'Stored encrypted and never shown again.'}
            type="password"
            required
            autoComplete="new-password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            error="Enter the client secret."
          />
          {message ? <Notice kind={message.kind}>{message.text}</Notice> : null}
          <div className="actions actions--start">
            <button type="submit" className="button button--primary" disabled={busy}>
              {busy ? 'Checking…' : company.sso.enabled ? 'Update' : 'Connect'}
            </button>
            {company.sso.enabled && isOwner ? (
              <button type="button" className="button button--danger-outline" onClick={() => void disconnect()} disabled={busy}>
                Disconnect
              </button>
            ) : null}
          </div>
        </form>
      )}
    </section>
  )
}
