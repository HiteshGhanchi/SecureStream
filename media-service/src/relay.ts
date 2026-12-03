// Outbox relay (ADR 0004): publishes outbox rows to Kafka, at least once, in order per video.
import type { Logger } from 'pino'
import type { Db } from './db.js'
import { envelopeFromOutbox } from './events.js'
import { outboxPublished, relayFailures } from './pipeline-metrics.js'

/** Video events go to the topic named by their type; every playback event to playback.events. */
export const topicFor = (type: string) => (type.startsWith('playback.') ? 'playback.events' : type)

export interface OutgoingMessage {
  topic: string
  key: string
  value: string
  headers: Record<string, string>
}

export interface Publisher {
  /** Resolves once the broker has acknowledged every message (acks=all). */
  publish(messages: OutgoingMessage[]): Promise<void>
}

/**
 * Publish one batch of unpublished rows and mark them published, in one transaction.
 *
 * Rows are claimed with FOR UPDATE SKIP LOCKED, so a second relay never sends the same rows at the
 * same time. If publishing fails the transaction rolls back and the rows are sent again later;
 * if the commit fails after publishing, they are sent twice. Consumers deduplicate by event id.
 * Returns how many rows were published.
 */
export async function relayBatch(db: Db, publisher: Publisher, batchSize: number): Promise<number> {
  const published = await db.$transaction(
    async (tx) => {
      const claimed = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM outbox
        WHERE published_at IS NULL
        ORDER BY occurred_at, id
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED`
      if (claimed.length === 0) return []

      const ids = claimed.map((row) => row.id)
      const rows = await tx.outboxEvent.findMany({ where: { id: { in: ids } }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] })
      await publisher.publish(
        rows.map((row) => ({
          topic: topicFor(row.type),
          key: row.key,
          value: JSON.stringify(envelopeFromOutbox(row)),
          headers: {
            'event-id': row.id,
            'event-type': row.type,
            'event-version': String(row.version),
            // The request that caused the event, so the processor's logs carry it too (F11).
            ...(row.requestId ? { 'request-id': row.requestId } : {}),
          },
        })),
      )
      await tx.outboxEvent.updateMany({ where: { id: { in: ids } }, data: { publishedAt: new Date() } })
      return rows.map((row) => row.type)
    },
    // Publishing waits for the broker's acknowledgement; allow for a slow broker.
    { timeout: 30_000, maxWait: 5_000 },
  )
  // Counted once committed: a failed commit means the rows are sent again.
  for (const type of published) outboxPublished.inc({ type })
  return published.length
}

/** Delete published outbox rows and processed event ids older than the retention period. */
export async function pruneEvents(db: Db, retentionDays: number): Promise<{ outbox: number; processed: number }> {
  const before = new Date(Date.now() - retentionDays * 86_400_000)
  const outbox = await db.outboxEvent.deleteMany({ where: { publishedAt: { lt: before } } })
  const processed = await db.processedEvent.deleteMany({ where: { processedAt: { lt: before } } })
  return { outbox: outbox.count, processed: processed.count }
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}

export interface RelayOptions {
  db: Db
  publisher: Publisher
  batchSize: number
  pollIntervalMs: number
  signal: AbortSignal
  log: Logger
}

/** Relay until the signal aborts. Polls when idle, drains when busy, backs off on errors. */
export async function runRelay({ db, publisher, batchSize, pollIntervalMs, signal, log }: RelayOptions): Promise<void> {
  let failures = 0
  while (!signal.aborted) {
    try {
      const published = await relayBatch(db, publisher, batchSize)
      if (published > 0) log.debug({ published }, 'outbox batch published')
      failures = 0
      if (published < batchSize) await sleep(pollIntervalMs, signal)
    } catch (err) {
      failures += 1
      relayFailures.inc()
      const delay = Math.min(30_000, pollIntervalMs * 2 ** failures)
      log.error({ err, failures, retry_in_ms: delay }, 'outbox relay failed')
      await sleep(delay, signal)
    }
  }
}
