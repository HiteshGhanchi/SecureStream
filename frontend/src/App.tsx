import { createBrowserRouter, Link, Outlet, RouterProvider, ScrollRestoration } from 'react-router'
import { RedirectIfSignedIn, RequireAuth, RequireRole } from './auth/guards'
import { SessionProvider } from './auth/SessionProvider'
import { AppShell, PublicShell } from './components/AppShell'
import { EmptyState } from './components/ui'
import { MANAGERS } from './lib/types'
import { CompanyPage } from './pages/admin/CompanyPage'
import { InvoicesPage } from './pages/admin/InvoicesPage'
import { PlanPage } from './pages/admin/PlanPage'
import { UsersPage } from './pages/admin/UsersPage'
import { LibraryPage } from './pages/app/LibraryPage'
import { ProfilePage } from './pages/app/ProfilePage'
import { VideoPage } from './pages/app/VideoPage'
import { HomePage } from './pages/public/HomePage'
import { LoginPage } from './pages/public/LoginPage'
import { MagicLinkPage } from './pages/public/MagicLinkPage'
import { SignupPage } from './pages/public/SignupPage'
import { RecipientPage } from './pages/share/RecipientPage'

function Root() {
  return (
    <SessionProvider>
      <ScrollRestoration />
      <Outlet />
    </SessionProvider>
  )
}

function NotFound() {
  return (
    <PublicShell>
      <EmptyState title="Page not found">
        <p>
          <Link to="/">Go to the home page</Link>
        </p>
      </EmptyState>
    </PublicShell>
  )
}

// Paths that emails and redirects point to are fixed by the backend: `/` (after SSO), `/login`
// (with ?error=), `/signup`, `/auth/magic?token=` and `/s/:slug`.
export const router = createBrowserRouter([
  {
    element: <Root />,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '/login', element: <RedirectIfSignedIn><LoginPage /></RedirectIfSignedIn> },
      { path: '/signup', element: <RedirectIfSignedIn><SignupPage /></RedirectIfSignedIn> },
      { path: '/auth/magic', element: <MagicLinkPage /> },
      { path: '/s/:slug', element: <RecipientPage /> },
      {
        element: (
          <RequireAuth>
            <AppShell />
          </RequireAuth>
        ),
        children: [
          { path: '/videos', element: <LibraryPage /> },
          { path: '/videos/:id', element: <VideoPage /> },
          { path: '/profile', element: <ProfilePage /> },
          { path: '/admin/company', element: <RequireRole roles={MANAGERS}><CompanyPage /></RequireRole> },
          { path: '/admin/users', element: <RequireRole roles={MANAGERS}><UsersPage /></RequireRole> },
          { path: '/admin/plan', element: <RequireRole roles={MANAGERS}><PlanPage /></RequireRole> },
          { path: '/admin/billing', element: <RequireRole roles={MANAGERS}><InvoicesPage /></RequireRole> },
        ],
      },
      { path: '*', element: <NotFound /> },
    ],
  },
])

export function App() {
  return <RouterProvider router={router} />
}
