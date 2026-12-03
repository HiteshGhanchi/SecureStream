// video-processor: consumes video.uploaded, writes HLS renditions to storage, publishes the
// result. Never touches a database (ADR 0004).
import 'dotenv/config'
import { loadConfig } from './config'
import { handleMessage } from './consume'
import { clearTempDir } from './job'
import { createConsumer, createKafka, createPublisher } from './kafka'
import { createLogger } from './log'
import { AbortedError, probe, transcode, type ProbeResult } from './media'
import { startMetricsServer } from './metrics'
import { createS3Storage } from './storage'

// Fails fast, naming every missing variable, before connecting to anything.
const config = loadConfig()
const log = createLogger(config.LOG_LEVEL)
const stop = new AbortController()
// /ready on the metrics port: true once the consumer is subscribed and running.
let ready = false
const metricsServer = config.METRICS_PORT ? startMetricsServer(config.METRICS_PORT, () => ready) : undefined

async function main(): Promise<void> {
  const leftovers = await clearTempDir(config.TEMP_DIR)
  if (leftovers > 0) log.warn('removed work directories left by an earlier run', { count: leftovers })
  const kafka = createKafka(config)
  const publisher = await createPublisher(kafka)
  const consumer = createConsumer(kafka, config)
  const deps = {
    config,
    storage: createS3Storage(config),
    publish: publisher.publish,
    log,
    media: {
      probe: (file: string, signal: AbortSignal) => probe(config.FFPROBE_PATH, file, config.MAX_DURATION_SECONDS, signal),
      transcode: (input: string, output: string, probed: ProbeResult, signal: AbortSignal) =>
        transcode(
          config.FFMPEG_PATH,
          input,
          output,
          probed,
          {
            segmentSeconds: config.SEGMENT_SECONDS,
            threads: config.FFMPEG_THREADS,
            timeoutMs: config.TRANSCODE_TIMEOUT_SECONDS * 1000,
          },
          signal,
        ),
    },
  }

  await consumer.connect()
  await consumer.subscribe({ topics: ['video.uploaded'] })
  await consumer.run({
    eachMessage: async ({ message }) => {
      await handleMessage(message, deps, stop.signal)
    },
  })
  ready = true
  log.info('video processor started', { group_id: config.KAFKA_GROUP_ID })

  await new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }))
  ready = false
  metricsServer?.close()
  await consumer.disconnect().catch((err) => log.warn('consumer disconnect failed', { error: err }))
  await publisher.disconnect().catch((err) => log.warn('producer disconnect failed', { error: err }))
  log.info('video processor stopped')
  process.exit(0)
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info('shutting down: cancelling current job', { signal })
    stop.abort()
    setTimeout(() => process.exit(1), 20_000).unref()
  })
}

process.on('unhandledRejection', (err) => {
  if (err instanceof AbortedError) return
  log.error('unhandled rejection', { error: err })
})

main().catch((err) => {
  log.error('video processor crashed', { error: err })
  process.exit(1)
})
