import { useEffect, useState } from 'react'
import { Navigate } from 'react-router'
import { safeNext } from '../../auth/guards'
import { useSession } from '../../auth/SessionContext'
import { Spinner } from '../../components/ui'
import { LandingPage } from './LandingPage'

/**
 * `/`: the landing page for visitors, the library for signed-in people. It is also where the
 * SSO callback lands after signing in (auth's LOGIN_SUCCESS_REDIRECT_URL), so it honours the
 * destination remembered before leaving for the identity provider.
 */
export function HomePage() {
  const session = useSession()
  // Read once (renders must not have side effects; React may render twice in development).
  const [next] = useState(() => safeNext(sessionStorage.getItem('securestream.next')))
  useEffect(() => {
    if (session.status === 'signed-in') sessionStorage.removeItem('securestream.next')
  }, [session.status])
  if (session.status === 'loading') {
    return (
      <div className="full-page-center">
        <Spinner />
      </div>
    )
  }
  if (session.status === 'signed-in') {
    return <Navigate to={next} replace />
  }
  return <LandingPage />
}
