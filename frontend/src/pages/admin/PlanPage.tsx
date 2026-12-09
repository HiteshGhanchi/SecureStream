import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useSession } from '../../auth/SessionContext'
import { Dialog } from '../../components/Dialog'
import { Loadable, Notice, PageHeader, PlanIcon } from '../../components/ui'
import { api } from '../../lib/api'
import { formatMoney, openFetchedLink, openPaddleCheckout, waitForBilling } from '../../lib/billing'
import { DEV_TOOLS } from '../../lib/config'
import { messageOf } from '../../lib/errors'
import { formatBytes, formatDate } from '../../lib/format'
import type { BillingState, Plan, PlanId, Usage } from '../../lib/types'
import { useResource } from '../../lib/useResource'

type Data = { billing: BillingState; plans: Plan[]; usage: Usage | null }

// What each dev simulation should lead to, so the page waits for its webhook.
const SIMULATED: Record<string, (b: BillingState) => boolean> = {
  past_due: (b) => b.past_due,
  recover: (b) => !b.past_due,
  pause: (b) => b.subscription?.status === 'paused',
  resume: (b) => b.subscription?.status === 'active',
  cancel_now: (b) => b.subscription === null,
}

const STATUS_LABEL: Record<string, string> = {
  trialing: 'Trial',
  active: 'Active',
  past_due: 'Payment failed',
  paused: 'Paused',
  canceled: 'Canceled',
}

function limitText(value: number | null, format: (n: number) => string = String): string {
  return value === null ? 'Unlimited' : format(value)
}

