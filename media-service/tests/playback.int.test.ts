// Secure playback and share links against a real Postgres: employee playback, playlists with
// signed segments, the full recipient flow, revocation, expiry, view limits, heartbeats and views.
// Required by the roadmap: another tenant, an anonymous user and a revoked recipient cannot fetch
// playlists or segments.
import request from 'supertest'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { createDb } from '../src/db.js'
import { bearer, buildApp, FakeMailer, FakeStorage, testConfig, tokens } from './helpers.js'
import { TEST_DATABASE_URL } from './integration-setup.js'

const db = createDb(TEST_DATABASE_URL)
let storage: FakeStorage
let mailer: FakeMailer
let app: ReturnType<typeof buildApp>

const alice = { sub: '10', cid: 1, email: 'alice@companya.com', role: 'creator' }
const bob = { sub: '11', cid: 1, email: 'bob@companya.com', role: 'creator' }
const mallory = { sub: '10', cid: 2, email: 'mallory@companyb.com', role: 'admin' }
const RECIPIENT = 'guest@partner.example'

beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE videos, outbox, processed_events, share_links, share_codes, playback_sessions')
  storage = new FakeStorage()
  mailer = new FakeMailer()
  app = buildApp(db, storage, testConfig, mailer)
})

afterAll(async () => {
  await db.$disconnect()
})

async function readyVideo(companyId = 1, uploaderId = 10) {
  const id = uuidv7()
  const prefix = `hls/${companyId}/${id}/`
  storage.texts.set(
    `${prefix}master.m3u8`,
    ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720', '720p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360', '360p/index.m3u8'].join('\n'),
  )
  for (const r of ['720p', '360p']) {
    storage.texts.set(`${prefix}${r}/index.m3u8`, ['#EXTM3U', '#EXTINF:4,', 'seg_00000.ts', '#EXTINF:2,', 'seg_00001.ts', '#EXT-X-ENDLIST'].join('\n'))
  }
  return db.video.create({
    data: {
      id, companyId, uploaderId, uploaderDisplay: 'alice@companya.com', title: 'Board update', originalFilename: 'b.mp4',
      contentType: 'video/mp4', sizeBytes: 100n, rawKey: `raw/${companyId}/${id}`, status: 'ready', durationSeconds: 60,
      hlsPlaylistKey: `${prefix}master.m3u8`, posterKey: `${prefix}poster.jpg`,
      renditions: [{ name: '720p', width: 1280, height: 720, bandwidth: 3000000 }, { name: '360p', width: 640, height: 360, bandwidth: 900000 }],
    },
  })
}

const pathOf = (url: string) => new URL(url).pathname

async function play(videoId: string, who = alice) {
  return request(app).post(`/api/media/videos/${videoId}/playback`).set(await bearer(who))
}

async function share(videoId: string, body: object = {}, who = alice) {
  const res = await request(app).post(`/api/media/videos/${videoId}/shares`).set(await bearer(who)).send({ emails: [RECIPIENT], ...body })
  return res
}

const slugOf = (url: string) => url.split('/s/')[1]!

/** The whole recipient flow up to a viewer token. */
async function verifyRecipient(slug: string) {
  expect((await request(app).post(`/api/media/share/${slug}/code`)).status).toBe(202)
  const code = mailer.codeFor(RECIPIENT)!
  const res = await request(app).post(`/api/media/share/${slug}/verify`).send({ code })
  expect(res.status).toBe(200)
  return res.body.viewer_token as string
}

