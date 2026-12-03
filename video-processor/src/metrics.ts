// Prometheus metrics (F11, ADR 0011). Served with /health and /ready on their own port
// (METRICS_PORT, off unless set). Labels are fixed enumerations only: video, company and request
// ids stay in the logs (tests/job.test.ts checks this).
import { createServer, type Server } from 'node:http'
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client'

export const registry = new Registry()
collectDefaultMetrics({ register: registry })

export const jobs = new Counter({
  name: 'securestream_transcode_jobs_total',
  help: 'video.uploaded events handled, by outcome.',
  labelNames: ['outcome'] as const,
  registers: [registry],
})
export const failures = new Counter({
  name: 'securestream_transcode_failures_total',
  help: 'Videos that could not be processed, by failure code.',
  labelNames: ['code'] as const,
  registers: [registry],
})
export const retries = new Counter({
  name: 'securestream_transcode_retries_total',
  help: 'Processing attempts that failed and were retried.',
  registers: [registry],
})
export const stageSeconds = new Histogram({
  name: 'securestream_transcode_stage_seconds',
  help: 'Time spent in each processing stage.',
  labelNames: ['stage'] as const,
  buckets: [1, 2, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200],
  registers: [registry],
})
export const realtimeFactor = new Histogram({
  name: 'securestream_transcode_realtime_factor',
  help: 'Transcode seconds per second of video (below 1 is faster than real time).',
  buckets: [0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 5],
  registers: [registry],
})
export const inProgress = new Gauge({
  name: 'securestream_transcode_in_progress',
  help: 'Videos being processed right now.',
  registers: [registry],
})
inProgress.set(0)

/** Times `work` into the stage histogram, whether it succeeds or throws. */
export async function timed<T>(stage: 'download' | 'probe' | 'transcode' | 'upload', work: () => Promise<T>): Promise<T> {
  const end = stageSeconds.startTimer({ stage })
  try {
    return await work()
  } finally {
    end()
  }
}

/** GET /metrics, /health, and /ready (decided by `ready`). */
export function startMetricsServer(port: number, ready: () => boolean): Server {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
    } else if (path === '/metrics') {
      registry
        .metrics()
        .then((body) => res.writeHead(200, { 'Content-Type': registry.contentType }).end(body))
        .catch(() => res.writeHead(500).end())
    } else if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}')
    } else if (path === '/ready') {
      const ok = ready()
      res
        .writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' })
        .end(ok ? '{"status":"ok"}' : '{"status":"unavailable"}')
    } else {
      res.writeHead(404).end()
    }
  })
  server.on('error', (err) => {
    // A taken port is a configuration mistake: say so and stop, rather than run without metrics.
    console.error(JSON.stringify({ level: 'fatal', msg: 'metrics server failed', port, error: String(err) }))
    process.exit(1)
  })
  server.listen(port, '0.0.0.0')
  return server
}
