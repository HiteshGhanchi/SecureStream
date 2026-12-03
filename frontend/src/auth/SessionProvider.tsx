import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { ApiError } from '../lib/errors'
import { ensureAccessToken, logout, onTokenChange } from '../lib/session'
import type { Me } from '../lib/types'
import { SessionContext, type SessionState, type SessionValue } from './SessionContext'

/** Load who is signed in: the token in memory if there is one (a sign-in just set it), otherwise
 * ask the refresh cookie. Reusing the token avoids rotating the cookie for nothing.
 * Throws on failures that say nothing about the session (rate limit, network, server error). */
async function loadSession(): Promise<SessionState> {
  const token = await ensureAccessToken()
  if (!token) return { status: 'signed-out' }
  try {
    return { status: 'signed-in', me: await api<Me>('/auth/me') }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return { status: 'signed-out' }
    throw err
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: 'loading' })

  // A reload that fails for another reason than the session (a 429, a 503) keeps the session:
  // only a refused token signs someone out.
  const reload = useCallback(async () => {
    try {
      setState(await loadSession())
    } catch {
      // Keep what we have; the next reload or request will try again.
    }
  }, [])

  useEffect(() => {
    let active = true
    loadSession()
      .catch((): SessionState => ({ status: 'signed-out' }))
      .then((next) => {
        if (active) setState(next)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(
    () =>
      onTokenChange((token) => {
        if (token === null) setState({ status: 'signed-out' })
      }),
    [],
  )

  const signOut = useCallback(async (everywhere = false) => {
    await logout(everywhere)
    setState({ status: 'signed-out' })
  }, [])

  const value = useMemo<SessionValue>(() => ({ ...state, reload, signOut }), [state, reload, signOut])
  return <SessionContext value={value}>{children}</SessionContext>
}