export function PlanPage() {
  const { reload: reloadSession } = useSession()
  const data = useResource<Data>('plan-page', async (signal) => {
    const [billing, catalog, usage] = await Promise.all([
      api<BillingState>('/auth/billing', { signal }),
      api<{ plans: Plan[] }>('/auth/billing/plans', { auth: false, signal }),
      api<Usage>('/api/media/usage', { signal }).catch(() => null),
    ])
    return { billing, plans: catalog.plans, usage }
  })
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(null)
  const [fakeCheckout, setFakeCheckout] = useState<{ transactionId: string; plan: Plan } | null>(null)
  const [switchTo, setSwitchTo] = useState<Plan | null>(null)
  // Stops waiting for a webhook when the person leaves the page.
  const unmounted = useRef(new AbortController())
  useEffect(() => {
    const controller = new AbortController()
    unmounted.current = controller
    return () => controller.abort()
  }, [])

  /** Wait for the provider's webhook, then refresh the token and everything shown. */
  const settle = async (done: (b: BillingState) => boolean, success: string) => {
    setBusy('waiting')
    setMessage({ kind: 'info', text: 'Waiting for the payment provider to confirm…' })
    try {
      const state = await waitForBilling(done, 60_000, unmounted.current.signal)
      if (unmounted.current.signal.aborted) return
      await reloadSession()
      await data.reload()
      setMessage(
        state
          ? { kind: 'success', text: success }
          : { kind: 'info', text: 'The change is taking longer than usual. Refresh this page in a minute.' },
      )
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
    } finally {
      setBusy(null)
    }
  }

  const choose = async (plan: Plan) => {
    if (!data.data) return
    setMessage(null)
    setBusy(plan.id)
    try {
      const checkout = await api<{ transaction_id: string; provider: 'fake' | 'paddle' }>('/auth/billing/checkout', {
        method: 'POST',
        body: { plan: plan.id },
      })
      if (checkout.provider === 'fake') {
        setFakeCheckout({ transactionId: checkout.transaction_id, plan })
        setBusy(null)
        return
      }
      await openPaddleCheckout(data.data.billing.checkout, checkout.transaction_id, () => {
        void settle((b) => b.plan?.id === plan.id, `You are now on ${plan.name}.`)
      })
      setBusy(null)
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
      setBusy(null)
    }
  }

  const act = async (path: string, body: unknown, done: (b: BillingState) => boolean, success: string) => {
    setMessage(null)
    setBusy(path)
    try {
      await api(path, { method: 'POST', body })
      await settle(done, success)
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
      setBusy(null)
    }
  }

  const openPortal = async () => {
    try {
      await openFetchedLink(async () => {
        const links = await api<{ overview: string; update_payment_method: string | null }>('/auth/billing/portal', { method: 'POST' })
        return links.update_payment_method ?? links.overview
      })
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err) })
    }
  }

  return (
    <>
      <PageHeader title="Plan" actions={<Link to="/admin/billing" className="button button--secondary">Invoices</Link>}>
        Your plan, what your company uses, and billing.
      </PageHeader>
      {message ? <Notice kind={message.kind}>{message.text}</Notice> : null}
      <Loadable loading={data.loading && !data.data} error={data.data ? null : data.error} onRetry={() => void data.reload()}>
        {data.data ? (
          <PlanDetails
            data={data.data}
            busy={busy}
            onChoose={(plan) => void choose(plan)}
            onSwitch={setSwitchTo}
            onCancel={() =>
              void act('/auth/billing/subscription/cancel', undefined, (b) => b.subscription?.scheduled_change?.action === 'cancel', 'Your plan will end at the end of this billing period.')
            }
            onKeep={() => void act('/auth/billing/subscription/keep', undefined, (b) => !b.subscription?.scheduled_change, 'Your plan continues.')}
            onResume={() => void act('/auth/billing/subscription/resume', undefined, (b) => b.subscription?.status === 'active', 'Your plan is active again.')}
            onPortal={() => void openPortal()}
            onSimulate={(scenario) =>
              void act('/auth/billing/dev/simulate', { scenario }, SIMULATED[scenario] ?? (() => true), 'Simulated.')
            }
          />
        ) : null}
      </Loadable>

      <Dialog open={fakeCheckout !== null} title="Simulated checkout" onClose={() => setFakeCheckout(null)}>
        {fakeCheckout ? (
          <div className="stack">
            <Notice kind="info">
              Billing runs in simulated mode on this machine: no payment provider and no money. The real app opens Paddle’s checkout here.
            </Notice>
            <p>
              Subscribe to <strong>{fakeCheckout.plan.name}</strong>
              {fakeCheckout.plan.list_price_usd_cents ? ` for ${formatMoney(fakeCheckout.plan.list_price_usd_cents, 'USD')} a month (placeholder price)` : ''}.
            </p>
            <div className="actions">
              <button type="button" className="button button--secondary" onClick={() => setFakeCheckout(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="button button--primary"
                autoFocus
                onClick={() => {
                  const { transactionId, plan } = fakeCheckout
                  setFakeCheckout(null)
                  void act(`/auth/billing/dev/checkouts/${transactionId}/complete`, undefined, (b) => b.plan?.id === plan.id, `You are now on ${plan.name}.`)
                }}
              >
                Complete test payment
              </button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog open={switchTo !== null} title={switchTo ? `Switch to ${switchTo.name}?` : 'Switch plan'} onClose={() => setSwitchTo(null)}>
        {switchTo ? (
          <SwitchPlan
            plan={switchTo}
            onConfirm={() => {
              const plan = switchTo
              setSwitchTo(null)
              void act('/auth/billing/subscription/change', { plan: plan.id }, (b) => b.plan?.id === plan.id, `You are now on ${plan.name}.`)
            }}
            onClose={() => setSwitchTo(null)}
          />
        ) : null}
      </Dialog>
    </>
  )
}

function PlanDetails({
  data,
  busy,
  onChoose,
  onSwitch,
  onCancel,
  onKeep,
  onResume,
  onPortal,
  onSimulate,
}: {
  data: Data
  busy: string | null
  onChoose: (plan: Plan) => void
  onSwitch: (plan: Plan) => void
  onCancel: () => void
  onKeep: () => void
  onResume: () => void
  onPortal: () => void
  onSimulate: (scenario: string) => void
}) {
  const { billing, plans, usage } = data
  const current = billing.plan
  const sub = billing.subscription
  const cancelling = sub?.scheduled_change?.action === 'cancel'
  const disabled = busy !== null

  return (
    <>
      <section className="section card" aria-labelledby="current-title">
        <h2 id="current-title" className="section__title">
          {current?.name ?? 'Free'} plan
          {sub ? <span className={`badge badge--${sub.status === 'past_due' ? 'danger' : 'success'} plan-status`}>{STATUS_LABEL[sub.status] ?? sub.status}</span> : null}
        </h2>
        {billing.past_due ? (
          <Notice kind="error">
            <p>The last payment failed. Your plan stays active while the payment is retried. Update the card to keep it.</p>
            <button type="button" className="button button--primary" onClick={onPortal}>
              Update payment method
            </button>
          </Notice>
        ) : null}
        {cancelling ? (
          <Notice kind="warning">
            <p>Your plan ends on {formatDate(sub?.scheduled_change?.effective_at)}. After that the company moves to Free; nothing is deleted.</p>
            <button type="button" className="button button--secondary" onClick={onKeep} disabled={disabled}>
              Keep my plan
            </button>
          </Notice>
        ) : null}
        {sub?.status === 'paused' ? (
          <Notice kind="warning">
            <p>Your subscription is paused, so the company is on Free limits. Resume it to get your plan back.</p>
            <button type="button" className="button button--primary" onClick={onResume} disabled={disabled}>
              Resume subscription
            </button>
          </Notice>
        ) : null}
        {sub && !cancelling && sub.next_billed_at ? <p className="muted">Next payment on {formatDate(sub.next_billed_at)} ({sub.currency_code}).</p> : null}
        {!sub ? <p className="muted">Every company starts on Free. Paid plans are billed monthly; tax and your local currency are shown at checkout.</p> : null}
        {billing.multiple_live ? <Notice kind="warning">Your company has more than one subscription. Contact support to merge them.</Notice> : null}

        <h3 className="usage-title">This month</h3>
        <ul className="usage">
          <Meter label="Storage" used={usage?.storage_bytes ?? 0} max={current?.limits.storage_bytes ?? null} format={formatBytes} />
          <Meter
            label="Processing minutes"
            used={Math.ceil((usage?.transcode_seconds ?? 0) / 60)}
            max={current?.limits.transcode_minutes_per_month ?? null}
          />
          <Meter label="Active share links" used={usage?.active_links ?? 0} max={current?.limits.active_links ?? null} />
          <Meter label="People" used={billing.seats.used} max={billing.seats.limit} />
        </ul>
      </section>

      <section className="section" aria-labelledby="plans-title">
        <h2 id="plans-title" className="section__title">
          Plans
        </h2>
        <ul className="plans">
          {plans.map((plan) => {
            const isCurrent = plan.id === (current?.id ?? 'free')
            return (
              <li key={plan.id} className={isCurrent ? 'card plan plan--featured' : 'card plan'} aria-current={isCurrent ? 'true' : undefined}>
                <PlanIcon name={plan.name} />
                <h3 className="plan__name">{plan.name}</h3>
                <p className="plan__price">
                  {plan.list_price_usd_cents ? (
                    <>
                      <strong>{formatMoney(plan.list_price_usd_cents, 'USD')}</strong> a month, plus tax
                    </>
                  ) : (
                    <strong>Free</strong>
                  )}
                </p>
                <ul className="plan__features">
                  <li>{limitText(plan.limits.storage_bytes, formatBytes)} storage</li>
                  <li>{limitText(plan.limits.transcode_minutes_per_month)} processing minutes a month</li>
                  <li>{limitText(plan.limits.seats)} people</li>
                  <li>{limitText(plan.limits.active_links)} active share links</li>
                  <li>Uploads up to {formatBytes(plan.limits.max_upload_bytes)}</li>
                  {plan.limits.leak_tracing ? <li>Leak tracing (coming soon)</li> : null}
                </ul>
                <PlanAction
                  plan={plan}
                  isCurrent={isCurrent}
                  subscribed={sub !== null}
                  cancelling={cancelling || sub?.status === 'paused'}
                  disabled={disabled}
                  busy={busy === plan.id}
                  onChoose={onChoose}
                  onSwitch={onSwitch}
                  onCancel={onCancel}
                />
              </li>
            )
          })}
        </ul>
        <p className="section__note">Prices shown are placeholders in US dollars. Checkout shows the price in your currency, with tax where it applies.</p>
      </section>

      {DEV_TOOLS && billing.checkout.provider === 'fake' && sub ? (
        <section className="section" aria-labelledby="dev-title">
          <h2 id="dev-title" className="section__title">
            Dev: simulate billing events
          </h2>
          <div className="actions actions--start">
            {['past_due', 'recover', 'pause', 'resume', 'cancel_now'].map((s) => (
              <button key={s} type="button" className="button button--secondary button--small" onClick={() => onSimulate(s)} disabled={disabled}>
                {s.replace('_', ' ')}
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </>
  )
}

function PlanAction({
  plan,
  isCurrent,
  subscribed,
  cancelling,
  disabled,
  busy,
  onChoose,
  onSwitch,
  onCancel,
}: {
  plan: Plan
  isCurrent: boolean
  subscribed: boolean
  cancelling: boolean
  disabled: boolean
  busy: boolean
  onChoose: (plan: Plan) => void
  onSwitch: (plan: Plan) => void
  onCancel: () => void
}) {
  if (isCurrent) return <span className="badge badge--success">Current plan</span>
  const free: PlanId = 'free'
  if (plan.id === free) {
    if (!subscribed || cancelling) return null
    return (
      <button type="button" className="button button--secondary" onClick={onCancel} disabled={disabled}>
        Move to Free at period end
      </button>
    )
  }
  if (!subscribed) {
    return (
      <button type="button" className="button button--primary" onClick={() => onChoose(plan)} disabled={disabled}>
        {busy ? 'Opening checkout…' : `Choose ${plan.name}`}
      </button>
    )
  }
  return (
    <button type="button" className="button button--secondary" onClick={() => onSwitch(plan)} disabled={disabled || cancelling}>
      Switch to {plan.name}
    </button>
  )
}

function SwitchPlan({ plan, onConfirm, onClose }: { plan: Plan; onConfirm: () => void; onClose: () => void }) {
  const preview = useResource(`preview-${plan.id}`, (signal) =>
    api<{ immediate_total: number; next_total: number; currency_code: string; next_billed_at: string | null }>(
      '/auth/billing/subscription/preview',
      { method: 'POST', body: { plan: plan.id }, signal },
    ),
  )
  return (
    <div className="stack">
      <Loadable loading={preview.loading} error={preview.error}>
        {preview.data ? (
          <p>
            {preview.data.immediate_total >= 0
              ? `You pay ${formatMoney(preview.data.immediate_total, preview.data.currency_code)} now for the rest of this period`
              : `You get ${formatMoney(-preview.data.immediate_total, preview.data.currency_code)} credit for the rest of this period`}
            , then {formatMoney(preview.data.next_total, preview.data.currency_code)} a month.
          </p>
        ) : null}
      </Loadable>
      <p className="muted">The change applies now. Limits update within a few minutes for everyone in your company.</p>
      <div className="actions">
        <button type="button" className="button button--secondary" onClick={onClose} autoFocus>
          Keep current plan
        </button>
        <button type="button" className="button button--primary" onClick={onConfirm} disabled={!preview.data}>
          Switch to {plan.name}
        </button>
      </div>
    </div>
  )
}

function Meter({ label, used, max, format = String }: { label: string; used: number; max: number | null; format?: (n: number) => string }) {
  const percent = max ? Math.min(100, Math.round((used / max) * 100)) : 0
  return (
    <li className="usage__item">
      <span className="usage__label">{label}</span>
      <span className="usage__value">
        {format(used)} {max === null ? '(unlimited)' : `of ${format(max)}`}
      </span>
      {max !== null ? <progress className={percent >= 90 ? 'progress progress--warn' : 'progress'} max={100} value={percent} aria-label={`${label} used`} /> : null}
    </li>
  )
}
