import type { ErrorRequestHandler, RequestHandler } from 'express'
import { z } from 'zod'

/** An error with an HTTP status and a stable machine-readable code for clients. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
  }
}

export const notFound = (what = 'Video') => new HttpError(404, 'not_found', `${what} not found`)

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new HttpError(404, 'not_found', 'Not found'))
}

// Error bodies: {detail, code, details, request_id}. The gateway and auth send {detail, request_id}; all three carry request_id.
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const requestId = String(req.id ?? '')
  if (err instanceof HttpError) {
    res.status(err.status).json({ detail: err.message, code: err.code, details: err.details, request_id: requestId })
    return
  }
  if (err instanceof z.ZodError) {
    const details = err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
    res.status(400).json({ detail: 'Invalid request', code: 'invalid_request', details, request_id: requestId })
    return
  }
  // express.json() errors: malformed or oversized bodies.
  if (typeof err === 'object' && err !== null && 'type' in err && 'status' in err) {
    const status = Number((err as { status: number }).status)
    if (status >= 400 && status < 500) {
      res.status(status).json({ detail: 'Invalid request body', code: 'invalid_body', request_id: requestId })
      return
    }
  }
  req.log.error({ err }, 'unhandled error')
  res.status(500).json({ detail: 'Internal server error', code: 'internal', request_id: requestId })
}
