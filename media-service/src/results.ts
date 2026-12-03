// Applies processor results to videos (ADR 0004). Each event is applied at most once
// (processed_events), only to a video of the company named in the envelope, and never moves a
// video backwards (a late "processing" cannot undo "ready").
import type { Logger } from 'pino'
import type { Db } from './db.js'
import type { ProcessorEvent } from './events.js'
import { processorEvents, videoReadySeconds } from './pipeline-metrics.js'
import { Prisma, type VideoStatus } from './generated/prisma/client.js'
import { hlsPrefixFor, rawKeyFor, type Storage } from './storage.js'

export type Outcome = 'applied' | 'duplicate' | 'stale' | 'orphan' | 'rejected'

const ACTIVE: VideoStatus[] = ['uploaded', 'processing']

export async function applyProcessorEvent(
  db: Db,
  storage: Storage,
  event: ProcessorEvent,
  parentLog: Logger,
  requestId: string | null = null,
): Promise<Outcome> {
  const companyId = event.company_id
  const videoId = event.data.video_id
  const where = { id: videoId, companyId }
  // Every line about this event carries the request that started the work (F11).
  const log = parentLog.child({ request_id: requestId ?? undefined, video_id: videoId, event_id: event.id })
  let uploadedAt: Date | null = null

  if (event.type === 'video.ready') {
    // Every key must live under the video's own prefix; anything else would let one event point
    // a video at another company's files.
    const prefix = hlsPrefixFor(companyId, videoId)
    const keys = [event.data.hls_playlist_key, event.data.poster_key, event.data.thumbnail_key]
    const outside = keys.filter((key): key is string => key !== undefined && !key.startsWith(prefix))
    if (outside.length > 0) {
      log.error({ keys: outside }, 'storage key outside the video prefix')
      processorEvents.inc({ type: event.type, outcome: 'rejected' })
      return 'rejected'
    }
  }

  const outcome = await db.$transaction(async (tx): Promise<Outcome> => {
    const inserted = await tx.$executeRaw`
      INSERT INTO processed_events (event_id, type) VALUES (${event.id}::uuid, ${event.type})
      ON CONFLICT (event_id) DO NOTHING`
    if (inserted === 0) return 'duplicate'

    const video = await tx.video.findFirst({ where, select: { id: true, uploadedAt: true } })
    if (!video) {
      // Deleted while processing: remove what the processor just wrote. Inside the transaction,
      // so if storage fails the event is not marked processed and is retried.
      if (event.type === 'video.ready') {
        await storage.deleteVideoObjects(rawKeyFor(companyId, videoId), hlsPrefixFor(companyId, videoId))
      }
      return 'orphan'
    }

    let count: number
    switch (event.type) {
      case 'video.processing':
        ;({ count } = await tx.video.updateMany({ where: { ...where, status: 'uploaded' }, data: { status: 'processing' } }))
        break
      case 'video.ready':
        ;({ count } = await tx.video.updateMany({
          where: { ...where, status: { in: ACTIVE } },
          data: {
            status: 'ready',
            hlsPlaylistKey: event.data.hls_playlist_key,
            posterKey: event.data.poster_key ?? null,
            thumbnailKey: event.data.thumbnail_key ?? null,
            renditions: event.data.renditions ?? Prisma.DbNull,
            durationSeconds: Math.round(event.data.duration_seconds),
            failureReason: null,
          },
        }))
        if (count === 1) {
          uploadedAt = video.uploadedAt
          // Processing minutes for the plan's monthly limit (ADR 0010). Once per video: this runs
          // in the same transaction as the processed_events insert. Failed videos are not counted.
          const seconds = Math.max(0, Math.round(event.data.duration_seconds))
          await tx.$executeRaw`
            INSERT INTO usage_months (company_id, month, transcode_seconds)
            VALUES (${companyId}, date_trunc('month', ${event.occurred_at}::timestamptz AT TIME ZONE 'UTC')::date, ${seconds})
            ON CONFLICT (company_id, month)
            DO UPDATE SET transcode_seconds = usage_months.transcode_seconds + EXCLUDED.transcode_seconds`
        }
        break
      case 'video.failed':
        ;({ count } = await tx.video.updateMany({
          where: { ...where, status: { in: ACTIVE } },
          data: { status: 'failed', failureReason: event.data.reason.slice(0, 1000) },
        }))
        break
    }
    return count === 1 ? 'applied' : 'stale'
  })

  processorEvents.inc({ type: event.type, outcome })
  if (uploadedAt !== null) videoReadySeconds.observe(Math.max(0, (Date.now() - (uploadedAt as Date).getTime()) / 1000))
  log.info({ type: event.type, company_id: companyId, outcome }, 'processor event')
  return outcome
}
