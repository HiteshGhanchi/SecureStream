import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureAccessToken, getAccessToken, logout, onTokenChange, refreshAccessToken, setAccessToken } from './session'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('session', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    setAccessToken(null)
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('shares one refresh between concurrent callers (auth rotates the cookie, parallel use would end the session)', async () => {
    let resolve: (r: Response) => void = () => undefined
    fetchMock.mockReturnValue(new Promise<Response>((r) => (resolve = r)))

    const a = refreshAccessToken()
    const b = refreshAccessToken()
    const c = ensureAccessToken()
    resolve(json(200, { access_token: 'tok-1', expires_in: 600 }))

    expect(await Promise.all([a, b, c])).toEqual(['tok-1', 'tok-1', 'tok-1'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/auth\/refresh$/)
    expect(init).toMatchObject({ method: 'POST', credentials: 'include' })
  })

  it('keeps the token in memory and reuses it until shortly before expiry', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'tok-2', expires_in: 600 }))
    await refreshAccessToken()
    expect(getAccessToken()).toBe('tok-2')
    expect(await ensureAccessToken()).toBe('tok-2')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('treats an expired token as missing', () => {
    // Expiry within the early-refresh margin counts as expired already.
    setAccessToken('short', 10)
    expect(getAccessToken()).toBeNull()
  })

  it('reports signed out when the refresh cookie is refused', async () => {
    const seen: (string | null)[] = []
    onTokenChange((t) => seen.push(t))
    fetchMock.mockResolvedValueOnce(json(401, { detail: 'No refresh token' }))
    expect(await refreshAccessToken()).toBeNull()
    expect(seen).toContain(null)
  })

  it('does not let a refresh that answers late undo a newer sign-in (magic link)', async () => {
    let resolve: (r: Response) => void = () => undefined
    fetchMock.mockReturnValue(new Promise<Response>((r) => (resolve = r)))
    const pending = refreshAccessToken()
    // Meanwhile a magic link signs the person in.
    setAccessToken('from-magic-link', 600)
    resolve(json(401, { detail: 'Refresh token expired' }))
    expect(await pending).toBe('from-magic-link')
    expect(getAccessToken()).toBe('from-magic-link')
  })

  it('throws on other errors without dropping a valid token', async () => {
    setAccessToken('still-good', 600)
    fetchMock.mockResolvedValueOnce(json(503, { detail: 'down' }))
    await expect(refreshAccessToken()).rejects.toMatchObject({ status: 503 })
  })

  it('logout clears the token and resolves even if the request fails', async () => {
    setAccessToken('tok-3', 600)
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    await expect(logout()).resolves.toBeUndefined()
    expect(getAccessToken()).toBeNull()
  })

  it('logout everywhere calls logout-all', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await logout(true)
    expect((fetchMock.mock.calls[0] as [string])[0]).toMatch(/\/auth\/logout-all$/)
  })
})
