import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { OutgoingEvent, UploadedEvent } from '../src/events'
import { backoffMs, clearTempDir, handleUploaded, type JobDeps } from '../src/job'
import { handleMessage } from '../src/consume'
import { requestIdFrom, toKafkaMessage } from '../src/headers'
import { createLogger, silentLogger } from '../src/log'
import { registry, startMetricsServer } from '../src/metrics'
import { AbortedError, PermanentError, ProcessError, selectVariants, type ProbeResult } from '../src/media'
import { listFiles, renditionFromManifest, type Manifest, type ProcessorStorage, type Rendition } from '../src/storage'

const VIDEO = '0190b6a0-0000-7000-8000-000000000001'
const EVENT: UploadedEvent = {
  id: '0190b6a0-0000-7000-8000-0000000000aa',
  type: 'video.uploaded',
  version: 1,
  company_id: 3,
  occurred_at: '2026-11-30T00:00:00Z',
  data: {
    video_id: VIDEO,
    raw_key: `raw/3/${VIDEO}`,
    hls_prefix: `hls/3/${VIDEO}/`,
    content_type: 'video/mp4',
    size_bytes: 1000,
    uploader_id: 7,
  },
}

class FakeStorage implements ProcessorStorage {
  rendition: Rendition | null = null
  downloads = 0
  uploaded: string[] = []
  downloadErrors: Error[] = []
  maxBytes: number[] = []
  async download(_key: string, destination: string, maxBytes: number) {
    this.downloads++
    this.maxBytes.push(maxBytes)
    const error = this.downloadErrors.shift()
    if (error) throw error
    await writeFile(destination, 'video bytes')
  }
  async findRendition() {
    return this.rendition
  }
  async uploadRendition(directory: string, prefix: string, manifest: Manifest) {
    this.uploaded = await listFiles(directory)
    this.rendition = renditionFromManifest(prefix, manifest)
    return this.rendition
  }
}

let storage: FakeStorage
let published: OutgoingEvent[]
let tempDir: string
let probeResult: ProbeResult | Error
let transcodeErrors: Error[]

function deps(overrides: Partial<JobDeps> = {}): JobDeps {
  return {
    config: { MAX_ATTEMPTS: 3, RETRY_BASE_DELAY_MS: 1, TEMP_DIR: tempDir },
    storage,
    log: silentLogger,
    publish: async (event) => {
      published.push(event)
    },
    media: {
      probe: async () => {
        if (probeResult instanceof Error) throw probeResult
        return probeResult
      },
      // Writes what ffmpeg would: a directory per rendition, the master playlist, the images.
      transcode: async (_input, output, probed) => {
        const error = transcodeErrors.shift()
        if (error) throw error
        const variants = selectVariants(probed.width, probed.height)
        const master = ['#EXTM3U']
        for (const v of variants) {
          await mkdir(path.join(output, v.name))
          await writeFile(path.join(output, v.name, 'index.m3u8'), '#EXTM3U')
          await writeFile(path.join(output, v.name, 'seg_00000.ts'), 'ts')
          master.push(`#EXT-X-STREAM-INF:BANDWIDTH=${(v.maxrateKbps + 128) * 1100},RESOLUTION=${v.width}x${v.height}`, `${v.name}/index.m3u8`)
        }
        await writeFile(path.join(output, 'master.m3u8'), master.join('\n'))
        await writeFile(path.join(output, 'poster.jpg'), 'jpg')
        await writeFile(path.join(output, 'thumb.jpg'), 'jpg')
        return variants
      },
    },
    ...overrides,
  }
}

const types = () => published.map((p) => p.event.type)
const signal = () => new AbortController().signal

beforeEach(async () => {
  storage = new FakeStorage()
  published = []
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'processor-test-'))
  probeResult = { durationSeconds: 12.5, width: 1920, height: 1080, hasAudio: true }
  transcodeErrors = []
})