describe('employee playback', () => {
  it('returns a playlist URL with a playback token, the watermark text, and counts a view', async () => {
    const video = await readyVideo()
    const res = await play(video.id)

    expect(res.status).toBe(201)
    expect(res.body.playlist_url).toMatch(/^http:\/\/localhost:8001\/api\/media\/playback\/[^/]+\/master\.m3u8$/)
    expect(res.body.watermark).toEqual({ text: 'alice@companya.com' })
    expect(res.body.heartbeat_interval_seconds).toBe(10)
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).viewCount).toBe(1)
    const events = await db.outboxEvent.findMany({ where: { type: 'playback.started' } })
    expect(events).toHaveLength(1)
  })

  it('a reload within the window is not another view', async () => {
    const video = await readyVideo()
    await play(video.id)
    await play(video.id)
    await play(video.id, bob)
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).viewCount).toBe(2)
    expect(await db.playbackSession.count({ where: { countedAsView: false } })).toBe(1)
  })

  it('serves the master playlist and media playlists with signed, short-lived segment URLs', async () => {
    const video = await readyVideo()
    const masterPath = pathOf((await play(video.id)).body.playlist_url)

    const master = await request(app).get(masterPath)
    expect(master.status).toBe(200)
    expect(master.headers['content-type']).toContain('application/vnd.apple.mpegurl')
    expect(master.headers['cache-control']).toBe('private, no-store')
    expect(master.text).toContain('720p/index.m3u8')

    const media = await request(app).get(masterPath.replace('master.m3u8', '720p/index.m3u8'))
    expect(media.status).toBe(200)
    expect(media.text).toContain(`http://localhost:8333/hls/hls/1/${video.id}/720p/seg_00000.ts?expires=600&signature=test`)
    expect(media.text).not.toMatch(/^seg_/m)
  })

  it('only serves renditions the video has', async () => {
    const video = await readyVideo()
    const masterPath = pathOf((await play(video.id)).body.playlist_url)
    expect((await request(app).get(masterPath.replace('master.m3u8', '1080p/index.m3u8'))).status).toBe(404)
    expect((await request(app).get(masterPath.replace('master.m3u8', '..%2F..%2Fraw/index.m3u8'))).status).toBe(404)
  })

  it('a video that is not ready cannot be played', async () => {
    const video = await readyVideo()
    await db.video.update({ where: { id: video.id }, data: { status: 'processing' } })
    expect((await play(video.id)).status).toBe(409)
  })
})

describe('who may fetch playlists and segments', () => {
  it('another tenant cannot start playback of the video', async () => {
    const video = await readyVideo(1)
    expect((await play(video.id, mallory)).status).toBe(404)
  })

  it('an anonymous user gets nothing: no token, a made-up token, a forged token', async () => {
    const video = await readyVideo()
    const masterPath = pathOf((await play(video.id)).body.playlist_url)
    const token = masterPath.split('/')[4]!
    const [h, p, s] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), vid: uuidv7() })).toString('base64url')

    for (const path of [
      '/api/media/playback/master.m3u8',
      '/api/media/playback/not-a-token/master.m3u8',
      `/api/media/playback/${h}.${forged}.${s}/master.m3u8`,
      `/api/media/playback/${h}.${forged}.${s}/720p/index.m3u8`,
    ]) {
      const res = await request(app).get(path)
      expect([401, 404]).toContain(res.status)
      expect(res.text).not.toContain('seg_')
    }
  })

  it('a token from another tenant cannot be bent to another company: claims are signed', async () => {
    const theirs = await readyVideo(2)
    const ours = await readyVideo(1)
    const masterPath = pathOf((await play(ours.id)).body.playlist_url)
    const token = masterPath.split('/')[4]!
    const [h, p, s] = token.split('.')
    const payload = { ...JSON.parse(Buffer.from(p!, 'base64url').toString()), vid: theirs.id, cid: 2 }
    const res = await request(app).get(`/api/media/playback/${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${s}/master.m3u8`)
    expect(res.status).toBe(401)
  })

  it('an expired playback token is refused with a code the player can act on', async () => {
    const video = await readyVideo()
    const session = (await play(video.id)).body.session_id as string
    const { token } = await tokens.signPlayback({ sid: session, vid: video.id, cid: 1, kind: 'user' }, -5)
    const res = await request(app).get(`/api/media/playback/${token}/master.m3u8`)
    expect(res.status).toBe(401)
    expect(res.body.code).toBe('playback_expired')
  })

  it('a deleted video stops serving at once', async () => {
    const video = await readyVideo()
    const masterPath = pathOf((await play(video.id)).body.playlist_url)
    await db.video.delete({ where: { id: video.id } })
    expect((await request(app).get(masterPath)).status).toBe(404)
  })

  it('a revoked recipient cannot fetch playlists, start again, or get a code', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    const viewer = await verifyRecipient(slug)
    const started = await request(app).post(`/api/media/share/${slug}/playback`).set('Authorization', `Bearer ${viewer}`)
    const masterPath = pathOf(started.body.playlist_url)
    expect((await request(app).get(masterPath)).status).toBe(200)

    const shareId = (await db.shareLink.findFirstOrThrow()).id
    expect((await request(app).delete(`/api/media/videos/${video.id}/shares/${shareId}`).set(await bearer(alice))).status).toBe(204)

    for (const path of [masterPath, masterPath.replace('master.m3u8', '720p/index.m3u8')]) {
      const res = await request(app).get(path)
      expect(res.status).toBe(403)
      expect(res.body.code).toBe('link_revoked')
    }
    expect((await request(app).post(`/api/media/share/${slug}/playback`).set('Authorization', `Bearer ${viewer}`)).status).toBe(403)
    expect((await request(app).post(`/api/media/share/${slug}/code`)).status).toBe(403)
    expect((await request(app).post(masterPath.replace('master.m3u8', 'heartbeat')).send({ position_seconds: 1, playing: true })).status).toBe(403)
  })
})

