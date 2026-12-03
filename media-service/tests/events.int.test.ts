// Outbox relay and processor-result handling against a real, migrated Postgres. Kafka is
// replaced by a recording publisher; the Kafka wiring itself is exercised in the compose stack.
import { pino } from 'pino'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createDb } from '../src/db.js'
import { processorEvent, type ProcessorEvent } from '../src/events.js'
import { registry } from '../src/metrics.js'
import { registerPipelineGauges } from '../src/pipeline-metrics.js'
import { pruneEvents, relayBatch, type OutgoingMessage, type Publisher } from '../src/relay.js'
import { applyProcessorEvent } from '../src/results.js'
import { FakeStorage } from './helpers.js'
import { TEST_DATABASE_URL } from './integration-setup.js'

const db = createDb(TEST_DATABASE_URL)
const log = pino({ level: 'silent' })

class RecordingPublisher implements Publisher {
  sent: OutgoingMessage[] = []
  fail = false
  delayMs = 0
  async publish(messages: OutgoingMessage[]) {
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    if (this.fail) throw new Error('broker down')
    this.sent.push(...messages)
  }
}

beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE videos, outbox, processed_events, share_links, share_codes, playback_sessions, usage_months')
})

afterAll(async () => {
  await db.$disconnect()
})

async function addEvent(type = 'video.uploaded', key = uuidv7(), companyId = 1) {
  return db.outboxEvent.create({
    data: { id: uuidv7(), companyId, type, version: 1, key, data: { video_id: key } },
  })
}

async function addVideo(status: 'uploaded' | 'processing' | 'ready' | 'failed' = 'uploaded', companyId = 1) {
  const id = uuidv7()
  return db.video.create({
    data: {
      id,
      companyId,
      uploaderId: 10,
      uploaderDisplay: 'alice@companya.com',
      title: 'Video',
      originalFilename: 'v.mp4',
      contentType: 'video/mp4',
      sizeBytes: 100n,
      rawKey: `raw/${companyId}/${id}`,
      status,
    },
  })
}

describe('outbox relay', () => {
  it('publishes rows in order as envelopes on the topic named by their type, then marks them', async () => {
    const first = await addEvent('video.uploaded')
    const second = await addEvent('video.deleted', first.key)
    const publisher = new RecordingPublisher()

    expect(await relayBatch(db, publisher, 100)).toBe(2)

    expect(publisher.sent.map((m) => [m.topic, m.key])).toEqual([
      ['video.uploaded', first.key],
      ['video.deleted', first.key],
    ])
    expect(JSON.parse(publisher.sent[0]!.value)).toEqual({
      id: first.id,
      type: 'video.uploaded',
      version: 1,
      company_id: 1,
      occurred_at: first.occurredAt.toISOString(),
      data: { video_id: first.key },
    })
    expect(publisher.sent[1]!.headers).toEqual({ 'event-id': second.id, 'event-type': 'video.deleted', 'event-version': '1' })
    expect(await db.outboxEvent.count({ where: { publishedAt: null } })).toBe(0)
    expect(await relayBatch(db, publisher, 100)).toBe(0)
    expect(publisher.sent).toHaveLength(2)
  })

  it('sends the stored request id as the request-id header, and none when there is none', async () => {
    const key = uuidv7()
    const withId = await db.outboxEvent.create({
      data: { id: uuidv7(), companyId: 1, type: 'video.uploaded', version: 1, key, data: { video_id: key }, requestId: 'it-rid-2' },
    })
    await addEvent('video.deleted', key)
    const publisher = new RecordingPublisher()
    await relayBatch(db, publisher, 100)
    expect(publisher.sent[0]!.headers).toEqual({
      'event-id': withId.id,
      'event-type': 'video.uploaded',
      'event-version': '1',
      'request-id': 'it-rid-2',
    })
    expect(publisher.sent[1]!.headers).not.toHaveProperty('request-id')
  })

  it('leaves rows unpublished when the broker fails, and sends them on the next attempt', async () => {
    await addEvent()
    const publisher = new RecordingPublisher()
    publisher.fail = true

    await expect(relayBatch(db, publisher, 100)).rejects.toThrow('broker down')
    expect(await db.outboxEvent.count({ where: { publishedAt: null } })).toBe(1)

    publisher.fail = false
    expect(await relayBatch(db, publisher, 100)).toBe(1)
  })

  it('respects the batch size', async () => {
    for (let i = 0; i < 5; i++) await addEvent()
    const publisher = new RecordingPublisher()
    expect(await relayBatch(db, publisher, 2)).toBe(2)
    expect(await relayBatch(db, publisher, 2)).toBe(2)
    expect(await relayBatch(db, publisher, 2)).toBe(1)
  })

  it('two relays running at once never publish the same row', async () => {
    for (let i = 0; i < 10; i++) await addEvent()
    const a = new RecordingPublisher()
    const b = new RecordingPublisher()
    a.delayMs = 200
    b.delayMs = 200

    await Promise.all([relayBatch(db, a, 6), relayBatch(db, b, 6)])

    const ids = [...a.sent, ...b.sent].map((m) => m.headers['event-id'])
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.length).toBe(10)
  })

  it('prunes published rows and processed ids past retention, never unpublished rows', async () => {
    const old = new Date(Date.now() - 10 * 86_400_000)
    const published = await addEvent()
    await db.outboxEvent.update({ where: { id: published.id }, data: { publishedAt: old } })
    const recent = await addEvent()
    await db.outboxEvent.update({ where: { id: recent.id }, data: { publishedAt: new Date() } })
    const pending = await addEvent()
    await db.outboxEvent.update({ where: { id: pending.id }, data: { occurredAt: old } })
    await db.processedEvent.create({ data: { eventId: uuidv7(), type: 'video.ready', processedAt: old } })

    expect(await pruneEvents(db, 7)).toEqual({ outbox: 1, processed: 1 })
    expect((await db.outboxEvent.findMany()).map((e) => e.id).sort()).toEqual([recent.id, pending.id].sort())
  })
})

