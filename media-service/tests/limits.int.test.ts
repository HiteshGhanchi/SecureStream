// Plan limits against a real, migrated Postgres (F10, ADR 0010): the limits come from the token's
// `ent` claim; usage is measured from media's own tables, per company only.
import request from 'supertest'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createDb } from '../src/db.js'
import { bearer, buildApp, FakeStorage, type TokenOptions } from './helpers.js'
import { TEST_DATABASE_URL } from './integration-setup.js'

const db = createDb(TEST_DATABASE_URL)
let storage: FakeStorage
let app: ReturnType<typeof buildApp>

const alice = { sub: '10', cid: 1, email: 'alice@companya.com', role: 'creator' }
const mallory = { sub: '20', cid: 2, email: 'mallory@companyb.com', role: 'creator' }

beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE videos, outbox, processed_events, share_links, share_codes, playback_sessions, usage_months')
  storage = new FakeStorage()
  app = buildApp(db, storage)
})

afterAll(async () => {
  await db.$disconnect()
})

function startUpload(who: TokenOptions, sizeBytes: number) {
  return bearer(who).then((auth) =>
    request(app).post('/api/media/videos/uploads').set(auth).send({ filename: 'clip.mp4', contentType: 'video/mp4', sizeBytes }),
  )
}

describe('upload size', () => {
  it('refuses a file above the plan maximum with the reason', async () => {
    const res = await startUpload({ ...alice, ent: { max_upload_bytes: 1000 } }, 1001)
    expect(res.status).toBe(413)
    expect(res.body).toMatchObject({ code: 'too_large', details: { max_bytes: 1000, reason: 'plan', plan: 'free' } })
  })

  it('refuses a token without entitlements instead of skipping the plan limits', async () => {
    const res = await startUpload({ ...alice, ent: null }, 1000)
    expect(res.status).toBe(401)
    expect(res.body.code).toBe('invalid_token')
  })
})

describe('storage', () => {
  const small = { ...alice, ent: { storage_bytes: 10_000 } }

  it('allows uploads up to the limit and refuses the one that would cross it', async () => {
    expect((await startUpload(small, 6_000)).status).toBe(201)
    expect((await startUpload(small, 4_000)).status).toBe(201)
    const res = await startUpload(small, 1)
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({
      code: 'plan_limit_reached',
      details: { limit: 'storage', used: 10_000, max: 10_000, requested: 1, plan: 'free' },
    })
  })

  it('frees space when a video is deleted', async () => {
    const first = await startUpload(small, 10_000)
    await request(app).delete(`/api/media/videos/${first.body.video.id}`).set(await bearer(small))
    expect((await startUpload(small, 10_000)).status).toBe(201)
  })

  it('keeps a slow unfinished upload reserved for a day, then stops counting it', async () => {
    const slow = await startUpload(small, 10_000)
    await db.video.update({ where: { id: slow.body.video.id }, data: { createdAt: new Date(Date.now() - 3 * 3600 * 1000) } })
    expect((await startUpload(small, 1)).status).toBe(403) // 3 hours in, still reserved
  })

  it('stops counting unfinished uploads after a day', async () => {
    const res = await startUpload(small, 10_000)
    const old = new Date(Date.now() - 25 * 3600 * 1000) // reservations last a day
    await db.video.update({ where: { id: res.body.video.id }, data: { createdAt: old } })
    expect((await startUpload(small, 10_000)).status).toBe(201)
  })

  it('cannot be exceeded by uploads started at the same moment', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => startUpload(small, 4_000)))
    const statuses = results.map((r) => r.status).sort()
    expect(statuses).toEqual([201, 201, 403, 403, 403])
  })

  it('counts only the caller’s company', async () => {
    expect((await startUpload({ ...mallory, ent: { storage_bytes: 10_000 } }, 10_000)).status).toBe(201)
    expect((await startUpload(small, 10_000)).status).toBe(201)
  })

  it('is unlimited when the plan says null', async () => {
    expect((await startUpload({ ...alice, ent: { storage_bytes: null } }, 90 * 1024 * 1024)).status).toBe(201)
  })
})

describe('transcode minutes', () => {
  const thisMonth = () => new Date(`${new Date().toISOString().slice(0, 7)}-01T00:00:00Z`)

  it('stops new uploads once the month’s minutes are used up', async () => {
    const plan = { ...alice, ent: { transcode_minutes: 2 } }
    await db.usageMonth.create({ data: { companyId: 1, month: thisMonth(), transcodeSeconds: 119n } })
    expect((await startUpload(plan, 100)).status).toBe(201) // 1:59 of 2:00 used: still allowed (soft cap)

    await db.usageMonth.update({ where: { companyId_month: { companyId: 1, month: thisMonth() } }, data: { transcodeSeconds: 120n } })
    const res = await startUpload(plan, 100)
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'plan_limit_reached', details: { limit: 'transcode_minutes', used: 2, max: 2 } })
  })

  it('ignores last month and other companies', async () => {
    const lastMonth = new Date(Date.UTC(2026, 9, 1))
    await db.usageMonth.create({ data: { companyId: 1, month: lastMonth, transcodeSeconds: 99_999n } })
    await db.usageMonth.create({ data: { companyId: 2, month: thisMonth(), transcodeSeconds: 99_999n } })
    expect((await startUpload({ ...alice, ent: { transcode_minutes: 1 } }, 100)).status).toBe(201)
  })
})

