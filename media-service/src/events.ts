// Event contracts between media-service and video-processor (ADR 0004). Every message is an
// envelope {id, type, version, company_id, occurred_at, data}, keyed by video id, on the topic
// named after its type.
import { z } from 'zod'
import type { OutboxEvent } from './generated/prisma/client.js'

export interface Envelope<T = unknown> {
  id: string
  type: string
  version: number
  company_id: number
  occurred_at: string
  data: T
}

export function envelopeFromOutbox(row: OutboxEvent): Envelope {
  return {
    id: row.id,
    type: row.type,
    version: row.version,
    company_id: row.companyId,
    occurred_at: row.occurredAt.toISOString(),
    data: row.data,
  }
}

// Topics media-service publishes to (from its outbox) and consumes from (processor results).
export const PUBLISHED_TYPES = ['video.uploaded', 'video.deleted'] as const
export const CONSUMED_TOPICS = ['video.processing', 'video.ready', 'video.failed'] as const

const base = {
  id: z.uuid(),
  company_id: z.number().int().positive(),
  occurred_at: z.string(),
}

export const processorEvent = z.discriminatedUnion('type', [
  z.object({
    ...base,
    type: z.literal('video.processing'),
    version: z.literal(1),
    data: z.object({ video_id: z.uuid(), attempt: z.number().int().positive() }),
  }),
  z.object({
    ...base,
    type: z.literal('video.ready'),
    version: z.literal(1),
    data: z.object({
      video_id: z.uuid(),
      hls_playlist_key: z.string().min(1).max(512),
      duration_seconds: z.number().nonnegative(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      // Added in F6 (optional, so the event stays version 1).
      poster_key: z.string().min(1).max(512).optional(),
      thumbnail_key: z.string().min(1).max(512).optional(),
      renditions: z
        .array(
          z.object({
            name: z.string().max(20),
            width: z.number().int().positive(),
            height: z.number().int().positive(),
            bandwidth: z.number().int().positive(),
          }),
        )
        .max(10)
        .optional(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal('video.failed'),
    version: z.literal(1),
    data: z.object({ video_id: z.uuid(), code: z.string().max(100), reason: z.string().max(1000) }),
  }),
])

export type ProcessorEvent = z.infer<typeof processorEvent>
