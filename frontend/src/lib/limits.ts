import { ApiError, messageOf } from './errors'
import { formatBytes } from './format'

type LimitDetails = { limit?: string; used?: number; max?: number; requested?: number; max_bytes?: number; reason?: string }

/** A plan-limit error from media-service or auth, as a plain sentence; null for other errors. */
export function limitSentence(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null
  const d = (err.details ?? {}) as LimitDetails
  if (err.code === 'plan_limit_reached') {
    if (d.limit === 'storage' && d.max !== undefined) {
      return `This upload would go over your plan’s storage: ${formatBytes(d.used ?? 0)} of ${formatBytes(d.max)} is used.`
    }
    if (d.limit === 'transcode_minutes' && d.max !== undefined) {
      return `Your plan’s ${d.max} processing minutes for this month are used up. They reset on the 1st (UTC).`
    }
    if (d.limit === 'active_links' && d.max !== undefined) {
      return `Your plan allows ${d.max} active share links and ${d.used ?? 0} are in use. Revoke some, or share with fewer people.`
    }
    return err.message
  }
  if (err.code === 'too_large' && d.reason === 'plan' && d.max_bytes !== undefined) {
    return `Your plan uploads files up to ${formatBytes(d.max_bytes)}.`
  }
  if (err.code === 'seat_limit_reached' || err.code === 'seat_limit') {
    return 'Every seat on your plan is taken.'
  }
  return null
}

/** The message for any error, with what to do next when a plan limit was hit. */
export function errorWithPlanHint(err: unknown, canManageBilling: boolean): string {
  const sentence = limitSentence(err)
  if (!sentence) return messageOf(err)
  return `${sentence} ${canManageBilling ? 'Choose a bigger plan on the Plan page.' : 'Ask a company admin about a bigger plan.'}`
}