describe('active share links', () => {
  async function readyVideo(companyId = 1) {
    const id = uuidv7()
    return db.video.create({
      data: {
        id,
        companyId,
        uploaderId: 10,
        uploaderDisplay: 'alice@companya.com',
        title: 'Board update',
        originalFilename: 'v.mp4',
        contentType: 'video/mp4',
        sizeBytes: 100n,
        rawKey: `raw/${companyId}/${id}`,
        status: 'ready',
        hlsPlaylistKey: `hls/${companyId}/${id}/master.m3u8`,
        durationSeconds: 60,
      },
    })
  }

  async function share(who: TokenOptions, videoId: string, emails: string[]) {
    return request(app).post(`/api/media/videos/${videoId}/shares`).set(await bearer(who)).send({ emails })
  }

  const two = { ...alice, ent: { active_links: 2 } }

  it('refuses a batch that would go over the limit, as a whole', async () => {
    const video = await readyVideo()
    expect((await share(two, video.id, ['a@x.com'])).status).toBe(201)
    const res = await share(two, video.id, ['b@x.com', 'c@x.com'])
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'plan_limit_reached', details: { limit: 'active_links', used: 1, max: 2, requested: 2 } })
    expect(await db.shareLink.count()).toBe(1)
  })

  it('does not count revoked, expired or used-up links', async () => {
    const video = await readyVideo()
    const base = { companyId: 1, videoId: video.id, createdBy: 10, createdByDisplay: 'alice@companya.com' }
    await db.shareLink.createMany({
      data: [
        { ...base, id: uuidv7(), slug: 'revoked00001', recipientEmail: 'r@x.com', revokedAt: new Date() },
        { ...base, id: uuidv7(), slug: 'expired00001', recipientEmail: 'e@x.com', expiresAt: new Date(Date.now() - 1000) },
        { ...base, id: uuidv7(), slug: 'usedup000001', recipientEmail: 'u@x.com', maxViews: 1, viewCount: 1 },
      ],
    })
    expect((await share(two, video.id, ['a@x.com', 'b@x.com'])).status).toBe(201)
  })

  it('keeps existing links working after a downgrade below their number', async () => {
    const video = await readyVideo()
    const created = await share({ ...alice, ent: { active_links: 5 } }, video.id, ['a@x.com', 'b@x.com', 'c@x.com'])
    expect(created.status).toBe(201)
    expect((await share({ ...alice, ent: { active_links: 1 } }, video.id, ['d@x.com'])).status).toBe(403)
    const slug = String(created.body.shares[0].url).split('/s/')[1]
    const landing = await request(app).get(`/api/media/share/${slug}`)
    expect(landing.body.status).toBe('active')
  })

  it('cannot be exceeded by shares created at the same moment', async () => {
    const video = await readyVideo()
    const results = await Promise.all(['a', 'b', 'c', 'd'].map((n) => share(two, video.id, [`${n}@x.com`])))
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 403, 403])
    expect(await db.shareLink.count()).toBe(2)
  })

  it('counts only the caller’s company', async () => {
    const theirs = await readyVideo(2)
    await share({ ...mallory, role: 'admin', ent: { active_links: 2 } }, theirs.id, ['a@x.com', 'b@x.com'])
    const ours = await readyVideo()
    expect((await share(two, ours.id, ['a@x.com', 'b@x.com'])).status).toBe(201)
  })
})

describe('usage endpoint', () => {
  it('needs a token', async () => {
    expect((await request(app).get('/api/media/usage')).status).toBe(401)
  })

  it('reports this month’s usage of the caller’s company only, with the plan limits', async () => {
    const plan = { ...alice, ent: { storage_bytes: 10_000 } }
    await startUpload(plan, 4_000)
    await startUpload({ ...mallory, ent: { storage_bytes: 10_000 } }, 9_000)
    const month = new Date(`${new Date().toISOString().slice(0, 7)}-01T00:00:00Z`)
    await db.usageMonth.create({ data: { companyId: 1, month, transcodeSeconds: 75n } })

    const res = await request(app).get('/api/media/usage').set(await bearer(plan))
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      plan: 'free',
      storage_bytes: 4_000,
      transcode_seconds: 75,
      active_links: 0,
      limits: { storage_bytes: 10_000, transcode_minutes: 60 },
    })
    expect(res.body.period.start).toBe(month.toISOString())
  })

  it('refuses a token without entitlements', async () => {
    const res = await request(app).get('/api/media/usage').set(await bearer({ ...alice, ent: null }))
    expect(res.status).toBe(401)
  })
})
