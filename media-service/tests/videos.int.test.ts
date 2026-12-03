// The video API against a real, migrated Postgres. Includes the cross-tenant suite: another
// company must never be able to read, change, delete or even detect a video.
import request from 'supertest'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createDb } from '../src/db.js'
import { rawKeyFor } from '../src/storage.js'
import { bearer, buildApp, FakeStorage } from './helpers.js'
import { TEST_DATABASE_URL } from './integration-setup.js'

const db = createDb(TEST_DATABASE_URL)
let storage: FakeStorage
let app: ReturnType<typeof buildApp>

// Company 1: alice (creator), bob (creator), carol (admin), victor (viewer). Company 2: mallory.
const alice = { sub: '10', cid: 1, email: 'alice@companya.com', role: 'creator' }
const bob = { sub: '11', cid: 1, email: 'bob@companya.com', role: 'creator' }
const carol = { sub: '12', cid: 1, email: 'carol@companya.com', role: 'admin' }
const victor = { sub: '13', cid: 1, email: 'victor@companya.com', role: 'viewer' }
const mallory = { sub: '10', cid: 2, email: 'mallory@companyb.com', role: 'admin' } // same user id, other company

beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE videos, outbox, processed_events, share_links, share_codes, playback_sessions')
  storage = new FakeStorage()
  app = buildApp(db, storage)
})

afterAll(async () => {
  await db.$disconnect()
})

async function startUpload(who = alice, body: object = {}) {
  const res = await request(app)
    .post('/api/media/videos/uploads')
    .set(await bearer(who))
    .send({ filename: 'Quarterly results.mp4', contentType: 'video/mp4', sizeBytes: 5000, ...body })
  expect(res.status).toBe(201)
  return res.body.video as { id: string; [key: string]: unknown }
}

async function uploadedVideo(who = alice, body: object = {}) {
  const video = await startUpload(who, body)
  storage.objects.set(rawKeyFor(Number(who.cid), video.id), { sizeBytes: 4000, contentType: 'video/mp4' })
  const res = await request(app).post(`/api/media/videos/${video.id}/upload-complete`).set(await bearer(who))
  expect(res.status).toBe(200)
  return res.body.video as { id: string; [key: string]: unknown }
}

