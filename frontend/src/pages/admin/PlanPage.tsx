import { useMe } from '../../auth/SessionContext'
import { Notice, PageHeader } from '../../components/ui'

const PLANS = [
  { id: 'free', name: 'Free', summary: 'A small team and a handful of active links.' },
  { id: 'pro', name: 'Pro', summary: 'Unlimited links and viewer analytics, priced per person.' },
  { id: 'business', name: 'Business', summary: 'Enforced single sign-on, leak tracing and audit export.' },
]

/** The company's plan. Checkout and invoices are added with billing (Paddle). */
export function PlanPage() {
  const me = useMe()
  const current = me.company.plan
  return (
    <>
      <PageHeader title="Plan">Your company is on the {PLANS.find((p) => p.id === current)?.name ?? current} plan.</PageHeader>
      <Notice kind="info">Changing plans online is not open yet. Your current plan stays as it is.</Notice>
      <ul className="plans">
        {PLANS.map((plan) => (
          <li key={plan.id} className={plan.id === current ? 'card plan plan--featured' : 'card plan'} aria-current={plan.id === current ? 'true' : undefined}>
            <h2 className="plan__name">{plan.name}</h2>
            <p className="plan__blurb">{plan.summary}</p>
            {plan.id === current ? <span className="badge badge--success">Current plan</span> : null}
          </li>
        ))}
      </ul>
    </>
  )
}
