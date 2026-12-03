import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { safeNext } from '../auth/guards'
import { SessionContext, type SessionValue } from '../auth/SessionContext'
import { parseEmails } from './app/ShareDialog'
import { grantableRoles } from './admin/roles'
import { LoginPage } from './public/LoginPage'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const signedOut: SessionValue = { status: 'signed-out', reload: async () => undefined, signOut: async () => undefined }

function renderLogin(path = '/login') {
  const router = createMemoryRouter([{ path: '/login', element: <LoginPage /> }], { initialEntries: [path] })
  return render(
    <SessionContext value={signedOut}>
      <RouterProvider router={router} />
    </SessionContext>,
  )
}

describe('LoginPage', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('sends SSO users to their identity provider and remembers where to come back to', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    fetchMock.mockResolvedValueOnce(json(200, { method: 'sso', redirect_url: 'http://idp.test/auth?x=1' }))
    renderLogin('/login?next=%2Fvideos%2Fabc')

    await userEvent.type(screen.getByLabelText('Work email'), 'alice@companya.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))

    expect(assign).toHaveBeenCalledWith('http://idp.test/auth?x=1')
    expect(sessionStorage.getItem('securestream.next')).toBe('/videos/abc')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/auth\/login-init$/)
    expect(JSON.parse(init.body as string)).toEqual({ email: 'alice@companya.com' })
  })

  it('tells email users to check their inbox, without saying whether an account exists', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { method: 'email' }))
    renderLogin()
    await userEvent.type(screen.getByLabelText('Work email'), 'someone@unknown.test')
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText(/Check your inbox/)).toBeInTheDocument()
    expect(screen.getByText(/If this address can sign in with an email link/)).toBeInTheDocument()
  })

  it('explains errors sent back by the SSO callback', () => {
    renderLogin('/login?error=account_disabled')
    expect(screen.getByRole('alert')).toHaveTextContent('This account has been deactivated')
  })

  it('shows server errors next to the field', async () => {
    fetchMock.mockResolvedValueOnce(json(429, { detail: 'Too many requests' }))
    renderLogin()
    await userEvent.type(screen.getByLabelText('Work email'), 'a@b.test')
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('Too many requests')).toBeInTheDocument()
  })
})

describe('safeNext', () => {
  it('only allows same-site paths', () => {
    expect(safeNext('/videos/1')).toBe('/videos/1')
    expect(safeNext('https://evil.test')).toBe('/videos')
    expect(safeNext('//evil.test')).toBe('/videos')
    expect(safeNext('/\\evil.test')).toBe('/videos')
    expect(safeNext('/\t/evil.test')).toBe('/videos')
    expect(safeNext('/\n/evil.test')).toBe('/videos')
    expect(safeNext('/videos?q=a#b')).toBe('/videos?q=a#b')
    expect(safeNext(null)).toBe('/videos')
  })
})

describe('parseEmails', () => {
  it('splits on commas, spaces and new lines, lower-cases and removes duplicates', () => {
    expect(parseEmails('A@x.com, b@y.com\nc@z.com;  a@X.com')).toEqual(['a@x.com', 'b@y.com', 'c@z.com'])
    expect(parseEmails('  ')).toEqual([])
  })
})

describe('grantableRoles', () => {
  it('lets only owners grant owner and admin', () => {
    expect(grantableRoles('owner')).toEqual(['owner', 'admin', 'creator', 'viewer'])
    expect(grantableRoles('admin')).toEqual(['creator', 'viewer'])
  })
})
