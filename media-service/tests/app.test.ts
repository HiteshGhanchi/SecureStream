// Everything that is decided before the database: ops endpoints, authentication, validation
// and upload limits. The database is a stub that fails the test if it is touched.
import { generateKeyPair, SignJWT } from 'jose'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { loadConfig, ConfigError } from '../src/config.js'
import type { Db } from '../src/db.js'
import { bearer, buildApp, FakeStorage, ISSUER, makeToken } from './helpers.js'

describe('ops endpoints', () => {
  it('GET /health returns ok without touching the database', async () => {
    const res = await request(buildApp()).get('/health')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ service: 'media-service', status: 'ok' })
  })

  it('GET /ready is 200 when the database answers and 503 when it does not', async () => {
    const up = { $queryRaw: async () => [1] } as unknown as Db
    const down = {
      $queryRaw: async () => {
        throw new Error('connection refused')
      },
    } as unknown as Db
    expect((await request(buildApp(up)).get('/ready')).status).toBe(200)
    const res = await request(buildApp(down)).get('/ready')
    expect(res.status).toBe(503)
    expect(res.body.database).toBe('down')
  })

  it('does not advertise Express and returns a request id', async () => {
    const res = await request(buildApp()).get('/health').set('X-Request-Id', 'abc-123')
    expect(res.headers['x-powered-by']).toBeUndefined()
    expect(res.headers['x-request-id']).toBe('abc-123')
  })

  it('sends the same security headers as the gateway, without HSTS', async () => {
    const res = await request(buildApp()).get('/health')
    expect(res.headers['content-security-policy']).toBe("default-src 'none';frame-ancestors 'none'")
    expect(res.headers['cross-origin-resource-policy']).toBe('same-site')
    expect(res.headers['x-frame-options']).toBe('DENY')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['strict-transport-security']).toBeUndefined()
  })

  it('refuses a JSON body over 64 KiB as invalid_body', async () => {
    const res = await request(buildApp())
      .post('/api/media/videos')
      .set(await bearer())
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ title: 'x'.repeat(70 * 1024) }))
    expect(res.status).toBe(413)
    expect(res.body.code).toBe('invalid_body')
  })

  it('replaces a malformed request id', async () => {
    const res = await request(buildApp()).get('/health').set('X-Request-Id', 'bad id with spaces')
    expect(res.headers['x-request-id']).not.toBe('bad id with spaces')
  })

  it('unknown paths are 404 with the standard error body', async () => {
    const res = await request(buildApp()).get('/api/test')
    expect(res.status).toBe(404)
    expect(res.body).toMatchObject({ code: 'not_found' })
  })
})

describe('authentication', () => {
  const app = buildApp()
  const list = (headers: Record<string, string> = {}) => request(app).get('/api/media/videos').set(headers)

  it('requires a bearer token', async () => {
    const res = await list()
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe('Bearer')
  })

  it.each([
    ['expired', { expiresIn: Math.floor(Date.now() / 1000) - 120 }, 'token_expired'],
    ['wrong audience', { audience: 'api-gateway' }, 'invalid_token'],
    ['wrong issuer', { issuer: 'someone-else' }, 'invalid_token'],
    ['wrong type', { typ: 'JWT' }, 'invalid_token'],
    ['non-integer user id', { sub: 'abc' }, 'invalid_token'],
  ])('rejects a token with %s', async (_name, options, code) => {
    const res = await list(await bearer(options))
    expect(res.status).toBe(401)
    expect(res.body.code).toBe(code)
  })

  it('rejects a token signed by another key', async () => {
    const { privateKey } = await generateKeyPair('RS256')
    const res = await list({ Authorization: `Bearer ${await makeToken({ key: privateKey })}` })
    expect(res.status).toBe(401)
  })

  it('rejects HS256 tokens', async () => {
    const token = await new SignJWT({ cid: 1 })
      .setProtectedHeader({ alg: 'HS256', kid: 'test-key', typ: 'at+jwt' })
      .setIssuer(ISSUER)
      .setAudience('media-service')
      .setSubject('10')
      .setJti('j')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('x'.repeat(32)))
    expect((await list({ Authorization: `Bearer ${token}` })).status).toBe(401)
  })

  it('ignores identity headers without a token', async () => {
    const res = await list({ 'X-User-Id': '10', 'X-Company-Id': '1' })
    expect(res.status).toBe(401)
  })
})

