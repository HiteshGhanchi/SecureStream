// Event contracts (ADR 0004). Consumes video.uploaded from media-service; publishes
// video.processing, video.ready, video.failed and video.dlq. Envelope:
// {id, type, version, company_id, occurred_at, data}, keyed by video id.
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const uploadedEvent = z.object({
  id: z.uuid(),
  type: z.literal('video.uploaded'),
  version: z.literal(1),
  company_id: z.number().int().positive(),
  occurred_at: z.string(),
  data: z.object({
    video_id: z.uuid(),
    raw_key: z.string().min(1),
    hls_prefix: z.string().min(1).endsWith('/'),
    content_type: z.string(),
    size_bytes: z.number().int().positive(),
    uploader_id: z.number().int(),
  }),
})

export type UploadedEvent = z.infer<typeof uploadedEvent>

export interface Envelope<T = unknown> {
  id: string
  type: string
  version: number
  company_id: number
  occurred_at: string
  data: T
}

export function envelope<T>(type: string, companyId: number, data: T): Envelope<T> {
  return { id: randomUUID(), type, version: 1, company_id: companyId, occurred_at: new Date().toISOString(), data }
}

export interface OutgoingEvent {
  topic: string
  key: string
  event: Envelope
  /** Copied from the triggering event's `request-id` header onto this one (F11). */
  requestId?: string | null
}

export type Publish = (event: OutgoingEvent) => Promise<void>
