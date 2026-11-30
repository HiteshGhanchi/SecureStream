// video-processor: consumes video.uploaded, writes HLS renditions to storage, publishes the
// result. Never touches a database (ADR 0004).
import 'dotenv/config'
import { loadConfig } from './config'
import { envelope, uploadedEvent } from './events'
import { handleUploaded } from './job'
import { createConsumer, createKafka, createPublisher } from './kafka'
import { createLogger } from './log'
import { AbortedError, probe, transcode, type ProbeResult } from './media'
import { createS3Storage } from './storage'

// Fails fast, naming every missing variable, before connecting to anything.
const config = loadConfig()
const log = createLogger(config.LOG_LEVEL)
const stop = new AbortController()

async function main(): Promise<void> {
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
      const raw = message.value?.toString('utf8') ?? ''
      let parsed
      try {
        parsed = uploadedEvent.parse(JSON.parse(raw))
      } catch (err) {
        // The same bytes will never parse: dead-letter them once instead of retrying forever.
        log.error('malformed video.uploaded event', { error: err })
        await publisher.publish({
          topic: 'video.dlq',
          key: message.key?.toString() ?? 'unknown',
          event: envelope('video.dlq', 0, { original: raw.slice(0, 10_000), reason: 'malformed_event' }),
        })
        return
      }
      log.info('processing video', { video_id: parsed.data.video_id, company_id: parsed.company_id, event_id: parsed.id })
      // Throws only when shutting down: the offset is then not committed and the event is
      // delivered again to the next worker, which resumes thanks to idempotent output.
      const outcome = await handleUploaded(parsed, deps, stop.signal)
      log.info('video done', { video_id: parsed.data.video_id, outcome })
    },
  })
  log.info('video processor started', { group_id: config.KAFKA_GROUP_ID })

  await new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }))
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