describe('handleUploaded', () => {
  it('announces processing, writes the rendition and publishes ready', async () => {
    expect(await handleUploaded(EVENT, deps(), signal())).toBe('ready')

    expect(types()).toEqual(['video.processing', 'video.ready'])
    expect(published.every((p) => p.key === VIDEO && p.topic === p.event.type && p.event.company_id === 3)).toBe(true)
    expect(published[0]!.event.data).toEqual({ video_id: VIDEO, attempt: 1 })
    expect(published[1]!.event.data).toEqual({
      video_id: VIDEO,
      hls_playlist_key: `hls/3/${VIDEO}/master.m3u8`,
      poster_key: `hls/3/${VIDEO}/poster.jpg`,
      thumbnail_key: `hls/3/${VIDEO}/thumb.jpg`,
      duration_seconds: 12.5,
      width: 1920,
      height: 1080,
      renditions: [
        { name: '1080p', width: 1920, height: 1080, bandwidth: 6740800 },
        { name: '720p', width: 1280, height: 720, bandwidth: 3440800 },
        { name: '360p', width: 640, height: 360, bandwidth: 1130800 },
      ],
    })
    expect(storage.uploaded).toEqual([
      '1080p/index.m3u8', '1080p/seg_00000.ts', '360p/index.m3u8', '360p/seg_00000.ts',
      '720p/index.m3u8', '720p/seg_00000.ts', 'master.m3u8', 'poster.jpg', 'thumb.jpg',
    ])
  })

  it('skips the work for a redelivered event whose rendition is complete', async () => {
    storage.rendition = renditionFromManifest(`hls/3/${VIDEO}/`, {
      durationSeconds: 9,
      renditions: [{ name: '360p', width: 640, height: 360, bandwidth: 1130800 }],
    })
    expect(await handleUploaded(EVENT, deps(), signal())).toBe('ready')
    expect(storage.downloads).toBe(0)
    expect(published[1]!.event.data).toMatchObject({ duration_seconds: 9, width: 640, hls_playlist_key: `hls/3/${VIDEO}/master.m3u8` })
  })

  it('fails at once, without retrying, when the file is not a usable video', async () => {
    probeResult = new PermanentError('invalid_media', 'The file has no video stream')
    expect(await handleUploaded(EVENT, deps(), signal())).toBe('failed')
    expect(types()).toEqual(['video.processing', 'video.failed'])
    expect(published[1]!.event.data).toEqual({ video_id: VIDEO, code: 'invalid_media', reason: 'The file has no video stream' })
    expect(storage.downloads).toBe(1)
    expect(storage.maxBytes).toEqual([1000]) // the size declared at upload
  })

  it('fails at once when the upload no longer exists', async () => {
    storage.downloadErrors = [new PermanentError('source_missing', 'The uploaded file no longer exists')]
    expect(await handleUploaded(EVENT, deps(), signal())).toBe('failed')
    expect(published[1]!.event.data).toMatchObject({ code: 'source_missing' })
  })

  it('retries transient errors and succeeds', async () => {
    storage.downloadErrors = [new Error('connection reset')]
    transcodeErrors = [new ProcessError('ffmpeg exited with code 137', 'Killed')]
    expect(await handleUploaded(EVENT, deps(), signal())).toBe('ready')
    expect(types()).toEqual(['video.processing', 'video.processing', 'video.processing', 'video.ready'])
    expect(published.map((p) => (p.event.data as { attempt?: number }).attempt).filter(Boolean)).toEqual([1, 2, 3])
  })

  it('after the last attempt marks the video failed and dead-letters the event with the reason', async () => {
    storage.downloadErrors = [new Error('a'), new Error('b'), new Error('storage unreachable')]
    expect(await handleUploaded(EVENT, deps(), signal())).toBe('dead_lettered')
    expect(types()).toEqual(['video.processing', 'video.processing', 'video.processing', 'video.failed', 'video.dlq'])
    expect(published[3]!.event.data).toMatchObject({ code: 'processing_error' })
    expect(published[4]!.event.data).toEqual({
      original: EVENT,
      reason: 'retries_exhausted',
      error: 'storage unreachable',
      attempts: 3,
    })
  })

  it('leaves nothing in the temp directory, whatever the outcome', async () => {
    await handleUploaded(EVENT, deps(), signal())
    probeResult = new PermanentError('invalid_media', 'x')
    storage.rendition = null
    await handleUploaded(EVENT, deps(), signal())
    storage.downloadErrors = [new Error('a'), new Error('b'), new Error('c')]
    await handleUploaded(EVENT, deps(), signal())
    expect(await readdir(tempDir)).toEqual([])
  })

  it('on shutdown stops without publishing a failure, so the event is redelivered', async () => {
    const controller = new AbortController()
    const slow = deps({
      media: {
        probe: async () => ({ durationSeconds: 1, width: 10, height: 10, hasAudio: false }),
        transcode: async (_i, _o, _p, s) =>
          new Promise((_resolve, reject) => s.addEventListener('abort', () => reject(new AbortedError()))),
      },
    })
    const pending = handleUploaded(EVENT, slow, controller.signal)
    setTimeout(() => controller.abort(), 50)
    await expect(pending).rejects.toBeInstanceOf(AbortedError)
    expect(types()).toEqual(['video.processing'])
    expect(await readdir(tempDir)).toEqual([])
  })
})

