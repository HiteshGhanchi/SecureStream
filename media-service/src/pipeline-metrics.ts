// Pipeline metrics, reported by media-worker (F11, ADR 0011): the outbox backlog and the videos
// waiting for the processor (from the database, the source of truth), Kafka consumer lag (from the
// broker), what happened to each processor event, and how long an upload takes to become playable.
// Gauges are computed when Prometheus scrapes and cached for 10 seconds. If the database or the
// broker does not answer, they show no value rather than a stale one: labelled series disappear, the
// others are NaN. securestream_monitor_errors_total counts the failure once, and the alert
// PipelineMonitorFailing fires on it (OutboxStuck and TranscodeBacklog cannot fire meanwhile).
import { Counter, Gauge, Histogram } from '@prometheus-io/client'
import type { Logger } from 'pino'
import type { Db } from './db.js'
import { CONSUMED_TOPICS } from './events.js'
import { registry } from './metrics.js'

const CACHE_MS = 10_000
const KAFKA_TIMEOUT_MS = 3_000

export const outboxPublished = new Counter({
  name: 'securestream_outbox_published_total',
  help: 'Outbox events published to Kafka, by event type.',
  labelNames: ['type'] as const,
  registers: [registry],
})
export const relayFailures = new Counter({
  name: 'securestream_outbox_relay_failures_total',
  help: 'Outbox relay batches that failed and will be retried.',
  registers: [registry],
})
export const processorEvents = new Counter({
  name: 'securestream_processor_events_total',
  help: 'Processor result events consumed, by type and outcome.',
  labelNames: ['type', 'outcome'] as const,
  registers: [registry],
})
export const videoReadySeconds = new Histogram({
  name: 'securestream_video_ready_seconds',
  help: 'From upload complete to playable: queue, transcode and publish, end to end.',
  buckets: [10, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200],
  registers: [registry],
})
const monitorErrors = new Counter({
  name: 'securestream_monitor_errors_total',
  help: 'Failures while computing pipeline gauges, by source.',
  labelNames: ['source'] as const,
  registers: [registry],
})

/** Lag per consumer group: the topics each group reads. */
export function lagGroups(processorGroup: string): Record<string, readonly string[]> {
  return { [processorGroup]: ['video.uploaded'], 'media-service': CONSUMED_TOPICS }
}

export interface Watermark {
  partition: number
  high: string
  low: string
}

/**
 * Messages not yet consumed: the sum over partitions of (high watermark - committed offset).
 * A partition with no committed offset (-1) counts from its low watermark.
 */
export function consumerLag(committed: { partition: number; offset: string }[], watermarks: Watermark[]): number {
  const offsets = new Map(committed.map((c) => [c.partition, Number(c.offset)]))
  let lag = 0
  for (const w of watermarks) {
    const high = Number(w.high)
    const committedOffset = offsets.get(w.partition) ?? -1
    const from = committedOffset < 0 ? Number(w.low) : committedOffset
    lag += Math.max(0, high - from)
  }
  return lag
}

export interface LagAdmin {
  fetchOffsets(options: {
    groupId: string
    topics: string[]
    timeout?: number
  }): Promise<{ topic: string; partitions: { partition: number; offset: string }[] }[]>
  fetchTopicOffsets(topic: string, options?: { timeout?: number }): Promise<Watermark[]>
}

/**
 * Caches a successful result for CACHE_MS; concurrent callers share one load. A failure is reported
 * once to `onError` and rethrown to every caller waiting on that load.
 */
function cached<T>(load: () => Promise<T>, onError: () => void): () => Promise<T> {
  let at = 0
  let value: T | undefined
  let pending: Promise<T> | undefined
  return () => {
    if (value !== undefined && Date.now() - at < CACHE_MS) return Promise.resolve(value)
    pending ??= load()
      .then((v) => {
        value = v
        at = Date.now()
        return v
      })
      .catch((err: unknown) => {
        value = undefined
        onError()
        throw err
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }
}

export function registerPipelineGauges(
  db: Db,
  admin: LagAdmin | undefined,
  log: Logger,
  processorGroup = 'video-processor',
): void {
  const backlog = cached(async () => {
    const [row] = await db.$queryRaw<{ unpublished: bigint; oldest: Date | null }[]>`
      SELECT count(*) AS unpublished, min(occurred_at) AS oldest FROM outbox WHERE published_at IS NULL`
    const videos = await db.$queryRaw<{ status: string; n: bigint }[]>`
      SELECT status::text AS status, count(*) AS n FROM videos
      WHERE status IN ('uploaded', 'processing') GROUP BY status`
    return { unpublished: Number(row?.unpublished ?? 0), oldest: row?.oldest ?? null, videos }
  }, () => {
    monitorErrors.inc({ source: 'db' })
  })

  // One failure is counted and logged once (in `cached`), however many gauges read it.
  const readBacklog = () => backlog().catch((err: unknown) => {
    log.warn({ err }, 'pipeline gauges: database query failed')
    return undefined
  })

  new Gauge({
    name: 'securestream_outbox_unpublished',
    help: 'Outbox events not yet published to Kafka.',
    registers: [registry],
    async collect() {
      const b = await readBacklog()
      this.set(b ? b.unpublished : NaN)
    },
  })
  new Gauge({
    name: 'securestream_outbox_oldest_unpublished_age_seconds',
    help: 'Age of the oldest unpublished outbox event; 0 when there is none.',
    registers: [registry],
    async collect() {
      const b = await readBacklog()
      if (!b) return this.set(NaN)
      this.set(b.oldest ? Math.max(0, (Date.now() - b.oldest.getTime()) / 1000) : 0)
    },
  })
  new Gauge({
    name: 'securestream_videos',
    help: 'Videos waiting for or in processing, by status (the transcode queue).',
    labelNames: ['status'] as const,
    registers: [registry],
    async collect() {
      const b = await readBacklog()
      if (!b) return this.reset()
      for (const status of ['uploaded', 'processing']) {
        this.set({ status }, Number(b.videos.find((v) => v.status === status)?.n ?? 0))
      }
    },
  })

  if (!admin) return
  const lag = cached(async () => {
    const result: { group: string; topic: string; lag: number }[] = []
    for (const [group, topics] of Object.entries(lagGroups(processorGroup))) {
      const committed = await admin.fetchOffsets({ groupId: group, topics: [...topics], timeout: KAFKA_TIMEOUT_MS })
      for (const topic of topics) {
        const watermarks = await admin.fetchTopicOffsets(topic, { timeout: KAFKA_TIMEOUT_MS })
        const partitions = committed.find((c) => c.topic === topic)?.partitions ?? []
        result.push({ group, topic, lag: consumerLag(partitions, watermarks) })
      }
    }
    return result
  }, () => {
    monitorErrors.inc({ source: 'kafka' })
  })
  const readLag = () => lag().catch((err: unknown) => {
    log.warn({ err }, 'pipeline gauges: consumer lag unavailable')
    return undefined
  })
  new Gauge({
    name: 'securestream_kafka_consumer_lag',
    help: 'Messages not yet consumed, by consumer group and topic.',
    labelNames: ['group', 'topic'] as const,
    registers: [registry],
    async collect() {
      const rows = await readLag()
      if (!rows) return this.reset()
      for (const row of rows) this.set({ group: row.group, topic: row.topic }, row.lag)
    },
  })
}