function event(type: ProcessorEvent['type'], videoId: string, data: object = {}, companyId = 1): ProcessorEvent {
  const defaults = {
    'video.processing': { attempt: 1 },
    'video.ready': { hls_playlist_key: `hls/${companyId}/${videoId}/master.m3u8`, duration_seconds: 12.6, width: 1280, height: 720 },
    'video.failed': { code: 'invalid_media', reason: 'No video stream' },
  }[type]
  return processorEvent.parse({
    id: uuidv7(),
    type,
    version: 1,
    company_id: companyId,
    occurred_at: new Date().toISOString(),
    data: { video_id: videoId, ...defaults, ...data },
  })
}

describe('pipeline gauges', () => {
  it('report the outbox backlog and the videos waiting for the processor', async () => {
    registerPipelineGauges(db, undefined, log)
    const old = await addEvent()
    await db.outboxEvent.update({ where: { id: old.id }, data: { occurredAt: new Date(Date.now() - 120_000) } })
    await addEvent()
    await addVideo('uploaded')
    await addVideo('uploaded')
    await addVideo('processing')
    await addVideo('ready')

    const text = await registry.metrics()
    expect(text).toMatch(/^securestream_outbox_unpublished 2$/m)
    const age = Number(/^securestream_outbox_oldest_unpublished_age_seconds (\S+)$/m.exec(text)![1])
    expect(age).toBeGreaterThanOrEqual(119)
    expect(text).toMatch(/^securestream_videos\{status="uploaded"\} 2$/m)
    expect(text).toMatch(/^securestream_videos\{status="processing"\} 1$/m)
  })
})

