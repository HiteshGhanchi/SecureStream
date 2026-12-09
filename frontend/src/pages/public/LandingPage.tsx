import { Link } from 'react-router'
import { PublicShell } from '../../components/AppShell'
import { HeroVideo } from '../../components/HeroVideo'
import { PlanIcon } from '../../components/ui'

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

const FAQ = [
  {
    q: 'Do recipients need an account?',
    a: 'No. They open their own link, ask for a one-time code that is emailed to the address you invited, and watch. Nothing to install.',
  },
  {
    q: 'What does the watermark show?',
    a: "The viewer's email address and the current time, moving across the picture while the video plays. A screen recording carries the name of the person who made it.",
  },
  {
    q: 'Can I switch a link off?',
    a: 'Yes. Revoke a link and the recipient can no longer start or continue watching. You can also set an expiry or a view limit when you share.',
  },
  {
    q: 'Where are my videos kept?',
    a: 'In private storage. Players receive short-lived addresses that stop working minutes after use, and each company can only see its own videos.',
  },
  {
    q: 'Can my team sign in with our identity provider?',
    a: 'Yes. Employees sign in through your company single sign-on, matched by email domain. Everyone else can use an emailed sign-in link.',
  },
]

export function LandingPage() {
  return (
    <PublicShell>
      <section className="hero" aria-labelledby="hero-title">
        <div>
          <h1 id="hero-title" className="hero__title">
            Send confidential video to anyone. Know exactly <em>who</em> watched it.
          </h1>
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
        </div>
        <figure className="hero__media">
          <div className="hero__frame">
            <HeroVideo />
          </div>
          <figcaption className="hero__caption">Recorded from the product: upload, share, the recipient's code, and the watermark.</figcaption>
        </figure>
      </section>

      <section className="rule-section" aria-labelledby="how">
        <h2 id="how" className="rule-section__title">
          How it works
        </h2>
        <ol className="steps">
          <li>
            <h3>Upload</h3>
            <p>Your file goes straight to private storage and is turned into adaptive streams for every screen and connection.</p>
          </li>
          <li>
            <h3>Share a link per person</h3>
            <p>Type the recipients' emails. Each one gets their own link, with an expiry and a view limit if you want.</p>
          </li>
          <li>
            <h3>See who watched</h3>
            <p>Recipients confirm a one-time code sent to their inbox, then watch. You see when and how far each of them got.</p>
          </li>
        </ol>
      </section>

      <section className="wide-section" aria-labelledby="security">
        <h2 id="security" className="wide-section__title">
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

      <section className="wide-section" id="pricing" aria-labelledby="pricing-title">
        <h2 id="pricing-title" className="wide-section__title">
          Plans
        </h2>
        <ul className="plans">
          {PLANS.map((plan) => (
            <li key={plan.name} className={plan.featured ? 'card plan plan--featured' : 'card plan'}>
              <PlanIcon name={plan.name} />
              <h3 className="plan__name">{plan.name}</h3>
              <p className="plan__blurb">{plan.blurb}</p>
              <ul className="plan__features" role="list">
                {plan.features.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        <p className="section__note">Every company starts on Free. Paid plans can be chosen from the Plan page after signing up.</p>
      </section>

      <section className="wide-section" aria-labelledby="faq-title">
        <h2 id="faq-title" className="wide-section__title">
          Questions
        </h2>
        <div className="faq">
          {FAQ.map((item) => (
            <details key={item.q}>
              <summary>{item.q}</summary>
              <p>{item.a}</p>
            </details>
          ))}
        </div>
      </section>

      <section className="closing" aria-labelledby="closing-title">
        <h2 id="closing-title" className="closing__title">
          Share the next video knowing who sees it.
        </h2>
        <div className="hero__actions">
          <Link to="/signup" className="button button--primary button--large">
            Start free
          </Link>
        </div>
      </section>
    </PublicShell>
  )
}
