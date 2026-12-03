// media-service worker: publishes the outbox to Kafka and applies the processor's results.
// Runs as its own process (compose service media-worker) from the same image as the API.
import 'dotenv/config'
import { loadWorkerConfig } from './config.js'
import { createDb } from './db.js'
import { CONSUMED_TOPICS, processorEvent } from './events.js'
import { createKafka, createPublisher, requestIdFrom, runConsumer } from './kafka.js'
import { createLogger } from './log.js'
import { startMetricsServer } from './metrics.js'
import { processorEvents, registerPipelineGauges } from './pipeline-metrics.js'
import { pruneEvents, runRelay } from './relay.js'
import { applyProcessorEvent } from './results.js'
import { createS3Storage } from './storage.js'

const config = loadWorkerConfig()
const log = createLogger('media-worker', config.LOG_LEVEL)
const db = createDb(config.DATABASE_URL)
const storage = createS3Storage(config)
const kafka = createKafka(config.KAFKA_BROKERS, config.KAFKA_CLIENT_ID)
const stop = new AbortController()
// /ready on the metrics port: true once the producer and the consumer are connected.
let ready = false
const metricsServer = config.METRICS_PORT ? startMetricsServer(config.METRICS_PORT, () => ready) : undefined

async function main(): Promise<void> {
  const publisher = await createPublisher(kafka)
  const consumer = await runConsumer(
    kafka,
    'media-service',
    CONSUMED_TOPICS,
    async ({ topic, value, headers }) => {
      const requestId = requestIdFrom(headers)
      let parsed
      try {
        parsed = processorEvent.parse(JSON.parse(value ?? ''))
      } catch (err) {
        // Not retryable: the same bytes will never parse. Logged, then skipped.
        processorEvents.inc({ type: topic, outcome: 'malformed' })
        log.error({ err, topic, request_id: requestId ?? undefined }, 'malformed processor event skipped')
        return
      }
      // Database or storage errors throw, so the message is delivered again.
      await applyProcessorEvent(db, storage, parsed, log, requestId)
    },
    log,
  )
  // Pipeline gauges, including Kafka consumer lag, only when metrics are served.
  const admin = config.METRICS_PORT ? kafka.admin() : undefined
  if (admin) {
    await admin.connect()
    registerPipelineGauges(db, admin, log, config.PROCESSOR_GROUP_ID)
  }
  ready = true

  const prune = setInterval(() => {
    pruneEvents(db, config.EVENT_RETENTION_DAYS)
      .then((deleted) => log.info(deleted, 'old events pruned'))
      .catch((err) => log.error({ err }, 'pruning events failed'))
  }, 3_600_000)

  log.info('media worker started')
  await runRelay({
    db,
    publisher,
    batchSize: config.RELAY_BATCH_SIZE,
    pollIntervalMs: config.RELAY_POLL_INTERVAL_MS,
    signal: stop.signal,
    log,
  })

  clearInterval(prune)
  ready = false
  metricsServer?.close()
  await admin?.disconnect()
  await consumer.disconnect()
  await publisher.disconnect()
  await db.$disconnect()
  log.info('media worker stopped')
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info({ signal }, 'shutting down')
    stop.abort()
    setTimeout(() => process.exit(1), 15_000).unref()
  })
}

main().catch((err) => {
  log.fatal({ err }, 'media worker crashed')
  process.exit(1)
})