describe('upload flow', () => {
  it('starts an upload with a server-chosen key and a pending row', async () => {
    const res = await request(app)
      .post('/api/media/videos/uploads')
      .set(await bearer(alice))
      .send({ filename: '../../etc/passwd.mp4', contentType: 'VIDEO/MP4', sizeBytes: 5000 })

    expect(res.status).toBe(201)
    const { video, upload } = res.body
    expect(video.status).toBe('pending_upload')
    expect(video.title).toBe('../../etc/passwd')
    expect(video.uploader).toEqual({ id: 10, display: 'alice@companya.com' })
    expect(video.content_type).toBe('video/mp4')
    expect(video).not.toHaveProperty('raw_key')
    expect(upload.method).toBe('POST')
    // The storage key ignores the filename entirely.
    expect(storage.presigned).toEqual([{ key: `raw/1/${video.id}`, contentType: 'video/mp4', maxBytes: 5000 }])
    expect(video.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/) // UUIDv7
  })

  it('completing before anything is stored is 409 and changes nothing', async () => {
    const video = await startUpload()
    const res = await request(app).post(`/api/media/videos/${video.id}/upload-complete`).set(await bearer(alice))
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('upload_missing')
    expect(await db.outboxEvent.count()).toBe(0)
  })

  it.each([
    ['larger than declared', { sizeBytes: 5001, contentType: 'video/mp4' }],
    ['empty', { sizeBytes: 0, contentType: 'video/mp4' }],
    ['another type', { sizeBytes: 100, contentType: 'text/html' }],
  ])('rejects a stored object that is %s', async (_name, object) => {
    const video = await startUpload()
    storage.objects.set(rawKeyFor(1, video.id), object)
    const res = await request(app).post(`/api/media/videos/${video.id}/upload-complete`).set(await bearer(alice))
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('upload_invalid')
  })

  it('marks the video uploaded with the stored size and writes one outbox event', async () => {
    const video = await uploadedVideo()

    expect(video.status).toBe('uploaded')
    expect(video.size_bytes).toBe(4000)
    expect(video.uploaded_at).not.toBeNull()
    const events = await db.outboxEvent.findMany()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      companyId: 1,
      type: 'video.uploaded',
      version: 1,
      key: video.id,
      publishedAt: null,
      data: {
        video_id: video.id,
        raw_key: `raw/1/${video.id}`,
        hls_prefix: `hls/1/${video.id}/`,
        content_type: 'video/mp4',
        size_bytes: 4000,
        uploader_id: 10,
      },
    })
  })

  it('stores the request id with the outbox event (F11)', async () => {
    const video = await startUpload()
    storage.objects.set(rawKeyFor(1, video.id), { sizeBytes: 4000, contentType: 'video/mp4' })
    const res = await request(app)
      .post(`/api/media/videos/${video.id}/upload-complete`)
      .set(await bearer(alice))
      .set('X-Request-Id', 'it-rid-1')
    expect(res.status).toBe(200)
    const [event] = await db.outboxEvent.findMany()
    expect(event!.requestId).toBe('it-rid-1')
  })

  it('completing twice is idempotent: same result, still one event', async () => {
    const video = await uploadedVideo()
    const again = await request(app).post(`/api/media/videos/${video.id}/upload-complete`).set(await bearer(alice))
    expect(again.status).toBe(200)
    expect(again.body.video.status).toBe('uploaded')
    expect(await db.outboxEvent.count()).toBe(1)
  })

  it('concurrent completions publish exactly one event', async () => {
    const video = await startUpload()
    storage.objects.set(rawKeyFor(1, video.id), { sizeBytes: 4000, contentType: 'video/mp4' })
    const headers = await bearer(alice)
    const results = await Promise.all(
      Array.from({ length: 5 }, () => request(app).post(`/api/media/videos/${video.id}/upload-complete`).set(headers)),
    )
    expect(results.every((res) => res.status === 200)).toBe(true)
    expect(await db.outboxEvent.count()).toBe(1)
  })

  it('only the uploader can complete an upload', async () => {
    const video = await startUpload()
    storage.objects.set(rawKeyFor(1, video.id), { sizeBytes: 4000, contentType: 'video/mp4' })
    const res = await request(app).post(`/api/media/videos/${video.id}/upload-complete`).set(await bearer(carol))
    expect(res.status).toBe(403)
  })
})

describe('library', () => {
  it('lists the company videos newest first with keyset pagination', async () => {
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push((await uploadedVideo(alice, { title: `Video ${i}` })).id)

    const headers = await bearer(bob)
    const first = await request(app).get('/api/media/videos?limit=2').set(headers)
    const second = await request(app).get(`/api/media/videos?limit=2&cursor=${first.body.next_cursor}`).set(headers)
    const third = await request(app).get(`/api/media/videos?limit=2&cursor=${second.body.next_cursor}`).set(headers)

    const seen = [...first.body.items, ...second.body.items, ...third.body.items].map((v: { id: string }) => v.id)
    expect(seen).toEqual([...ids].reverse())
    expect(third.body.next_cursor).toBeNull()
  })

  it('searches title and description case-insensitively', async () => {
    await uploadedVideo(alice, { title: 'Board meeting', description: '' })
    await uploadedVideo(alice, { title: 'Offsite', description: 'Notes from the BOARD' })
    await uploadedVideo(alice, { title: 'Lunch', description: 'pizza' })

    const res = await request(app).get('/api/media/videos?q=board').set(await bearer(bob))
    expect(res.body.items.map((v: { title: string }) => v.title).sort()).toEqual(['Board meeting', 'Offsite'])
  })

  it('treats search text literally (no wildcard injection)', async () => {
    await uploadedVideo(alice, { title: 'Plain' })
    await uploadedVideo(alice, { title: '100% done_now' })
    const headers = await bearer(bob)
    const titles = async (q: string) =>
      (await request(app).get(`/api/media/videos?q=${encodeURIComponent(q)}`).set(headers)).body.items.map(
        (v: { title: string }) => v.title,
      )
    expect(await titles('%')).toEqual(['100% done_now'])
    expect(await titles('_')).toEqual(['100% done_now'])
    expect(await titles('a_n')).toEqual([])
    expect(await titles('\\')).toEqual([])
  })

  it('filters by status and by uploader', async () => {
    await uploadedVideo(alice)
    await uploadedVideo(bob)
    const headers = await bearer(bob)
    expect((await request(app).get('/api/media/videos?uploader=me').set(headers)).body.items).toHaveLength(1)
    expect((await request(app).get('/api/media/videos?status=ready').set(headers)).body.items).toHaveLength(0)
    expect((await request(app).get('/api/media/videos?status=uploaded').set(headers)).body.items).toHaveLength(2)
  })

  it('shows unfinished uploads only to their uploader', async () => {
    await startUpload(alice)
    expect((await request(app).get('/api/media/videos').set(await bearer(alice))).body.items).toHaveLength(1)
    expect((await request(app).get('/api/media/videos').set(await bearer(bob))).body.items).toHaveLength(0)
  })

  it('rejects bad query parameters', async () => {
    const headers = await bearer(bob)
    expect((await request(app).get('/api/media/videos?limit=1000').set(headers)).status).toBe(400)
    expect((await request(app).get('/api/media/videos?status=deleted').set(headers)).status).toBe(400)
    expect((await request(app).get('/api/media/videos?cursor=nope').set(headers)).status).toBe(400)
  })
})

