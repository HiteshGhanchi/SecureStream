// Prometheus metrics (F11, ADR 0011). Served on their own port (METRICS_PORT, off unless set),
// never on the app port. Labels are fixed enumerations only: company, user, video and request ids
// stay in the logs (tests/metrics.test.ts checks this).
import { createServer, type Server } from 'node:http'
import { Counter, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client'
import type { Request, RequestHandler, Response } from 'express'

export const registry = new Registry()
collectDefaultMetrics({ register: registry })

// Named after the OpenTelemetry HTTP semantic convention; the same metric as auth and the gateway.
export const httpDuration = new Histogram({
  name: 'http_server_request_duration_seconds',
  help: 'Duration of HTTP requests handled by this service.',
  labelNames: ['method', 'route', 'status_class'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30],
  registers: [registry],
})

export const planLimitRefusals = new Counter({
  name: 'securestream_plan_limit_refusals_total',
  help: "Requests refused because the company's plan limit was reached.",
  labelNames: ['limit'] as const,
  registers: [registry],
})
export const uploadsStarted = new Counter({
  name: 'securestream_uploads_started_total',
  help: 'Uploads started (presigned upload issued).',
  registers: [registry],
})
export const uploadsCompleted = new Counter({
  name: 'securestream_uploads_completed_total',
  help: 'Uploads completed and queued for processing.',
  registers: [registry],
})
export const playbackStarts = new Counter({
  name: 'securestream_playback_starts_total',
  help: 'Playback sessions started, by viewer kind and whether they counted as a view.',
  labelNames: ['viewer', 'counted'] as const,
  registers: [registry],
})

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'])
const QUIET_PATHS = new Set(['/health', '/ready'])

export const methodLabel = (method: string) => (METHODS.has(method) ? method : '_OTHER')
export const statusClass = (status: number) => (status >= 100 && status < 600 ? `${Math.floor(status / 100)}xx` : '5xx')

/**
 * Records where a router is mounted. Express restores `req.baseUrl` when a handler fails with
 * next(err), so it cannot be read when the response finishes; this keeps it in res.locals.
 */
export const markMount =
  (base: string): RequestHandler =>
  (_req, res, next) => {
    res.locals['routeBase'] = base
    next()
  }

/** The route template (`/api/media/videos/:id`), `<mount>/*` when no route matched, or `unmatched`. */
export function routeLabel(req: Request, res: Response): string {
  const base = typeof res.locals['routeBase'] === 'string' ? (res.locals['routeBase'] as string) : ''
  const path: unknown = req.route?.path
  if (typeof path === 'string') {
    const full = `${base}${path}`.replace(/\/+$/, '')
    return full === '' ? '/' : full
  }
  return base ? `${base}/*` : 'unmatched'
}

export function httpMetrics(): RequestHandler {
  return (req, res, next) => {
    if (QUIET_PATHS.has(req.path)) return next()
    const end = httpDuration.startTimer()
    res.on('finish', () => {
      end({ method: methodLabel(req.method), route: routeLabel(req, res), status_class: statusClass(res.statusCode) })
    })
    next()
  }
}

/**
 * A small HTTP server on its own port: GET /metrics, plus /health and /ready (for the worker
 * processes, which have no other HTTP server). `ready` decides /ready's answer.
 */
export function startMetricsServer(port: number, ready: () => boolean = () => true): Server {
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
