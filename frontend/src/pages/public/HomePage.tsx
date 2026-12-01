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
  if (session.status === 'loading') {
    return (
      <div className="full-page-center">
        <Spinner />
      </div>
    )
  }
  if (session.status === 'signed-in') {
    const next = safeNext(sessionStorage.getItem('securestream.next'))
    sessionStorage.removeItem('securestream.next')
    return <Navigate to={next} replace />
  }
  return <LandingPage />
}
