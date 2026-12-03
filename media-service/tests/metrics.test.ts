// Request metrics and log fields (F11): route labels are templates even on error paths, unknown
// paths are folded, tokens never reach a label, /metrics is not on the app port, and no metric
// has an identifying label.
import { Writable } from 'node:stream'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { createLogger } from '../src/log.js'
import { httpDuration, registry, startMetricsServer } from '../src/metrics.js'
import { pino } from 'pino'
import { consumerLag, registerPipelineGauges } from '../src/pipeline-metrics.js'
import { bearer, buildApp, FakeMailer, FakeStorage, testConfig, tokens, verify } from './helpers.js'

const FORBIDDEN_LABELS = ['company_id', 'user_id', 'video_id', 'request_id', 'email', 'path', 'error', 'token']

async function requests(route: string, statusClass: string, method = 'GET'): Promise<number> {
  const metric = await httpDuration.get()
  const sample = metric.values.find((v) => {
    const labels = v.labels as Record<string, string | number | undefined>
    return (
      v.metricName === 'http_server_request_duration_seconds_count' &&
      labels['route'] === route &&
      labels['status_class'] === statusClass &&
      labels['method'] === method
    )
  })
  return sample?.value ?? 0
}

const emptyDb = { video: { findFirst: async () => null } } as unknown as Db

describe('request metrics', () => {
  it('labels a 404 thrown inside a mounted router with the route template', async () => {
    const before = await requests('/api/media/videos/:id', '4xx')
    const res = await request(buildApp(emptyDb))
      .get('/api/media/videos/0190a3b4-0000-7000-8000-000000000001')
      .set(await bearer())
    expect(res.status).toBe(404)
    expect(await requests('/api/media/videos/:id', '4xx')).toBe(before + 1)
  })

  it('folds unknown paths into unmatched', async () => {
    const before = await requests('unmatched', '4xx')
    expect((await request(buildApp()).get('/no/such/path')).status).toBe(404)
    expect(await requests('unmatched', '4xx')).toBe(before + 1)
  })

  it('labels playback requests with :token, never the token', async () => {
    const before = await requests('/api/media/playback/:token/master.m3u8', '4xx')
    const res = await request(buildApp()).get('/api/media/playback/not-a-real-token-abc/master.m3u8')
    expect(res.status).toBe(401)
    expect(await requests('/api/media/playback/:token/master.m3u8', '4xx')).toBe(before + 1)
    expect(await registry.metrics()).not.toContain('not-a-real-token-abc')
  })

  it('does not count health checks or serve /metrics on the app port', async () => {
    const app = buildApp()
    await request(app).get('/health')
    expect(await requests('/health', '2xx')).toBe(0)
    expect((await request(app).get('/metrics')).status).toBe(404)
    expect((await request(app).get('/api/media/metrics')).status).toBe(404)
  })

  it('has no identifying labels', async () => {
    for (const metric of await registry.getMetricsAsJSON()) {
      for (const value of metric.values) {
        const names = Object.keys(value.labels ?? {})
        expect(names.filter((n) => FORBIDDEN_LABELS.includes(n)), metric.name).toEqual([])
      }
    }
  })
})

describe('metrics server', () => {
  it('serves /metrics, /health and /ready on its own port', async () => {
    let ready = false
    const server = startMetricsServer(0, () => ready)
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as { port: number }
    try {
      const metrics = await fetch(`http://127.0.0.1:${port}/metrics`)
      expect(metrics.status).toBe(200)
      expect(await metrics.text()).toContain('http_server_request_duration_seconds')
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
      expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(503)
      ready = true
      expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(200)
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404)
    } finally {
      server.close()
    }
  })
})

describe('log lines', () => {
  it('have ts, a level word, the service and request_id', async () => {
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(...String(chunk).trim().split('\n'))
        done()
      },
    })
    const app = createApp({
      config: testConfig,
      db: emptyDb,
      storage: new FakeStorage(),
      verify,
      tokens,
      mailer: new FakeMailer(),
      logger: createLogger('media-service', 'info', sink),
    })
    await request(app).get('/no/such/path').set('X-Request-Id', 'rid-log-1')
    const line = lines.map((l) => JSON.parse(l)).find((l) => l.request_id === 'rid-log-1')
    expect(line).toMatchObject({ level: 'info', service: 'media-service', request_id: 'rid-log-1' })
    expect(new Date(line.ts).toISOString()).toBe(line.ts)
    expect(line.req.url).toBe('/no/such/path')

    await request(app).get('/api/media/playback/secret-playback-token/master.m3u8').set('X-Request-Id', 'rid-log-2')
    const playback = lines.map((l) => JSON.parse(l)).find((l) => l.request_id === 'rid-log-2')
    expect(playback.req.url).toBe('/api/media/playback/[token]/master.m3u8')
    expect(lines.join('\n')).not.toContain('secret-playback-token')
  })
})

describe('pipeline gauges', () => {
  it('show no value while the database fails, and the failure is counted once per scrape', async () => {
    let calls = 0
    const failingDb = {
      $queryRaw: async () => {
        calls++
        throw new Error('database down')
      },
    } as unknown as Db
    registerPipelineGauges(failingDb, undefined, pino({ level: 'silent' }))
    await registry.metrics()
    // The error counter is serialised before the gauges, so a failure shows on the next scrape.
    const text = await registry.metrics()
    expect(text).toMatch(/^securestream_outbox_oldest_unpublished_age_seconds nan$/im)
    expect(text).toMatch(/^securestream_outbox_unpublished nan$/im)
    expect(text).not.toMatch(/^securestream_videos\{/m)
    expect(text).toMatch(/^securestream_monitor_errors_total\{source="db"\} [12]$/m)
    // One query (and one counted failure) per scrape, shared by the three gauges.
    expect(calls).toBe(2)
  })
})

describe('consumer lag', () => {
  it('sums high minus committed, counting uncommitted partitions from the low watermark', () => {
    const watermarks = [
      { partition: 0, high: '10', low: '0' },
      { partition: 1, high: '7', low: '3' },
      { partition: 2, high: '5', low: '5' },
    ]
    expect(consumerLag([{ partition: 0, offset: '8' }, { partition: 1, offset: '-1' }], watermarks)).toBe(2 + 4 + 0)
    expect(consumerLag([], [])).toBe(0)
  })
})
