import { API_BASE_URL } from './config'
import { ApiError, errorFromBody } from './errors'
import { ensureAccessToken, refreshAccessToken } from './session'

type Options = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  /** Send the access token (default). Public endpoints set false. */
  auth?: boolean
  /** A bearer token other than the session's (share-link viewer token). */
  token?: string
  signal?: AbortSignal
  query?: Record<string, string | number | undefined | null>
}

function buildUrl(path: string, query?: Options['query']): string {
  const url = new URL(path.startsWith('http') ? path : `${API_BASE_URL}${path}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
  }
  return url.toString()
}

async function send(path: string, opts: Options, token: string | null): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers['Authorization'] = `Bearer ${token}`
  return fetch(buildUrl(path, opts.query), {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    // Cookies only matter for /auth/* (refresh cookie, login state); harmless elsewhere.
    credentials: 'include',
    signal: opts.signal,
  })
}

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T
  const text = await res.text()
  let body: unknown
  try {
    body = text ? (JSON.parse(text) as unknown) : null
  } catch {
    // An HTML error page from a proxy: report the status, not a JSON parse error.
    if (!res.ok) throw errorFromBody(res.status, null)
    throw new ApiError(res.status, 'The server sent an answer that could not be read.')
  }
  if (!res.ok) throw errorFromBody(res.status, body)
  return body as T
}

/**
 * Call the API through the gateway. With `auth` (the default) the session's access token is
 * sent; a 401 triggers one refresh and one retry, and then the caller sees the 401.
 */
export async function api<T>(path: string, opts: Options = {}): Promise<T> {
  if (opts.token) return parse<T>(await send(path, opts, opts.token))
  if (opts.auth === false) return parse<T>(await send(path, opts, null))

  const token = await ensureAccessToken()
  if (!token) throw new ApiError(401, 'Please sign in again.', 'signed_out')
  const res = await send(path, opts, token)
  if (res.status !== 401) return parse<T>(res)

  const fresh = await refreshAccessToken()
  if (!fresh) throw new ApiError(401, 'Please sign in again.', 'signed_out')
  return parse<T>(await send(path, opts, fresh))
}