describe('helpers', () => {
  it('backoff grows exponentially with jitter', () => {
    for (let i = 0; i < 20; i++) {
      expect(backoffMs(1, 1000)).toBeGreaterThanOrEqual(500)
      expect(backoffMs(1, 1000)).toBeLessThanOrEqual(1000)
      expect(backoffMs(3, 1000)).toBeGreaterThanOrEqual(2000)
      expect(backoffMs(3, 1000)).toBeLessThanOrEqual(4000)
    }
  })
})

// --- F11: request ids and metrics ---

describe('request ids', () => {
  const message = (headers: Record<string, unknown> = {}, value = JSON.stringify(EVENT)) => ({
    key: Buffer.from(VIDEO),
    value: Buffer.from(value),
    headers,
  })

  it('copies the request-id header onto every event published for the message', async () => {
    expect(await handleMessage(message({ 'request-id': Buffer.from('r-1') }), deps(), signal())).toBe('ready')
    expect(types()).toEqual(['video.processing', 'video.ready'])
    expect(published.every((p) => p.requestId === 'r-1')).toBe(true)
    expect(toKafkaMessage(published[1]!).headers).toMatchObject({ 'request-id': 'r-1', 'event-type': 'video.ready' })
  })

  it('works without the header (events from before F11) and drops an invalid one', async () => {
    await handleMessage(message(), deps(), signal())
    await handleMessage(message({ 'request-id': 'bad id with spaces' }), deps(), signal())
    expect(published.every((p) => p.requestId === null)).toBe(true)
    expect(toKafkaMessage(published[0]!).headers).not.toHaveProperty('request-id')
  })

  it('dead-letters a malformed message with its request id', async () => {
    expect(await handleMessage(message({ 'request-id': 'r-2' }, 'not json'), deps(), signal())).toBe('malformed')
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({ topic: 'video.dlq', requestId: 'r-2' })
  })

  it('logs every line of the job with the request, video and event ids', async () => {
    const lines: Record<string, unknown>[] = []
    const log = createLogger('info', (line) => lines.push(JSON.parse(line)))
    await handleMessage(message({ 'request-id': 'r-3' }), deps({ log }), signal())
    expect(lines.length).toBeGreaterThanOrEqual(3)
    for (const line of lines) {
      expect(line).toMatchObject({ service: 'video-processor', request_id: 'r-3', video_id: VIDEO, event_id: EVENT.id })
    }
  })

  it('reads the header as a Buffer, a string or an array', () => {
    expect(requestIdFrom({ 'request-id': Buffer.from('a.b:c-1') })).toBe('a.b:c-1')
    expect(requestIdFrom({ 'request-id': 'x' })).toBe('x')
    expect(requestIdFrom({ 'request-id': [Buffer.from('y')] })).toBe('y')
    expect(requestIdFrom({})).toBeNull()
    expect(requestIdFrom(undefined)).toBeNull()
  })
})