describe('renditions and images', () => {
  it('a processing video has no images or renditions yet', async () => {
    const video = await uploadedVideo()
    expect(video).toMatchObject({ renditions: [], thumbnail_url: null, poster_url: null })
  })

  it('a ready video lists its renditions and short-lived image URLs, never storage keys', async () => {
    const video = await uploadedVideo()
    const prefix = `hls/1/${video.id}/`
    await db.video.update({
      where: { id: video.id },
      data: {
        status: 'ready',
        hlsPlaylistKey: `${prefix}master.m3u8`,
        posterKey: `${prefix}poster.jpg`,
        thumbnailKey: `${prefix}thumb.jpg`,
        renditions: [
          { name: '720p', width: 1280, height: 720, bandwidth: 3440800 },
          { name: '360p', width: 640, height: 360, bandwidth: 1130800 },
        ],
      },
    })

    const [one, list] = await Promise.all([
      request(app).get(`/api/media/videos/${video.id}`).set(await bearer(bob)),
      request(app).get('/api/media/videos').set(await bearer(bob)),
    ])
    for (const body of [one.body.video, list.body.items[0]]) {
      expect(body.renditions).toEqual([
        { name: '720p', width: 1280, height: 720 },
        { name: '360p', width: 640, height: 360 },
      ])
      expect(body.thumbnail_url).toBe(`http://localhost:8333/hls/${prefix}thumb.jpg?expires=3600&signature=test`)
      expect(body.poster_url).toContain(`${prefix}poster.jpg`)
      expect(JSON.stringify(body)).not.toContain('master.m3u8')
    }
  })
})

