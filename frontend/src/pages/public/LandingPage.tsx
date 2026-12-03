import { Link } from 'react-router'
import { PublicShell } from '../../components/AppShell'

const PLANS = [
  {
    name: 'Free',
    blurb: 'Try secure links with your team.',
    features: ['A small team', 'A handful of active share links', 'Adaptive streaming up to 1080p', 'Email-verified recipients'],
  },
  {
    name: 'Pro',
    blurb: 'For teams that share video with clients every week.',
    features: ['One monthly price for the team', 'Hundreds of active share links', 'Viewer analytics: who watched and how far', 'Link expiry, view limits and revocation'],
    featured: true,
  },
  {
    name: 'Business',
    blurb: 'For confidential material that must not leak.',
    features: ['Everything in Pro', 'Company single sign-on enforced', 'Leak tracing on every viewer', 'Audit export'],
  },
]

export function LandingPage() {
  return (
    <PublicShell>
      <section className="hero">
        <p className="eyebrow">Secure video links for companies</p>
        <h1 className="hero__title">Send confidential video to anyone. Know exactly who watched it.</h1>
        <p className="hero__lede">
          Every recipient gets their own link and proves their email before watching. Their address moves across the video
          while it plays, every view is measured, and you can switch a link off at any moment.
        </p>
        <div className="hero__actions">
          <Link to="/signup" className="button button--primary button--large">
            Start free
          </Link>
          <Link to="/login" className="button button--secondary button--large">
            Sign in
          </Link>
        </div>
      </section>

      <section className="section" aria-labelledby="how">
        <h2 id="how" className="section__title">
          How it works
        </h2>
        <ol className="steps">
          <li className="card">
            <h3>Upload</h3>
            <p>Your file goes straight to private storage and is turned into adaptive streams for every screen and connection.</p>
          </li>
          <li className="card">
            <h3>Share a link per person</h3>
            <p>Type the recipients' emails. Each one gets their own link, with an expiry and a view limit if you want.</p>
          </li>
          <li className="card">
            <h3>See who watched</h3>
            <p>Recipients confirm a one-time code sent to their inbox, then watch. You see when and how far each of them got.</p>
          </li>
        </ol>
      </section>

      <section className="section" aria-labelledby="security">
        <h2 id="security" className="section__title">
          Built for material that must stay private
        </h2>
        <ul className="feature-grid">
          <li>
            <h3>Your company's own sign-in</h3>
            <p>Employees sign in with your identity provider. Each company's videos are isolated from every other company.</p>
          </li>
          <li>
            <h3>Nothing public, ever</h3>
            <p>Videos sit in private storage. Players get short-lived addresses that stop working minutes after use.</p>
          </li>
          <li>
            <h3>A watermark that names the viewer</h3>
            <p>The recipient's email and the current time move across the picture, so a screen recording names its source.</p>
          </li>
          <li>
            <h3>Revoke in one click</h3>
            <p>Turn a link off and the recipient can no longer start or continue watching.</p>
          </li>
        </ul>
      </section>

      <section className="section" id="pricing" aria-labelledby="pricing-title">
        <h2 id="pricing-title" className="section__title">
          Plans
        </h2>
        <ul className="plans">
          {PLANS.map((plan) => (
            <li key={plan.name} className={plan.featured ? 'card plan plan--featured' : 'card plan'}>
              <h3 className="plan__name">{plan.name}</h3>
              <p className="plan__blurb">{plan.blurb}</p>
              <ul className="plan__features">
                {plan.features.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        <p className="section__note">Every company starts on Free. Paid plans can be chosen from the Plan page after signing up.</p>
      </section>
    </PublicShell>
  )
}
