/**
 * One error type for every API failure. Auth answers `{"detail": "..."}` or
 * `{"detail": {"code", "message"}}`; media answers `{"detail", "code", "details"?}`;
 * the gateway answers `{"detail", "request_id"}`.
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string | null
  readonly details: unknown
  readonly requestId: string | null

  constructor(status: number, message: string, code: string | null = null, details: unknown = undefined, requestId: string | null = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    this.requestId = requestId
  }
}

type ErrorBody = {
  detail?: unknown
  code?: unknown
  details?: unknown
  request_id?: unknown
}

const FALLBACK: Record<number, string> = {
  400: 'The request was not accepted.',
  401: 'Please sign in again.',
  403: 'You do not have permission to do that.',
  404: 'Not found.',
  409: 'That conflicts with the current state. Refresh and try again.',
  413: 'The file is too large.',
  415: 'That file type is not supported.',
  429: 'Too many requests. Wait a moment and try again.',
  502: 'A service is unavailable. Try again shortly.',
  503: 'A service is unavailable. Try again shortly.',
  504: 'A service took too long to answer. Try again.',
}

export function errorFromBody(status: number, body: unknown): ApiError {
  const b = (body && typeof body === 'object' ? body : {}) as ErrorBody
  let message: string | null = null
  let code: string | null = typeof b.code === 'string' ? b.code : null
  const detail = b.detail
  if (typeof detail === 'string') {
    message = detail
  } else if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const d = detail as { code?: unknown; message?: unknown }
    if (typeof d.message === 'string') message = d.message
    if (!code && typeof d.code === 'string') code = d.code
  } else if (Array.isArray(detail)) {
    // FastAPI validation errors: [{loc, msg, type}]
    const first = detail[0] as { msg?: unknown } | undefined
    if (first && typeof first.msg === 'string') message = first.msg
  }
  const requestId = typeof b.request_id === 'string' ? b.request_id : null
  return new ApiError(status, message ?? FALLBACK[status] ?? `Request failed (${status}).`, code, b.details, requestId)
}

/** A message safe to show a person, for any thrown value. */
export function messageOf(err: unknown): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof TypeError) return 'Could not reach SecureStream. Check your connection and try again.'
  if (err instanceof Error) return err.message
  return 'Something went wrong.'
}
