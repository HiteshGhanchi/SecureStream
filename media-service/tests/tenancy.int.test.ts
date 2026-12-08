// Cross-tenant matrix (F12): every authenticated route that takes an id, called by another
// company's owner (the top role, so a 403 cannot hide a leak), answers 404 exactly as it does for an
// id that does not exist, and changes nothing. The coverage test at the end fails when a new route
// with a path parameter has no case here.
import type { Router } from 'express'
import request from 'supertest'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createDb, type Db } from '../src/db.js'
import { sharingRoutes } from '../src/sharing.js'
import { videoRoutes } from '../src/videos/routes.js'
import { bearer, buildApp, FakeMailer, FakeStorage, noDb, testConfig, tokens } from './helpers.js'
import { TEST_DATABASE_URL } from './integration-setup.js'

const db = createDb(TEST_DATABASE_URL)
let storage: FakeStorage
let mailer: FakeMailer
let app: ReturnType<typeof buildApp>

const alice = { sub: '10', cid: 1, email: 'alice@companya.com', role: 'owner' }
const attacker = { sub: '20', cid: 2, email: 'owner@companyb.com', role: 'owner' }

interface Fixture {
  vA: string // company 1, ready, with a share and a playback session
  sA: string
  vP: string // company 1, upload not completed
  vB: string // company 2 (the attacker's own)
}
let f: Fixture

async function video(companyId: number, uploaderId: number, status: 'ready' | 'pending_upload') {
  const id = uuidv7()
  const prefix = `hls/${companyId}/${id}/`
  if (status === 'ready') {
    storage.texts.set(`${prefix}master.m3u8`, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\n360p/index.m3u8')
    storage.texts.set(`${prefix}360p/index.m3u8`, '#EXTM3U\n#EXTINF:4,\nseg_00000.ts\n#EXT-X-ENDLIST')
  }
  await db.video.create({
    data: {
      id, companyId, uploaderId, uploaderDisplay: `user-${uploaderId}`, title: `video of ${companyId}`, originalFilename: 'a.mp4',
      contentType: 'video/mp4', sizeBytes: 1000n * BigInt(companyId), rawKey: `raw/${companyId}/${id}`, status,
      ...(status === 'ready'
        ? { durationSeconds: 60, hlsPlaylistKey: `${prefix}master.m3u8`, renditions: [{ name: '360p', width: 640, height: 360, bandwidth: 900000 }] }
        : {}),
    },
  })
  return id
}

beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE videos, outbox, processed_events, share_links, share_codes, playback_sessions, usage_months')
  storage = new FakeStorage()
  mailer = new FakeMailer()
  app = buildApp(db, storage, testConfig, mailer)

  const vA = await video(1, 10, 'ready')
  const vP = await video(1, 10, 'pending_upload')
  const vB = await video(2, 20, 'ready')
  const shared = await request(app).post(`/api/media/videos/${vA}/shares`).set(await bearer(alice)).send({ emails: ['guest@partner.example'] })
  expect(shared.status).toBe(201)
  expect((await request(app).post(`/api/media/videos/${vA}/playback`).set(await bearer(alice))).status).toBe(201)
  f = { vA, sA: shared.body.shares[0].id as string, vP, vB }
  mailer.sent = []
})

afterAll(async () => {
  await db.$disconnect()
})

type Method = 'get' | 'post' | 'patch' | 'delete'
interface Case {
  method: Method
  /** The route as Express declares it, matched by the coverage test. */
  route: string
  /** The attack: another company's ids. */
  path: (x: Fixture) => string
  /** The same request with the foreign ids replaced by ids that do not exist. */
  control: (x: Fixture) => string
  body?: object
}

const random = () => uuidv7()
const ROUTES: Case[] = [
  { method: 'get', route: '/:id', path: (x) => `/${x.vA}`, control: () => `/${random()}` },
  { method: 'patch', route: '/:id', path: (x) => `/${x.vA}`, control: () => `/${random()}`, body: { title: 'pwned' } },
  { method: 'delete', route: '/:id', path: (x) => `/${x.vA}`, control: () => `/${random()}` },
  { method: 'post', route: '/:id/upload-complete', path: (x) => `/${x.vP}/upload-complete`, control: () => `/${random()}/upload-complete` },
  { method: 'post', route: '/:id/playback', path: (x) => `/${x.vA}/playback`, control: () => `/${random()}/playback` },
  { method: 'post', route: '/:id/shares', path: (x) => `/${x.vA}/shares`, control: () => `/${random()}/shares`, body: { emails: ['x@evil.example'] } },
  { method: 'get', route: '/:id/shares', path: (x) => `/${x.vA}/shares`, control: () => `/${random()}/shares` },
  { method: 'delete', route: '/:id/shares/:shareId', path: (x) => `/${x.vA}/shares/${x.sA}`, control: () => `/${random()}/shares/${random()}` },
  // The attacker's own video with the other company's share id.
  { method: 'delete', route: '/:id/shares/:shareId', path: (x) => `/${x.vB}/shares/${x.sA}`, control: (x) => `/${x.vB}/shares/${random()}` },
  { method: 'get', route: '/:id/views', path: (x) => `/${x.vA}/views`, control: () => `/${random()}/views` },
]

