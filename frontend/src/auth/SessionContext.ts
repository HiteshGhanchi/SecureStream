import { createContext, useContext } from 'react'
import type { Me, Role } from '../lib/types'

export type SessionState =
  | { status: 'loading' }
  | { status: 'signed-out' }
  | { status: 'signed-in'; me: Me }

export type SessionValue = SessionState & {
  /** Load the signed-in user again (after a sign-in, or a change to the company). */
  reload: () => Promise<void>
  signOut: (everywhere?: boolean) => Promise<void>
}

export const SessionContext = createContext<SessionValue | null>(null)

export function useSession(): SessionValue {
  const value = useContext(SessionContext)
  if (!value) throw new Error('useSession must be used inside <SessionProvider>')
  return value
}

/** The signed-in user; only for components rendered under <RequireAuth>. */
export function useMe(): Me {
  const session = useSession()
  if (session.status !== 'signed-in') throw new Error('useMe needs a signed-in session')
  return session.me
}

export function hasRole(role: Role, allowed: readonly Role[]): boolean {
  return allowed.includes(role)
}
