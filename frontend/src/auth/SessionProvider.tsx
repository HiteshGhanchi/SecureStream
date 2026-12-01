import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { logout, onTokenChange, refreshAccessToken } from '../lib/session'
import type { Me } from '../lib/types'
import { SessionContext, type SessionState, type SessionValue } from './SessionContext'

/** Ask the refresh cookie whether there is a session, and load who it belongs to. */
async function loadSession(): Promise<SessionState> {
  try {
    const token = await refreshAccessToken()
    if (!token) return { status: 'signed-out' }
    return { status: 'signed-in', me: await api<Me>('/auth/me') }
  } catch {
    return { status: 'signed-out' }
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: 'loading' })

  const reload = useCallback(async () => {
    setState(await loadSession())
  }, [])

  useEffect(() => {
    let active = true
    void loadSession().then((next) => {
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
