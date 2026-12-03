// Processing one video.uploaded event. At least once: a redelivered event finds the finished
// rendition and only republishes the result. Permanent problems (not a video, too long, upload
// gone) fail at once; anything else is retried with backoff, then dead-lettered.
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Config } from './config'
import { envelope, type Publish, type UploadedEvent } from './events'
import type { Logger } from './log'
import { failures, inProgress, jobs, realtimeFactor, retries, timed } from './metrics'
import { AbortedError, MASTER_PLAYLIST, parseMasterPlaylist, PermanentError, ProcessError, type ProbeResult, type Variant } from './media'
import type { Manifest, ProcessorStorage, Rendition } from './storage'

export interface MediaTools {
  probe(file: string, signal: AbortSignal): Promise<ProbeResult>
  /** Writes every rendition, the master playlist, the poster and the thumbnail; returns the ladder used. */
  transcode(input: string, outputDir: string, probed: ProbeResult, signal: AbortSignal): Promise<Variant[]>
}

export interface JobDeps {
  config: Pick<Config, 'MAX_ATTEMPTS' | 'RETRY_BASE_DELAY_MS' | 'TEMP_DIR'>
  storage: ProcessorStorage
  media: MediaTools
  publish: Publish
  log: Logger
}

export type JobOutcome = 'ready' | 'failed' | 'dead_lettered'

/** Joins the ladder that was requested with what the master playlist advertises for it. */
export async function buildManifest(outputDir: string, variants: Variant[], durationSeconds: number): Promise<Manifest> {
  const advertised = parseMasterPlaylist(await readFile(path.join(outputDir, MASTER_PLAYLIST), 'utf8'))
  const renditions = variants.map((variant) => {
    const entry = advertised.find((stream) => stream.uri === `${variant.name}/index.m3u8`)
    if (!entry) throw new Error(`Master playlist has no entry for ${variant.name}`)
    return { name: variant.name, width: entry.width, height: entry.height, bandwidth: entry.bandwidth }
  })
  return { durationSeconds, renditions }
}

export function backoffMs(attempt: number, baseMs: number): number {
  const exponential = baseMs * 2 ** (attempt - 1)
  return Math.round(exponential / 2 + Math.random() * (exponential / 2))
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AbortedError())
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AbortedError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function processOnce(event: UploadedEvent, deps: JobDeps, signal: AbortSignal): Promise<Rendition> {
  const { video_id: videoId, raw_key: rawKey, hls_prefix: hlsPrefix, size_bytes: sizeBytes } = event.data
  const existing = await deps.storage.findRendition(hlsPrefix)
  if (existing) {
    deps.log.info('rendition already complete, republishing result', { video_id: videoId })
    return existing
  }

  await mkdir(deps.config.TEMP_DIR, { recursive: true })
  const workDir = await mkdtemp(path.join(deps.config.TEMP_DIR, `${videoId}-`))
  try {
    const input = path.join(workDir, 'source')
    const output = path.join(workDir, 'hls')
    await mkdir(output)

    await timed('download', () => deps.storage.download(rawKey, input, sizeBytes))
    const probed = await timed('probe', () => deps.media.probe(input, signal))
    const started = Date.now()
    const variants = await timed('transcode', () => deps.media.transcode(input, output, probed, signal))
    const elapsed = Date.now() - started
    realtimeFactor.observe(elapsed / 1000 / probed.durationSeconds)
    deps.log.info('transcoded', {
      video_id: videoId,
      duration_seconds: probed.durationSeconds,
      source: `${probed.width}x${probed.height}`,
      renditions: variants.map((v) => v.name),
      transcode_ms: elapsed,
      ms_per_video_minute: Math.round(elapsed / (probed.durationSeconds / 60)),
    })
    const manifest = await buildManifest(output, variants, probed.durationSeconds)
    return await timed('upload', () => deps.storage.uploadRendition(output, hlsPrefix, manifest))
  } finally {
    // Every path, including errors and shutdown: nothing is left on the worker's disk.
    await rm(workDir, { recursive: true, force: true })
  }
}

function describe(err: unknown): string {
  if (err instanceof ProcessError) return `${err.message}: ${err.stderrTail.trim().split('\n').slice(-3).join(' | ')}`
  return err instanceof Error ? err.message : String(err)
}

/**
 * Process one event. `requestId` (from the event's `request-id` header) is copied onto every event
 * published for it, so one id follows the upload from the HTTP call to the result (F11).
 */
export async function handleUploaded(
  event: UploadedEvent,
  deps: JobDeps,
  signal: AbortSignal,
  requestId: string | null = null,
): Promise<JobOutcome> {
  inProgress.inc()
  try {
    const outcome = await runAttempts(event, deps, signal, requestId)
    jobs.inc({ outcome })
    return outcome
  } finally {
    inProgress.dec()
  }
}

async function runAttempts(
  event: UploadedEvent,
  deps: JobDeps,
  signal: AbortSignal,
  requestId: string | null,
): Promise<JobOutcome> {
  const { video_id: videoId } = event.data
  const company = event.company_id
  const send = (type: string, data: object) =>
    deps.publish({ topic: type, key: videoId, event: envelope(type, company, data), requestId })
  const max = deps.config.MAX_ATTEMPTS

  for (let attempt = 1; ; attempt++) {
    if (signal.aborted) throw new AbortedError()
    try {
      await send('video.processing', { video_id: videoId, attempt })
      const rendition = await processOnce(event, deps, signal)
      const top = rendition.renditions[0]
      await send('video.ready', {
        video_id: videoId,
        hls_playlist_key: rendition.playlistKey,
        poster_key: rendition.posterKey,
        thumbnail_key: rendition.thumbnailKey,
        duration_seconds: rendition.durationSeconds,
        width: top?.width,
        height: top?.height,
        renditions: rendition.renditions,
      })
      return 'ready'
    } catch (err) {
      if (err instanceof AbortedError || signal.aborted) throw new AbortedError()
      if (err instanceof PermanentError) {
        deps.log.warn('video cannot be processed', { video_id: videoId, code: err.code, reason: err.message })
        await send('video.failed', { video_id: videoId, code: err.code, reason: err.message })
        failures.inc({ code: err.code })
        return 'failed'
      }
      const error = describe(err)
      if (attempt >= max) {
        deps.log.error('giving up after retries', { video_id: videoId, attempts: attempt, error })
        await send('video.failed', {
          video_id: videoId,
          code: 'processing_error',
          reason: `Processing failed after ${attempt} attempts`,
        })
        await send('video.dlq', { original: event, reason: 'retries_exhausted', error, attempts: attempt })
        failures.inc({ code: 'processing_error' })
        return 'dead_lettered'
      }
      const delay = backoffMs(attempt, deps.config.RETRY_BASE_DELAY_MS)
      retries.inc()
      deps.log.warn('attempt failed, retrying', { video_id: videoId, attempt, retry_in_ms: delay, error })
      await sleep(delay, signal)
    }
  }
}

/**
 * Removes what earlier runs left in the scratch directory. A job cleans up after itself, but not
 * when the process is killed (SIGKILL, or the memory limit), and the directory is a volume that
 * outlives the container. Call it before consuming: each container runs one consumer, so nothing
 * in it belongs to a running job. The directory itself is kept (it is the volume's mount point).
 */
export async function clearTempDir(dir: string): Promise<number> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return 0
  }
  await Promise.all(entries.map((entry) => rm(path.join(dir, entry), { recursive: true, force: true })))
  return entries.length
}