describe('metrics', () => {
  const value = async (name: string, labels: Record<string, string> = {}) => {
    const metric = (await registry.getMetricsAsJSON()).find((m) => m.name === name)
    const sample = metric?.values.find(
      (v) =>
        (v as { metricName?: string }).metricName === undefined &&
        Object.entries(labels).every(([k, l]) => (v.labels as Record<string, unknown>)[k] === l),
    )
    return sample?.value ?? 0
  }
  const count = async (name: string, labels: Record<string, string>) => {
    const metric = (await registry.getMetricsAsJSON()).find((m) => m.name === name)
    const sample = metric?.values.find(
      (v) =>
        (v as { metricName?: string }).metricName === `${name}_count` &&
        Object.entries(labels).every(([k, l]) => (v.labels as Record<string, unknown>)[k] === l),
    )
    return sample?.value ?? 0
  }

  it('counts outcomes, failure codes, retries and stage timings', async () => {
    const ready = await value('securestream_transcode_jobs_total', { outcome: 'ready' })
    const transcodes = await count('securestream_transcode_stage_seconds', { stage: 'transcode' })
    await handleUploaded(EVENT, deps(), signal())
    expect(await value('securestream_transcode_jobs_total', { outcome: 'ready' })).toBe(ready + 1)
    expect(await count('securestream_transcode_stage_seconds', { stage: 'transcode' })).toBe(transcodes + 1)

    const invalid = await value('securestream_transcode_failures_total', { code: 'invalid_media' })
    probeResult = new PermanentError('invalid_media', 'no video')
    storage.rendition = null
    await handleUploaded(EVENT, deps(), signal())
    expect(await value('securestream_transcode_failures_total', { code: 'invalid_media' })).toBe(invalid + 1)

    const retried = await value('securestream_transcode_retries_total')
    probeResult = { durationSeconds: 12.5, width: 1920, height: 1080, hasAudio: true }
    storage.rendition = null
    transcodeErrors = [new Error('flaky')]
    await handleUploaded(EVENT, deps(), signal())
    expect(await value('securestream_transcode_retries_total')).toBe(retried + 1)
    expect(await value('securestream_transcode_in_progress')).toBe(0)
  })

  it('serves /metrics, /health and /ready on its own port', async () => {
    let ready = false
    const server = startMetricsServer(0, () => ready)
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as { port: number }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/metrics`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('securestream_transcode_jobs_total')
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
      expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(503)
      ready = true
      expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(200)
    } finally {
      server.close()
    }
  })

  it('has no identifying labels', async () => {
    const forbidden = ['company_id', 'user_id', 'video_id', 'request_id', 'email', 'path', 'error']
    for (const metric of await registry.getMetricsAsJSON()) {
      for (const v of metric.values) {
        expect(Object.keys(v.labels ?? {}).filter((n) => forbidden.includes(n)), metric.name).toEqual([])
      }
    }
  })
})

describe('clearTempDir', () => {
  it('removes work directories an interrupted run left behind, keeping the directory itself', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'scratch-'))
    await mkdir(path.join(dir, 'video-1-abc', 'hls'), { recursive: true })
    await writeFile(path.join(dir, 'video-1-abc', 'source'), 'partial')
    await writeFile(path.join(dir, 'stray'), 'x')
    expect(await clearTempDir(dir)).toBe(2)
    expect(await readdir(dir)).toEqual([])
  })

  it('does nothing when the directory does not exist yet', async () => {
    expect(await clearTempDir(path.join(os.tmpdir(), `missing-${Date.now()}`))).toBe(0)
  })
})
