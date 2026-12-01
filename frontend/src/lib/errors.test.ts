import { describe, expect, it } from 'vitest'
import { ApiError, errorFromBody, messageOf } from './errors'

describe('errorFromBody', () => {
  it('reads media errors', () => {
    expect(errorFromBody(403, { detail: 'This link has been revoked', code: 'link_revoked', request_id: 'r1' })).toMatchObject({
      status: 403,
      code: 'link_revoked',
      message: 'This link has been revoked',
      requestId: 'r1',
    })
  })

  it('reads auth errors with a code object', () => {
    expect(errorFromBody(400, { detail: { code: 'sso_required', message: 'Use SSO' } })).toMatchObject({ code: 'sso_required', message: 'Use SSO' })
  })

  it('reads FastAPI validation errors', () => {
    expect(errorFromBody(422, { detail: [{ loc: ['body', 'email'], msg: 'value is not a valid email address' }] }).message).toBe(
      'value is not a valid email address',
    )
  })

  it('falls back to a plain message per status', () => {
    expect(errorFromBody(429, null).message).toMatch(/Too many requests/)
    expect(errorFromBody(418, 'teapot').message).toBe('Request failed (418).')
  })
})

describe('messageOf', () => {
  it('explains network failures', () => {
    expect(messageOf(new TypeError('Failed to fetch'))).toMatch(/Could not reach/)
  })

  it('uses ApiError messages as they are', () => {
    expect(messageOf(new ApiError(404, 'Video not found'))).toBe('Video not found')
  })
})
