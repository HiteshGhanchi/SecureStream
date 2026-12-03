import 'dotenv/config'
import { createApp } from './app.js'
import { createVerifier, remoteKeySet } from './auth.js'
import { loadConfig } from './config.js'
import { createDb } from './db.js'
import { createLogger } from './log.js'
import { createSmtpMailer } from './mailer.js'
import { startMetricsServer } from './metrics.js'
import { createS3Storage } from './storage.js'
import { Tokens } from './tokens.js'

// Fails fast, listing every invalid variable, before connecting to anything.
const config = loadConfig()
const logger = createLogger('media-service', config.LOG_LEVEL)
const db = createDb(config.DATABASE_URL)

const app = createApp({
  config,
  db,
  storage: createS3Storage(config),
  verify: createVerifier(remoteKeySet(config.AUTH_JWKS_URL), config.JWT_ISSUER, config.JWT_AUDIENCE),
  tokens: new Tokens(config.PLAYBACK_TOKEN_SECRET),
  mailer: createSmtpMailer(config.SMTP_URL, config.MAIL_FROM),
  logger,
})
const metricsServer = config.METRICS_PORT ? startMetricsServer(config.METRICS_PORT) : undefined

const server = app.listen(config.PORT, '0.0.0.0', () => {
  logger.info({ port: config.PORT }, 'media-service listening')
})

function shutdown(signal: string): void {
  logger.info({ signal }, 'shutting down')
  metricsServer?.close()
  server.close(async () => {
    await db.$disconnect()
    process.exit(0)
  })
  // Do not hang forever on keep-alive connections.
  setTimeout(() => process.exit(1), 10_000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