describe('creating and managing share links', () => {
  it('creates one link per recipient and emails each an invitation', async () => {
    const video = await readyVideo()
    const res = await share(video.id, { emails: ['A@x.io', 'b@y.io', 'a@x.io'], max_views: 3, message: 'For Thursday' })

    expect(res.status).toBe(201)
    expect(res.body.shares.map((s: { recipient_email: string }) => s.recipient_email)).toEqual(['a@x.io', 'b@y.io'])
    expect(res.body.shares[0]).toMatchObject({ status: 'active', max_views: 3, view_count: 0, email_sent: true })
    expect(res.body.shares[0].url).toMatch(/^http:\/\/localhost:5173\/s\/[0-9A-Za-z]{12}$/)
    expect(mailer.sent.map((m) => m.to)).toEqual(['a@x.io', 'b@y.io'])
    expect(mailer.sent[0]!.text).toContain(res.body.shares[0].url)
    expect(mailer.sent[0]!.text).toContain('For Thursday')
  })

  it('still creates the link when the email fails, and says so', async () => {
    const video = await readyVideo()
    mailer.fail = true
    const res = await share(video.id)
    expect(res.status).toBe(201)
    expect(res.body.shares[0].email_sent).toBe(false)
  })

  it('only the uploader or an admin can share, only ready videos, with sane limits', async () => {
    const video = await readyVideo()
    expect((await share(video.id, {}, bob)).status).toBe(403)
    expect((await share(video.id, {}, mallory)).status).toBe(404)
    expect((await share(video.id, { expires_at: new Date(Date.now() - 1000).toISOString() })).status).toBe(400)
    expect((await share(video.id, { emails: ['not-an-email'] })).status).toBe(400)
    expect((await share(video.id, { max_views: 0 })).status).toBe(400)
    await db.video.update({ where: { id: video.id }, data: { status: 'processing' } })
    expect((await share(video.id)).status).toBe(409)
  })

  it('lists links with their status, views and progress; another company sees nothing', async () => {
    const video = await readyVideo()
    await share(video.id)
    const list = await request(app).get(`/api/media/videos/${video.id}/shares`).set(await bearer(alice))
    expect(list.body.shares).toHaveLength(1)
    expect(list.body.shares[0]).toMatchObject({ recipient_email: RECIPIENT, status: 'active', max_position_seconds: 0 })
    expect((await request(app).get(`/api/media/videos/${video.id}/shares`).set(await bearer(mallory))).status).toBe(404)
    const shareId = list.body.shares[0].id
    expect((await request(app).delete(`/api/media/videos/${video.id}/shares/${shareId}`).set(await bearer(mallory))).status).toBe(404)
    expect((await request(app).delete(`/api/media/videos/${video.id}/shares/${shareId}`).set(await bearer(bob))).status).toBe(403)
  })

  it('revoking twice keeps the first revocation time', async () => {
    const video = await readyVideo()
    await share(video.id)
    const link = await db.shareLink.findFirstOrThrow()
    const headers = await bearer(alice)
    await request(app).delete(`/api/media/videos/${video.id}/shares/${link.id}`).set(headers)
    const first = (await db.shareLink.findFirstOrThrow()).revokedAt
    await new Promise((r) => setTimeout(r, 20))
    await request(app).delete(`/api/media/videos/${video.id}/shares/${link.id}`).set(headers)
    expect((await db.shareLink.findFirstOrThrow()).revokedAt).toEqual(first)
  })
})

