import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'
import { ApiError } from './errors'
import { setAccessToken } from './session'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function authHeader(call: unknown[]): string | undefined {
  const init = call[1] as RequestInit
  return (init.headers as Record<string, string>)['Authorization']
}

describe('api', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    setAccessToken(null)
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('sends the access token and parses JSON', async () => {
    setAccessToken('tok', 600)
    fetchMock.mockResolvedValueOnce(json(200, { ok: true }))
    expect(await api('/api/media/videos', { query: { q: 'demo', status: '', cursor: undefined } })).toEqual({ ok: true })
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(url).toMatch(/\/api\/media\/videos\?q=demo$/)
    expect(authHeader(fetchMock.mock.calls[0] as unknown[])).toBe('Bearer tok')
  })

  it('refreshes once on 401 and retries with the new token', async () => {
    setAccessToken('old', 600)
    fetchMock
      .mockResolvedValueOnce(json(401, { detail: 'Access token expired' }))
      .mockResolvedValueOnce(json(200, { access_token: 'new', expires_in: 600 }))
      .mockResolvedValueOnce(json(200, { items: [] }))
    expect(await api('/api/media/videos')).toEqual({ items: [] })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(authHeader(fetchMock.mock.calls[2] as unknown[])).toBe('Bearer new')
  })

  it('gives up with signed_out when the refresh is refused', async () => {
    setAccessToken('old', 600)
    fetchMock.mockResolvedValueOnce(json(401, { detail: 'expired' })).mockResolvedValueOnce(json(401, { detail: 'No refresh token' }))
    await expect(api('/auth/me')).rejects.toMatchObject({ status: 401, code: 'signed_out' })
  })

  it('does not send the session token to public endpoints', async () => {
    setAccessToken('tok', 600)
    fetchMock.mockResolvedValueOnce(json(200, { status: 'active' }))
    await api('/api/media/share/abc', { auth: false })
    expect(authHeader(fetchMock.mock.calls[0] as unknown[])).toBeUndefined()
  })

  it('uses an explicit viewer token instead of the session', async () => {
    setAccessToken('session', 600)
    fetchMock.mockResolvedValueOnce(json(201, { playlist_url: 'x' }))
    await api('/api/media/share/abc/playback', { method: 'POST', token: 'viewer' })
    expect(authHeader(fetchMock.mock.calls[0] as unknown[])).toBe('Bearer viewer')
  })

  it('turns error bodies into ApiError with code and details', async () => {
    setAccessToken('tok', 600)
    fetchMock.mockResolvedValueOnce(json(400, { detail: 'That code is not right', code: 'invalid_code', details: { attempts_left: 2 } }))
    const err = await api('/x', { method: 'POST', body: {} }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({ status: 400, code: 'invalid_code', message: 'That code is not right', details: { attempts_left: 2 } })
  })

  it('reports the status, not a parse error, for an HTML error page', async () => {
    setAccessToken('tok', 600)
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))
    await expect(api('/x')).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/unavailable/) })
  })

  it('returns undefined for 204', async () => {
    setAccessToken('tok', 600)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect(await api('/x', { method: 'DELETE' })).toBeUndefined()
  })
})
