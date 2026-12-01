import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router'
import { Spinner } from '../components/ui'
import type { Role } from '../lib/types'
import { useSession } from './SessionContext'

function FullPageSpinner() {
  return (
    <div className="full-page-center">
      <Spinner label="Loading your session" />
    </div>
  )
}

/** Only for signed-in people; others go to sign in and come back afterwards. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const session = useSession()
  const location = useLocation()
  if (session.status === 'loading') return <FullPageSpinner />
  if (session.status === 'signed-out') {
    const next = encodeURIComponent(location.pathname + location.search)
    return <Navigate to={`/login?next=${next}`} replace />
  }
  return <>{children}</>
}

/** Only for the given roles; others see a plain message (the API refuses them anyway). */
export function RequireRole({ roles, children }: { roles: readonly Role[]; children: ReactNode }) {
  const session = useSession()
  if (session.status !== 'signed-in') return null
  if (!roles.includes(session.me.user.role)) {
    return (
      <div className="notice notice--warning" role="status">
        <p>Only company owners and admins can open this page.</p>
      </div>
    )
  }
  return <>{children}</>
}

/** Signed-in people skip the public sign-in pages. */
export function RedirectIfSignedIn({ children, to = '/videos' }: { children: ReactNode; to?: string }) {
  const session = useSession()
  if (session.status === 'loading') return <FullPageSpinner />
  if (session.status === 'signed-in') return <Navigate to={to} replace />
  return <>{children}</>
}

/** Where to go after signing in: a same-site path from ?next=, else the library. */
export function safeNext(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/videos'
  return raw
}