describe('recipient flow', () => {
  it('the landing page reveals no title or poster before verification', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    const res = await request(app).get(`/api/media/share/${slug}`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'active', shared_by: 'alice@companya.com', recipient: 'g****@partner.example', expires_at: null })
    expect(JSON.stringify(res.body)).not.toContain('Board update')
    expect((await request(app).get('/api/media/share/AAAAAAAAAAAA')).status).toBe(404)
    expect((await request(app).get('/api/media/share/bad')).status).toBe(404)
  })

  it('code, verify, watch: the watermark is the recipient and the link counts the view', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    const code = await request(app).post(`/api/media/share/${slug}/code`)
    expect(code.body).toEqual({ sent_to: 'g****@partner.example', expires_in_seconds: 600 })
    expect(mailer.sent.at(-1)!.to).toBe(RECIPIENT)

    const verified = await request(app).post(`/api/media/share/${slug}/verify`).send({ code: mailer.codeFor(RECIPIENT) })
    expect(verified.status).toBe(200)
    expect(verified.body.video).toMatchObject({ title: 'Board update', duration_seconds: 60 })
    expect(verified.body.video.poster_url).toContain('poster.jpg')

    const started = await request(app).post(`/api/media/share/${slug}/playback`).set('Authorization', `Bearer ${verified.body.viewer_token}`)
    expect(started.status).toBe(201)
    expect(started.body.watermark).toEqual({ text: RECIPIENT })
    expect((await request(app).get(pathOf(started.body.playlist_url))).status).toBe(200)
    expect((await db.shareLink.findFirstOrThrow()).viewCount).toBe(1)
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).viewCount).toBe(1)
  })

  it('codes are single use and only the newest one works', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    const app0 = buildApp(db, storage, loadConfig({ ...rawEnv(), SHARE_CODE_RESEND_SECONDS: '0' }), mailer)
    await request(app0).post(`/api/media/share/${slug}/code`)
    const old = mailer.codeFor(RECIPIENT)!
    await request(app0).post(`/api/media/share/${slug}/code`)
    const fresh = mailer.codeFor(RECIPIENT)!
    if (old !== fresh) expect((await request(app0).post(`/api/media/share/${slug}/verify`).send({ code: old })).status).toBe(400)
    expect((await request(app0).post(`/api/media/share/${slug}/verify`).send({ code: fresh })).status).toBe(200)
    expect((await request(app0).post(`/api/media/share/${slug}/verify`).send({ code: fresh })).status).toBe(400)
  })

  it('wrong codes count down, then the code is dead', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    await request(app).post(`/api/media/share/${slug}/code`)
    const right = mailer.codeFor(RECIPIENT)!
    const wrong = right === '000000' ? '111111' : '000000'
    const first = await request(app).post(`/api/media/share/${slug}/verify`).send({ code: wrong })
    expect(first.status).toBe(400)
    expect(first.body.details.attempts_left).toBe(4)
    for (let i = 0; i < 4; i++) await request(app).post(`/api/media/share/${slug}/verify`).send({ code: wrong })
    const blocked = await request(app).post(`/api/media/share/${slug}/verify`).send({ code: right })
    expect(blocked.status).toBe(429)
    expect(blocked.body.code).toBe('too_many_attempts')
  })

  it('a code used between reading it and trying it answers code_expired, not too_many_attempts', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    await request(app).post(`/api/media/share/${slug}/code`)
    const right = mailer.codeFor(RECIPIENT)!
    const results = await Promise.all([1, 2, 3].map(() => request(app).post(`/api/media/share/${slug}/verify`).send({ code: right })))
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    for (const r of results.filter((r) => r.status !== 200)) expect(r.body.code).toBe('code_expired')
  })

  it('parallel wrong guesses cannot get past the attempt limit', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    await request(app).post(`/api/media/share/${slug}/code`)
    const right = mailer.codeFor(RECIPIENT)!
    const guesses = Array.from({ length: 20 }, (_, i) => String((Number(right) + 1 + i) % 1_000_000).padStart(6, '0'))
    const results = await Promise.all(guesses.map((code) => request(app).post(`/api/media/share/${slug}/verify`).send({ code })))
    expect(results.filter((r) => r.status === 400)).toHaveLength(5)
    expect(results.filter((r) => r.status === 429)).toHaveLength(15)
    const row = await db.shareCode.findFirstOrThrow({ where: { link: { slug } } })
    expect(row.attempts).toBe(5)
    expect((await request(app).post(`/api/media/share/${slug}/verify`).send({ code: right })).status).toBe(429)
  })

  it('limits how often codes are sent', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    await request(app).post(`/api/media/share/${slug}/code`)
    const again = await request(app).post(`/api/media/share/${slug}/code`)
    expect(again.status).toBe(429)
    expect(again.headers['retry-after']).toBeDefined()

    const app0 = buildApp(db, storage, loadConfig({ ...rawEnv(), SHARE_CODE_RESEND_SECONDS: '0' }), mailer)
    for (let i = 0; i < 4; i++) expect((await request(app0).post(`/api/media/share/${slug}/code`)).status).toBe(202)
    expect((await request(app0).post(`/api/media/share/${slug}/code`)).body.code).toBe('too_many_codes')
  })

  it('a failed code email is reported and leaves no usable code', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    mailer.fail = true
    expect((await request(app).post(`/api/media/share/${slug}/code`)).status).toBe(502)
    expect(await db.shareCode.count()).toBe(0)
  })

  it('a viewer token only works for the link it was issued for', async () => {
    const video = await readyVideo()
    const [first, second] = (await share(video.id, { emails: ['one@x.io', 'two@x.io'] })).body.shares.map((s: { url: string }) => slugOf(s.url))
    await request(app).post(`/api/media/share/${first}/code`)
    const verified = await request(app).post(`/api/media/share/${first}/verify`).send({ code: mailer.codeFor('one@x.io') })
    const res = await request(app).post(`/api/media/share/${second}/playback`).set('Authorization', `Bearer ${verified.body.viewer_token}`)
    expect(res.status).toBe(401)
    expect((await request(app).post(`/api/media/share/${first}/playback`)).status).toBe(401)
  })

  it('an employee access token is not a viewer token', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    expect((await request(app).post(`/api/media/share/${slug}/playback`).set(await bearer(alice))).status).toBe(401)
  })

  it('enforces the view limit (reloads within the window are free)', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id, { max_views: 1 })).body.shares[0].url)
    const viewer = await verifyRecipient(slug)
    const start = (a = app) => request(a).post(`/api/media/share/${slug}/playback`).set('Authorization', `Bearer ${viewer}`)
    expect((await start()).status).toBe(201)
    expect((await start()).status).toBe(201) // a reload: not counted
    const strict = buildApp(db, storage, loadConfig({ ...rawEnv(), VIEW_DEDUPE_MINUTES: '0' }), mailer)
    const res = await start(strict)
    expect(res.status).toBe(410)
    expect(res.body.code).toBe('link_exhausted')
    expect((await db.shareLink.findFirstOrThrow()).viewCount).toBe(1)
  })

  it('an expired link stops playlists and new playback', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    const viewer = await verifyRecipient(slug)
    const started = await request(app).post(`/api/media/share/${slug}/playback`).set('Authorization', `Bearer ${viewer}`)
    await db.shareLink.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } })
    expect((await request(app).get(pathOf(started.body.playlist_url))).status).toBe(410)
    expect((await request(app).post(`/api/media/share/${slug}/playback`).set('Authorization', `Bearer ${viewer}`)).status).toBe(410)
    expect((await request(app).get(`/api/media/share/${slug}`)).body.status).toBe('expired')
  })
})

