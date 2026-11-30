// Processing one video.uploaded event. At least once: a redelivered event finds the finished
// rendition and only republishes the result. Permanent problems (not a video, too long, upload
// gone) fail at once; anything else is retried with backoff, then dead-lettered.
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Config } from './config'
import { envelope, type Publish, type UploadedEvent } from './events'
import type { Logger } from './log'
import { AbortedError, PermanentError, ProcessError, type ProbeResult } from './media'
import type { ProcessorStorage, Rendition } from './storage'

export interface MediaTools {
  probe(file: string, signal: AbortSignal): Promise<ProbeResult>
  transcode(input: string, outputDir: string, signal: AbortSignal): Promise<void>
}

export interface JobDeps {
  config: Pick<Config, 'MAX_ATTEMPTS' | 'RETRY_BASE_DELAY_MS' | 'TEMP_DIR'>
  storage: ProcessorStorage
  media: MediaTools
  publish: Publish
  log: Logger
}

export type JobOutcome = 'ready' | 'failed' | 'dead_lettered'

/** Output size of the single rendition: at most 720 lines, never upscaled, even dimensions. */
export function outputSize(width: number, height: number): { width: number; height: number } {
  const outHeight = Math.floor(Math.min(720, height) / 2) * 2
  const outWidth = Math.round((width * outHeight) / height / 2) * 2
  return { width: outWidth, height: outHeight }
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
  const { video_id: videoId, raw_key: rawKey, hls_prefix: hlsPrefix } = event.data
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

    await deps.storage.download(rawKey, input)
    const probed = await deps.media.probe(input, signal)
    const started = Date.now()
    await deps.media.transcode(input, output, signal)
    deps.log.info('transcoded', {
      video_id: videoId,
      duration_seconds: probed.durationSeconds,
      transcode_ms: Date.now() - started,
      ms_per_video_minute: Math.round((Date.now() - started) / (probed.durationSeconds / 60)),
    })
    return await deps.storage.uploadRendition(output, hlsPrefix, {
      durationSeconds: probed.durationSeconds,
      ...outputSize(probed.width, probed.height),
    })
  } finally {
    // Every path, including errors and shutdown: nothing is left on the worker's disk.
    await rm(workDir, { recursive: true, force: true })
  }
}

function describe(err: unknown): string {
  if (err instanceof ProcessError) return `${err.message}: ${err.stderrTail.trim().split('\n').slice(-3).join(' | ')}`
  return err instanceof Error ? err.message : String(err)
}

export async function handleUploaded(event: UploadedEvent, deps: JobDeps, signal: AbortSignal): Promise<JobOutcome> {
  const { video_id: videoId } = event.data
  const company = event.company_id
  const send = (type: string, data: object) => deps.publish({ topic: type, key: videoId, event: envelope(type, company, data) })
  const max = deps.config.MAX_ATTEMPTS

  for (let attempt = 1; ; attempt++) {
    if (signal.aborted) throw new AbortedError()
    try {
      await send('video.processing', { video_id: videoId, attempt })
      const rendition = await processOnce(event, deps, signal)
      await send('video.ready', {
        video_id: videoId,
        hls_playlist_key: rendition.playlistKey,
        duration_seconds: rendition.durationSeconds,
        width: rendition.width,
        height: rendition.height,
      })
      return 'ready'
    } catch (err) {
      if (err instanceof AbortedError || signal.aborted) throw new AbortedError()
      if (err instanceof PermanentError) {
        deps.log.warn('video cannot be processed', { video_id: videoId, code: err.code, reason: err.message })
        await send('video.failed', { video_id: videoId, code: err.code, reason: err.message })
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
        return 'dead_lettered'
      }
      const delay = backoffMs(attempt, deps.config.RETRY_BASE_DELAY_MS)
      deps.log.warn('attempt failed, retrying', { video_id: videoId, attempt, retry_in_ms: delay, error })
      await sleep(delay, signal)
    }
  }
}
