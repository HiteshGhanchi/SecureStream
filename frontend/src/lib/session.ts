import { API_BASE_URL } from './config'
import { errorFromBody } from './errors'

/**
 * The access token lives only in memory (never localStorage). The refresh token is an
 * httpOnly cookie that auth rotates on every use, and presenting a used one ends the whole
 * session (reuse detection). So refreshes must never run in parallel: within a tab one
 * in-flight promise is shared, and across tabs the Web Locks API serialises them. The
 * cookie jar is shared, so the tab that waits sends the already-rotated cookie.
 */

type Listener = (token: string | null) => void

let accessToken: string | null = null
let expiresAt = 0
// Bumped on every token change, so a refresh that answers late cannot undo a newer sign-in.
let generation = 0
let inFlight: Promise<string | null> | null = null
const listeners = new Set<Listener>()

const LOCK_NAME = 'securestream-refresh'
// Refresh a little before expiry so requests never race the clock.
const EARLY_SECONDS = 30

export function getAccessToken(): string | null {
  return accessToken && Date.now() < expiresAt ? accessToken : null
}

export function setAccessToken(token: string | null, expiresInSeconds = 0): void {
  accessToken = token
  expiresAt = token ? Date.now() + Math.max(0, expiresInSeconds - EARLY_SECONDS) * 1000 : 0
  generation += 1
  for (const listener of listeners) listener(token)
}

export function onTokenChange(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

type TokenResponse = { access_token: string; expires_in: number }

async function callRefresh(): Promise<string | null> {
  const before = generation
  const res = await fetch(`${API_BASE_URL}/auth/refresh`, { method: 'POST', credentials: 'include' })
  // A sign-in finished while this refresh was in flight (a magic link, say): its token wins.
  const superseded = generation !== before
  if (res.status === 401) {
    if (superseded) return getAccessToken()
    setAccessToken(null)
    return null
  }
  if (!res.ok) throw errorFromBody(res.status, await res.json().catch(() => null))
  const body = (await res.json()) as TokenResponse
  if (superseded && getAccessToken()) return getAccessToken()
  setAccessToken(body.access_token, body.expires_in)
  return body.access_token
}

async function lockedRefresh(): Promise<string | null> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (!locks) return callRefresh()
  return locks.request(LOCK_NAME, () => callRefresh())
}

/** Get a fresh access token from the refresh cookie; null when signed out. */
export function refreshAccessToken(): Promise<string | null> {
  if (!inFlight) {
    inFlight = lockedRefresh().finally(() => {
      inFlight = null
    })
  }
  return inFlight
}

/** A usable access token: the cached one, or a refreshed one. */
export async function ensureAccessToken(): Promise<string | null> {
  return getAccessToken() ?? refreshAccessToken()
}

/** Sign-in endpoints (magic link) answer with a token like /auth/refresh does. */
export function acceptTokenResponse(body: TokenResponse): void {
  setAccessToken(body.access_token, body.expires_in)
}

/** End the session. Signing out always succeeds locally, even if auth cannot be reached. */
export async function logout(everywhere = false): Promise<void> {
  try {
    await fetch(`${API_BASE_URL}/auth/${everywhere ? 'logout-all' : 'logout'}`, { method: 'POST', credentials: 'include' })
  } catch {
    // Offline: the token is dropped below; the refresh cookie expires on its own.
  } finally {
    setAccessToken(null)
    broadcastSignOut()
  }
}

// Signing out in one tab signs out the others (their access tokens would still work for
// up to 10 minutes otherwise).
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('securestream-session') : null

function broadcastSignOut(): void {
  channel?.postMessage({ type: 'signed-out' })
}

channel?.addEventListener('message', (event: MessageEvent<{ type?: string }>) => {
  if (event.data?.type === 'signed-out') setAccessToken(null)
})