async function call(method: Method, path: string, body?: object) {
  const req = request(app)[method](`/api/media/videos${path}`).set(await bearer(attacker))
  return body ? req.send(body) : req
}

const withoutRequestId = (body: Record<string, unknown>) => ({ ...body, request_id: undefined })

async function snapshot(db: Db) {
  const [videos, shares, sessions, codes, outbox, vA, sA] = await Promise.all([
    db.video.count(),
    db.shareLink.count(),
    db.playbackSession.count(),
    db.shareCode.count(),
    db.outboxEvent.count(),
    db.video.findUniqueOrThrow({ where: { id: f.vA } }),
    db.shareLink.findUniqueOrThrow({ where: { id: f.sA } }),
  ])
  return { videos, shares, sessions, codes, outbox, vA: { title: vA.title, status: vA.status }, sARevoked: sA.revokedAt }
}

describe('another company cannot reach a video or share by id', () => {
  it.each(ROUTES.map((c) => [`${c.method.toUpperCase()} ${c.route} (${c.path({ vA: 'vA', sA: 'sA', vP: 'vP', vB: 'vB' })})`, c] as const))(
    '%s answers 404 like a missing id and changes nothing',
    async (_name, c) => {
      const before = await snapshot(db)
      const attack = await call(c.method, c.path(f), c.body)
      const control = await call(c.method, c.control(f), c.body)
      expect(attack.status).toBe(404)
      expect(withoutRequestId(attack.body)).toEqual(withoutRequestId(control.body))
      expect(await snapshot(db)).toEqual(before)
      expect(mailer.sent).toEqual([])
      expect(storage.deleted).toEqual([])
      expect(storage.presigned).toEqual([])
    },
  )
})

describe('lists and totals contain only the caller company', () => {
  it.each([[''], ['?q=video'], ['?status=ready'], ['?uploader=me'], ['?status=pending_upload']])('GET /videos%s', async (query) => {
    const res = await call('get', `${query}`)
    expect(res.status).toBe(200)
    const ids = (res.body.items as { id: string }[]).map((v) => v.id)
    expect(ids).not.toContain(f.vA)
    expect(ids).not.toContain(f.vP)
  })

  it('a cursor from another company leaks nothing', async () => {
    const res = await call('get', `?cursor=${f.vA}`)
    expect(res.status).toBe(200)
    expect((res.body.items as { id: string }[]).map((v) => v.id)).not.toContain(f.vA)
  })

  it('GET /usage counts only the caller company', async () => {
    const res = await request(app).get('/api/media/usage').set(await bearer(attacker))
    expect(res.status).toBe(200)
    expect(res.body.storage_bytes).toBe(2000)
    expect(res.body.active_links).toBe(0)
  })
})

describe('coverage', () => {
  function paramRoutes(router: Router): string[] {
    const found: string[] = []
    for (const layer of router.stack as unknown as { route?: { path: string; methods: Record<string, boolean> } }[]) {
      if (!layer.route || !layer.route.path.includes(':')) continue
      for (const method of Object.keys(layer.route.methods)) found.push(`${method} ${layer.route.path}`)
    }
    return found
  }

  it('every authenticated route with a path parameter has a tenancy case', () => {
    const deps = { db: noDb, storage: new FakeStorage(), config: testConfig, tokens, mailer: new FakeMailer() }
    const declared = [...paramRoutes(videoRoutes(noDb, deps.storage, testConfig)), ...paramRoutes(sharingRoutes(deps))]
    const covered = new Set(ROUTES.map((c) => `${c.method} ${c.route}`))
    expect(declared.length).toBeGreaterThan(0)
    expect(declared.filter((route) => !covered.has(route))).toEqual([])
  })
})
