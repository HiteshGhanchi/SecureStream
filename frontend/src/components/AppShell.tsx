import { NavLink, Outlet, useNavigate } from 'react-router'
import { hasRole, useMe, useSession } from '../auth/SessionContext'
import { MANAGERS } from '../lib/types'

export function Brand() {
  return (
    <span className="brand">
      <span className="brand__mark" aria-hidden="true">
        <svg viewBox="0 0 10 10">
          <path d="M2 0.8 9 5 2 9.2z" />
        </svg>
      </span>
      SecureStream
    </span>
  )
}

export function SkipLink() {
  return (
    <a className="skip-link" href="#main">
      Skip to content
    </a>
  )
}

const navClass = ({ isActive }: { isActive: boolean }) => (isActive ? 'nav__link nav__link--active' : 'nav__link')

/** The signed-in app: header with navigation, then the page. */
export function AppShell() {
  const me = useMe()
  const { signOut } = useSession()
  const navigate = useNavigate()
  const manager = hasRole(me.user.role, MANAGERS)

  return (
    <div className="app">
      <SkipLink />
      <header className="topbar">
        <NavLink to="/videos" className="topbar__brand" aria-label="SecureStream library">
          <Brand />
        </NavLink>
        <nav className="nav" aria-label="Main">
          <NavLink to="/videos" className={navClass}>
            Library
          </NavLink>
          {manager ? (
            <>
              <NavLink to="/admin/users" className={navClass}>
                People
              </NavLink>
              <NavLink to="/admin/company" className={navClass}>
                Company
              </NavLink>
              <NavLink to="/admin/plan" className={navClass}>
                Plan
              </NavLink>
            </>
          ) : null}
        </nav>
        <div className="topbar__account">
          <NavLink to="/profile" className={navClass}>
            <span className="topbar__email">{me.user.email}</span>
          </NavLink>
          <button
            type="button"
            className="button button--ghost button--small"
            onClick={async () => {
              await signOut()
              navigate('/login', { replace: true })
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main id="main" className="main" tabIndex={-1}>
        <Outlet />
      </main>
    </div>
  )
}

/** Public pages: a simple header, then the page. */
export function PublicShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="app app--public">
      <SkipLink />
      <header className="topbar topbar--public">
        <NavLink to="/" className="topbar__brand" aria-label="SecureStream home">
          <Brand />
        </NavLink>
        <nav className="nav" aria-label="Main">
          <NavLink to="/#pricing" className="nav__link nav__link--optional">
            Pricing
          </NavLink>
          <NavLink to="/login" className={navClass}>
            Sign in
          </NavLink>
          <NavLink to="/signup" className="button button--primary button--small">
            Start free
          </NavLink>
        </nav>
      </header>
      <main id="main" className="main main--public" tabIndex={-1}>
        {children}
      </main>
      <footer className="footer">
        <p>SecureStream. Confidential video, delivered with accountability.</p>
      </footer>
    </div>
  )
}