describe('heartbeats and views', () => {
  it('records how far and how long a viewer watched, ignoring floods', async () => {
    const video = await readyVideo()
    const started = (await play(video.id)).body
    const hb = (body: object) => request(app).post(pathOf(started.heartbeat_url)).send(body)

    expect((await hb({ position_seconds: 8, playing: true })).status).toBe(204)
    const ignored = await hb({ position_seconds: 50, playing: true })
    expect(ignored.status).toBe(204)
    let session = await db.playbackSession.findUniqueOrThrow({ where: { id: started.session_id } })
    expect(session.maxPositionSeconds).toBe(8)

    await db.playbackSession.update({ where: { id: started.session_id }, data: { lastHeartbeatAt: new Date(Date.now() - 10_000) } })
    await hb({ position_seconds: 58, playing: true })
    session = await db.playbackSession.findUniqueOrThrow({ where: { id: started.session_id } })
    expect(session.maxPositionSeconds).toBe(58)
    expect(session.watchedSeconds).toBeGreaterThan(9)
    expect(await db.outboxEvent.count({ where: { type: 'playback.heartbeat' } })).toBe(2)

    expect((await hb({ position_seconds: -1, playing: true })).status).toBe(400)
  })

  it('the uploader sees who watched and how far; nobody else does', async () => {
    const video = await readyVideo()
    const slug = slugOf((await share(video.id)).body.shares[0].url)
    const viewer = await verifyRecipient(slug)
    const started = (await request(app).post(`/api/media/share/${slug}/playback`).set('Authorization', `Bearer ${viewer}`)).body
    await request(app).post(pathOf(started.heartbeat_url)).send({ position_seconds: 57, playing: true })
    await play(video.id, bob)

    const views = await request(app).get(`/api/media/videos/${video.id}/views`).set(await bearer(alice))
    expect(views.body.views.map((v: { viewer: { email: string } }) => v.viewer.email)).toEqual(['bob@companya.com', RECIPIENT])
    expect(views.body.views[1]).toMatchObject({ viewer: { kind: 'recipient' }, max_position_seconds: 57, completed: true })
    const shares = await request(app).get(`/api/media/videos/${video.id}/shares`).set(await bearer(alice))
    expect(shares.body.shares[0]).toMatchObject({ view_count: 1, max_position_seconds: 57 })

    expect((await request(app).get(`/api/media/videos/${video.id}/views`).set(await bearer(bob))).status).toBe(403)
    expect((await request(app).get(`/api/media/videos/${video.id}/views`).set(await bearer(mallory))).status).toBe(404)
  })
})

function rawEnv(): Record<string, string> {
  return {
    DATABASE_URL: 'postgresql://unused',
    AUTH_JWKS_URL: 'http://auth.test/auth/.well-known/jwks.json',
    AWS_REGION: 'us-east-1',
    AWS_ENDPOINT: 'http://storage.internal:8333',
    AWS_PRESIGN_ENDPOINT: 'http://localhost:8333',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    S3_RAW_BUCKET: 'raw',
    S3_HLS_BUCKET: 'hls',
    LOG_LEVEL: 'silent',
    PLAYBACK_TOKEN_SECRET: testConfig.PLAYBACK_TOKEN_SECRET,
  }
}