describe('processor results', () => {
  const apply = (e: ProcessorEvent, storage = new FakeStorage()) => applyProcessorEvent(db, storage, e, log)
  const statusOf = async (id: string) => (await db.video.findUniqueOrThrow({ where: { id } })).status

  it('moves a video through processing to ready, storing the playlist key and duration', async () => {
    const video = await addVideo()
    expect(await apply(event('video.processing', video.id))).toBe('applied')
    expect(await statusOf(video.id)).toBe('processing')
    expect(await apply(event('video.ready', video.id))).toBe('applied')

    const ready = await db.video.findUniqueOrThrow({ where: { id: video.id } })
    expect(ready).toMatchObject({ status: 'ready', hlsPlaylistKey: `hls/1/${video.id}/master.m3u8`, durationSeconds: 13 })
    expect(ready.posterKey).toBeNull()
  })

  it('stores the poster, thumbnail and rendition ladder from a ready event', async () => {
    const video = await addVideo('processing')
    const prefix = `hls/1/${video.id}/`
    const renditions = [
      { name: '1080p', width: 1920, height: 1080, bandwidth: 6740800 },
      { name: '360p', width: 640, height: 360, bandwidth: 1130800 },
    ]
    const ready = event('video.ready', video.id, { poster_key: `${prefix}poster.jpg`, thumbnail_key: `${prefix}thumb.jpg`, renditions })
    expect(await apply(ready)).toBe('applied')
    expect(await db.video.findUniqueOrThrow({ where: { id: video.id } })).toMatchObject({
      posterKey: `${prefix}poster.jpg`,
      thumbnailKey: `${prefix}thumb.jpg`,
      renditions,
    })
  })

  it('rejects a poster or thumbnail key outside the video prefix', async () => {
    const video = await addVideo()
    expect(await apply(event('video.ready', video.id, { poster_key: 'hls/2/other/poster.jpg' }))).toBe('rejected')
    expect(await apply(event('video.ready', video.id, { thumbnail_key: `hls/1/${video.id}x/thumb.jpg` }))).toBe('rejected')
    expect(await statusOf(video.id)).toBe('uploaded')
  })

  it('records a failure with its reason', async () => {
    const video = await addVideo('processing')
    expect(await apply(event('video.failed', video.id))).toBe('applied')
    expect(await db.video.findUniqueOrThrow({ where: { id: video.id } })).toMatchObject({
      status: 'failed',
      failureReason: 'No video stream',
    })
  })

  it('applies a redelivered event only once', async () => {
    const video = await addVideo()
    const ready = event('video.ready', video.id)
    expect(await apply(ready)).toBe('applied')
    await db.video.update({ where: { id: video.id }, data: { title: 'unchanged by the replay' } })
    expect(await apply(ready)).toBe('duplicate')
    expect(await db.processedEvent.count()).toBe(1)
  })

  it('never moves a video backwards', async () => {
    const video = await addVideo('ready')
    expect(await apply(event('video.processing', video.id))).toBe('stale')
    expect(await apply(event('video.failed', video.id))).toBe('stale')
    expect(await statusOf(video.id)).toBe('ready')
  })

  it('ignores an event naming another company', async () => {
    const video = await addVideo('uploaded', 1)
    const forged = event('video.ready', video.id, { hls_playlist_key: `hls/2/${video.id}/index.m3u8` }, 2)
    const storage = new FakeStorage()
    expect(await apply(forged, storage)).toBe('orphan')
    expect(await statusOf(video.id)).toBe('uploaded')
  })

  it('rejects a playlist key outside the video prefix', async () => {
    const video = await addVideo()
    const outcome = await apply(event('video.ready', video.id, { hls_playlist_key: 'hls/2/other/index.m3u8' }))
    expect(outcome).toBe('rejected')
    expect(await statusOf(video.id)).toBe('uploaded')
    expect(await db.processedEvent.count()).toBe(0)
  })

  it('cleans up renditions of a video deleted while it was processing', async () => {
    const videoId = uuidv7()
    const storage = new FakeStorage()
    expect(await apply(event('video.ready', videoId), storage)).toBe('orphan')
    expect(storage.deleted).toEqual([{ rawKey: `raw/1/${videoId}`, hlsPrefix: `hls/1/${videoId}/` }])
  })

  it('retries the cleanup if storage fails: the event is not marked processed', async () => {
    const videoId = uuidv7()
    const storage = new FakeStorage()
    storage.failDeletes = true
    const ready = event('video.ready', videoId)
    await expect(apply(ready, storage)).rejects.toThrow('storage down')
    expect(await db.processedEvent.count()).toBe(0)
    storage.failDeletes = false
    expect(await apply(ready, storage)).toBe('orphan')
  })

  it('the event schema rejects malformed events', () => {
    const valid = { id: uuidv7(), type: 'video.ready', version: 1, company_id: 1, occurred_at: 'x', data: { video_id: uuidv7(), hls_playlist_key: 'k', duration_seconds: 1 } }
    expect(processorEvent.safeParse(valid).success).toBe(true)
    expect(processorEvent.safeParse({ ...valid, version: 2 }).success).toBe(false)
    expect(processorEvent.safeParse({ ...valid, type: 'video.uploaded' }).success).toBe(false)
    expect(processorEvent.safeParse({ ...valid, company_id: '1' }).success).toBe(false)
    expect(processorEvent.safeParse({ ...valid, data: { video_id: 'nope', hls_playlist_key: 'k', duration_seconds: 1 } }).success).toBe(false)
  })
})

describe('transcode minutes', () => {
  const apply = (e: ProcessorEvent) => applyProcessorEvent(db, new FakeStorage(), e, log)
  const secondsFor = async (companyId: number) =>
    (await db.usageMonth.findMany({ where: { companyId } })).reduce((sum, row) => sum + Number(row.transcodeSeconds), 0)

  it('adds a ready video’s duration once, even if the event is delivered again', async () => {
    const video = await addVideo()
    const ready = event('video.ready', video.id, { duration_seconds: 90.4 })
    expect(await apply(ready)).toBe('applied')
    expect(await apply(ready)).toBe('duplicate')
    expect(await secondsFor(1)).toBe(90)
  })

  it('does not count failed videos, or a late ready for a failed one', async () => {
    const video = await addVideo()
    await apply(event('video.failed', video.id))
    expect(await apply(event('video.ready', video.id))).toBe('stale')
    expect(await secondsFor(1)).toBe(0)
  })

  it('keeps counting after the video is deleted (minutes are not given back)', async () => {
    const video = await addVideo()
    await apply(event('video.ready', video.id, { duration_seconds: 60 }))
    await db.video.delete({ where: { id: video.id } })
    expect(await secondsFor(1)).toBe(60)
  })

  it('counts per company and per UTC calendar month', async () => {
    const a = await addVideo()
    const b = await addVideo('uploaded', 2)
    const lastMonth = { ...event('video.ready', a.id, { duration_seconds: 30 }), occurred_at: '2026-10-31T23:59:59Z' }
    await apply(lastMonth)
    await apply(event('video.ready', b.id, { duration_seconds: 45 }, 2))
    const rows = await db.usageMonth.findMany({ orderBy: { companyId: 'asc' } })
    expect(rows.map((r) => [r.companyId, r.month.toISOString().slice(0, 10), Number(r.transcodeSeconds)])).toEqual([
      [1, '2026-10-01', 30],
      [2, new Date().toISOString().slice(0, 7) + '-01', 45],
    ])
  })
})