describe('edit and delete', () => {
  it('the uploader edits title and description', async () => {
    const video = await uploadedVideo()
    const res = await request(app)
      .patch(`/api/media/videos/${video.id}`)
      .set(await bearer(alice))
      .send({ title: '  New title ', description: 'Updated' })
    expect(res.status).toBe(200)
    expect(res.body.video).toMatchObject({ title: 'New title', description: 'Updated' })
  })

  it('rejects empty, unknown or invalid edits', async () => {
    const video = await uploadedVideo()
    const headers = await bearer(alice)
    expect((await request(app).patch(`/api/media/videos/${video.id}`).set(headers).send({})).status).toBe(400)
    expect((await request(app).patch(`/api/media/videos/${video.id}`).set(headers).send({ status: 'ready' })).status).toBe(400)
    expect((await request(app).patch(`/api/media/videos/${video.id}`).set(headers).send({ title: '' })).status).toBe(400)
  })

  it('another creator cannot edit or delete; an admin can', async () => {
    const video = await uploadedVideo()
    expect((await request(app).patch(`/api/media/videos/${video.id}`).set(await bearer(bob)).send({ title: 'x' })).status).toBe(403)
    expect((await request(app).delete(`/api/media/videos/${video.id}`).set(await bearer(bob))).status).toBe(403)
    expect((await request(app).delete(`/api/media/videos/${video.id}`).set(await bearer(victor))).status).toBe(403)
    expect((await request(app).patch(`/api/media/videos/${video.id}`).set(await bearer(carol)).send({ title: 'x' })).status).toBe(200)
    expect((await request(app).delete(`/api/media/videos/${video.id}`).set(await bearer(carol))).status).toBe(204)
  })

  it('delete removes storage objects, the row, and announces it', async () => {
    const video = await uploadedVideo()
    const res = await request(app).delete(`/api/media/videos/${video.id}`).set(await bearer(alice))

    expect(res.status).toBe(204)
    expect(storage.deleted).toEqual([{ rawKey: `raw/1/${video.id}`, hlsPrefix: `hls/1/${video.id}/` }])
    expect(await db.video.count()).toBe(0)
    const types = (await db.outboxEvent.findMany({ orderBy: { id: 'asc' } })).map((e) => e.type)
    expect(types).toEqual(['video.uploaded', 'video.deleted'])
    expect((await request(app).get(`/api/media/videos/${video.id}`).set(await bearer(alice))).status).toBe(404)
  })

  it('if storage deletion fails the video stays, so it can be deleted again', async () => {
    const video = await uploadedVideo()
    storage.failDeletes = true
    const res = await request(app).delete(`/api/media/videos/${video.id}`).set(await bearer(alice))
    expect(res.status).toBe(500)
    expect(await db.video.count()).toBe(1)
  })
})

describe('cross-tenant isolation', () => {
  it('another company cannot list, read, edit, delete or complete a video', async () => {
    const video = await uploadedVideo(alice)
    const pending = await startUpload(alice)
    storage.objects.set(rawKeyFor(1, pending.id), { sizeBytes: 10, contentType: 'video/mp4' })
    const headers = await bearer(mallory)

    expect((await request(app).get('/api/media/videos').set(headers)).body.items).toEqual([])
    expect((await request(app).get(`/api/media/videos?q=Quarterly`).set(headers)).body.items).toEqual([])
    for (const id of [video.id, pending.id]) {
      expect((await request(app).get(`/api/media/videos/${id}`).set(headers)).status).toBe(404)
      expect((await request(app).patch(`/api/media/videos/${id}`).set(headers).send({ title: 'pwned' })).status).toBe(404)
      expect((await request(app).delete(`/api/media/videos/${id}`).set(headers)).status).toBe(404)
      expect((await request(app).post(`/api/media/videos/${id}/upload-complete`).set(headers)).status).toBe(404)
    }

    expect(storage.deleted).toEqual([])
    const rows = await db.video.findMany({ orderBy: { id: 'asc' } })
    expect(rows.map((r) => [r.title, r.status])).toEqual([
      ['Quarterly results', 'uploaded'],
      ['Quarterly results', 'pending_upload'],
    ])
  })

  it('a missing video and another company’s video give identical responses', async () => {
    const video = await uploadedVideo(alice)
    const headers = await bearer(mallory)
    const theirs = await request(app).get(`/api/media/videos/${video.id}`).set(headers)
    const missing = await request(app).get('/api/media/videos/0190b6a0-0000-7000-8000-000000000000').set(headers)
    expect(theirs.status).toBe(missing.status)
    expect({ ...theirs.body, request_id: '' }).toEqual({ ...missing.body, request_id: '' })
  })

  it('pagination cursors cannot reach into another company', async () => {
    const video = await uploadedVideo(alice)
    const res = await request(app).get(`/api/media/videos?cursor=ffffffff-ffff-7fff-bfff-ffffffffffff`).set(await bearer(mallory))
    expect(res.body.items.map((v: { id: string }) => v.id)).not.toContain(video.id)
    expect(res.body.items).toEqual([])
  })

  it('uploads are stored under the uploader’s own company prefix', async () => {
    const video = await startUpload(mallory)
    expect(storage.presigned[0]?.key).toBe(`raw/2/${video.id}`)
  })
})