describe('upload validation', () => {
  const storage = new FakeStorage()
  const app = buildApp(undefined, storage)
  const start = async (body: object, role = 'creator') =>
    request(app).post('/api/media/videos/uploads').set(await bearer({ role })).send(body)
  const valid = { filename: 'demo.mp4', contentType: 'video/mp4', sizeBytes: 1000 }

  it('viewers cannot upload', async () => {
    const res = await start(valid, 'viewer')
    expect(res.status).toBe(403)
  })

  it.each([
    ['missing filename', { contentType: 'video/mp4', sizeBytes: 1 }],
    ['zero size', { ...valid, sizeBytes: 0 }],
    ['fractional size', { ...valid, sizeBytes: 1.5 }],
    ['title too long', { ...valid, title: 'x'.repeat(201) }],
  ])('rejects %s with 400', async (_name, body) => {
    const res = await start(body)
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('invalid_request')
  })

  it('rejects unsupported types with 415 and lists the allowed ones', async () => {
    const res = await start({ ...valid, filename: 'x.exe', contentType: 'application/x-msdownload' })
    expect(res.status).toBe(415)
    expect(res.body.details.allowed).toContain('video/mp4')
  })

  it('rejects files over the limit with 413', async () => {
    const res = await start({ ...valid, sizeBytes: 100 * 1024 * 1024 + 1 })
    expect(res.status).toBe(413)
    expect(storage.presigned).toEqual([])
  })

  it('rejects malformed JSON with 400', async () => {
    const res = await request(app)
      .post('/api/media/videos/uploads')
      .set(await bearer())
      .set('Content-Type', 'application/json')
      .send('{not json')
    expect(res.status).toBe(400)
  })

  it('treats a malformed video id as not found', async () => {
    const res = await request(app).get('/api/media/videos/not-a-uuid').set(await bearer())
    expect(res.status).toBe(404)
  })
})

describe('config', () => {
  it('lists every missing variable at once', () => {
    expect(() => loadConfig({})).toThrow(ConfigError)
    try {
      loadConfig({})
    } catch (err) {
      const message = (err as Error).message
      for (const name of ['DATABASE_URL', 'AUTH_JWKS_URL', 'AWS_REGION', 'S3_RAW_BUCKET']) {
        expect(message).toContain(name)
      }
    }
  })

  it('refuses to serve metrics on the app port', () => {
    const base = {
      DATABASE_URL: 'postgresql://x',
      AUTH_JWKS_URL: 'http://auth/jwks',
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'k',
      AWS_SECRET_ACCESS_KEY: 's',
      S3_RAW_BUCKET: 'raw',
      S3_HLS_BUCKET: 'hls',
      PLAYBACK_TOKEN_SECRET: 'x'.repeat(32),
    }
    expect(() => loadConfig({ ...base, PORT: '8002', METRICS_PORT: '8002' })).toThrow(/METRICS_PORT/)
    expect(loadConfig({ ...base, PORT: '8002', METRICS_PORT: '9464' }).METRICS_PORT).toBe(9464)
  })

  it('applies defaults and parses lists', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://x',
      AUTH_JWKS_URL: 'http://auth/jwks',
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'a',
      AWS_SECRET_ACCESS_KEY: 'b',
      S3_RAW_BUCKET: 'raw',
      S3_HLS_BUCKET: 'hls',
      ALLOWED_CONTENT_TYPES: 'video/mp4, video/webm',
      AWS_ENDPOINT: '',
      PLAYBACK_TOKEN_SECRET: 'x'.repeat(32),
    })
    expect(config.PORT).toBe(8002)
    expect(config.JWT_AUDIENCE).toBe('media-service')
    expect(config.ALLOWED_CONTENT_TYPES).toEqual(['video/mp4', 'video/webm'])
    expect(config.AWS_ENDPOINT).toBeUndefined()
  })
})
