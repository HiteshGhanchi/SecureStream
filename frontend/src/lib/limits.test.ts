import { describe, expect, it } from 'vitest'
import { ApiError } from './errors'
import { errorWithPlanHint, limitSentence } from './limits'

const limit = (code: string, details: object) => new ApiError(403, 'raw message', code, details)

describe('plan limit messages', () => {
  it('explains storage with what is used', () => {
    expect(limitSentence(limit('plan_limit_reached', { limit: 'storage', used: 4 * 1024 ** 3, max: 5 * 1024 ** 3 }))).toBe(
      'This upload would go over your plan’s storage: 4.0 GB of 5.0 GB is used.',
    )
  })

  it('explains processing minutes and active links', () => {
    expect(limitSentence(limit('plan_limit_reached', { limit: 'transcode_minutes', used: 60, max: 60 }))).toMatch(/60 processing minutes/)
    expect(limitSentence(limit('plan_limit_reached', { limit: 'active_links', used: 10, max: 10 }))).toMatch(/allows 10 active share links/)
  })

  it('explains the plan upload size but not the global one', () => {
    expect(limitSentence(new ApiError(413, 'x', 'too_large', { max_bytes: 1024 ** 3, reason: 'plan' }))).toBe('Your plan uploads files up to 1.0 GB.')
    expect(limitSentence(new ApiError(413, 'x', 'too_large', { max_bytes: 1024 ** 3, reason: 'global' }))).toBeNull()
  })

  it('says what to do next, depending on who is asking', () => {
    const err = new ApiError(409, 'x', 'seat_limit_reached')
    expect(errorWithPlanHint(err, true)).toBe('Every seat on your plan is taken. Choose a bigger plan on the Plan page.')
    expect(errorWithPlanHint(err, false)).toBe('Every seat on your plan is taken. Ask a company admin about a bigger plan.')
  })

  it('leaves other errors alone', () => {
    expect(errorWithPlanHint(new ApiError(404, 'Video not found', 'not_found'), true)).toBe('Video not found')
  })
})
