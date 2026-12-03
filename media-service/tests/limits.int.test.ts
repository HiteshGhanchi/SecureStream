// Plan limits against a real, migrated Postgres (F10, ADR 0010): the limits come from the token's
// `ent` claim; usage is measured from media's own tables, per company only.
import request from 'supertest'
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

  it('applies only the global maximum to a token without entitlements', async () => {
    const res = await startUpload(alice, 50 * 1024 * 1024) // below the test config's 100 MB
    expect(res.status).toBe(201)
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

  it('stops counting unfinished uploads once their upload link has long expired', async () => {
    const res = await startUpload(small, 10_000)
    const old = new Date(Date.now() - 2 * 3600 * 1000) // UPLOAD_URL_TTL_SECONDS is 3600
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
