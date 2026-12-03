// One video.uploaded message: parse it, process it, or dead-letter it if it cannot be parsed.
// Kept apart from index.ts so it can be tested without Kafka.
import { envelope, uploadedEvent } from './events'
import { handleUploaded, type JobDeps, type JobOutcome } from './job'
import { requestIdFrom } from './headers'
import { jobs } from './metrics'

export interface IncomingMessage {
  key?: Buffer | string | null
  value?: Buffer | null
  headers?: Record<string, unknown>
}

export async function handleMessage(
  message: IncomingMessage,
  deps: JobDeps,
  signal: AbortSignal,
): Promise<JobOutcome | 'malformed'> {
  const requestId = requestIdFrom(message.headers)
  const raw = message.value?.toString('utf8') ?? ''
  let parsed
  try {
    parsed = uploadedEvent.parse(JSON.parse(raw))
  } catch (err) {
    // The same bytes will never parse: dead-letter them once instead of retrying forever.
    deps.log.error('malformed video.uploaded event', { error: err, request_id: requestId ?? undefined })
    await deps.publish({
      topic: 'video.dlq',
      key: message.key?.toString() ?? 'unknown',
      event: envelope('video.dlq', 0, { original: raw.slice(0, 10_000), reason: 'malformed_event' }),
      requestId,
    })
    jobs.inc({ outcome: 'malformed' })
    return 'malformed'
  }
  // Every line about this job carries the request that started it, the video and the event.
  const log = deps.log.child({ request_id: requestId ?? undefined, video_id: parsed.data.video_id, event_id: parsed.id })
  log.info('processing video', { company_id: parsed.company_id })
  // Throws only when shutting down: the offset is then not committed and the event is delivered
  // again to the next worker, which resumes thanks to idempotent output.
  const outcome = await handleUploaded(parsed, { ...deps, log }, signal, requestId)
  log.info('video done', { outcome })
  return outcome
}
