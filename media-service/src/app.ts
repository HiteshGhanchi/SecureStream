import { randomUUID } from 'node:crypto'
import express from 'express'
import helmet from 'helmet'
import type { Logger } from 'pino'
import { pinoHttp } from 'pino-http'
import { requireAuth, type Verifier } from './auth.js'
import type { Config } from './config.js'
import type { Db } from './db.js'
import { errorHandler, notFoundHandler } from './errors.js'
import { createLogger } from './log.js'
import type { Mailer } from './mailer.js'
import { httpMetrics, markMount } from './metrics.js'
import { MOUNTS } from './mounts.js'
import { playbackRoutes } from './playback.js'
import { recipientRoutes, sharingRoutes } from './sharing.js'
import type { Storage } from './storage.js'
import type { Tokens } from './tokens.js'
import { videoRoutes } from './videos/routes.js'
import { usageRoutes } from './usage.js'

export interface AppDeps {
  config: Config
  db: Db
  storage: Storage
  verify: Verifier
  tokens: Tokens
  mailer: Mailer
  /** Defaults to JSON lines on stdout (log.ts); tests pass their own. */
  logger?: Logger
}

// Same rule as the gateway: keep a sane incoming request id, otherwise make one.
const VALID_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/

export function createApp({ config, db, storage, verify, tokens, mailer, logger }: AppDeps): express.Express {
  const app = express()

  app.disable('x-powered-by')
  // The gateway sets the browser-facing headers (and drops these); the same policy here is defence
  // for a request that reaches media-service directly. Responses are JSON, never documents. No HSTS:
  // that belongs at the TLS edge.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { 'default-src': ["'none'"], 'frame-ancestors': ["'none'"] },
      },
      strictTransportSecurity: false,
      crossOriginResourcePolicy: { policy: 'same-site' },
      xFrameOptions: { action: 'deny' },
    }),
  )
  app.use(httpMetrics())
  app.use(
    pinoHttp({
      logger: logger ?? createLogger('media-service', config.LOG_LEVEL),
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id']
        const id = typeof incoming === 'string' && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID()
        res.setHeader('X-Request-Id', id)
        return id
      },
      // request_id on every line of the request, as in the other services' logs.
      customProps: (req) => {
        const identity = (req as express.Request).identity
        const ids = { request_id: req.id }
        return identity ? { ...ids, company_id: identity.companyId, user_id: identity.userId } : ids
      },
      // Never log tokens or cookies.
      redact: ['req.headers.authorization', 'req.headers.cookie'],
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/ready' },
      // Playback tokens are credentials in the path: log the route, not the token.
      serializers: {
        req: (req: { method: string; url: string; id: unknown }) => ({
          id: req.id,
          method: req.method,
          url: req.url.replace(/(\/api\/media\/playback\/)[^/]+/, '$1[token]'),
        }),
      },
    }),
  )
  // Bodies are small JSON (the largest is a 5000-character description); the gateway caps at 64 KiB too.
  app.use(express.json({ limit: '64kb' }))

  // Liveness: the process is up.
  app.get('/health', (_req, res) => {
    res.status(200).json({ service: 'media-service', status: 'ok' })
  })

  // Readiness: the database answers.
  app.get('/ready', async (req, res) => {
    try {
      await db.$queryRaw`SELECT 1`
      res.status(200).json({ service: 'media-service', status: 'ok', database: 'up' })
    } catch (err) {
      req.log.warn({ err }, 'database not reachable')
      res.status(503).json({ service: 'media-service', status: 'unavailable', database: 'down' })
    }
  })

  const deps = { db, storage, config, tokens, mailer }
  // Public: the credential is the playback token in the path, or the recipient's viewer token.
  // Each mount records its path first, for the route label of the request metric (metrics.ts).
  // The list is also read by tests/openapi.test.ts, which compares the real routes with the spec.
  const mounted: { path: string; handlers: express.RequestHandler[] }[] = []
  app.locals['mounts'] = mounted
  const mount = (path: string, ...handlers: express.RequestHandler[]) => {
    mounted.push({ path, handlers })
    return app.use(path, markMount(path), ...handlers)
  }
  mount(MOUNTS.playback, playbackRoutes(deps))
  mount(MOUNTS.share, recipientRoutes(deps))
  // Everything else needs a valid access token (ADR 0002). Paths match the gateway prefix.
  mount(MOUNTS.videos, requireAuth(verify), videoRoutes(db, storage, config), sharingRoutes(deps))
  mount(MOUNTS.usage, requireAuth(verify), usageRoutes(db, config))

  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
