// Typed configuration, validated once at start-up: a missing or malformed variable stops the
// process with a list of every problem instead of failing on the first request.
import { z } from 'zod'
import { applyFileEnv } from './file-env.js'

const csv = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  )

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8002),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Port that serves Prometheus metrics (F11); unset means no metrics server. Never the app port.
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  DATABASE_URL: z.string().min(1),

  // Access tokens from auth (ADR 0002).
  AUTH_JWKS_URL: z.url(),
  JWT_ISSUER: z.string().default('securestream-auth'),
  JWT_AUDIENCE: z.string().default('media-service'),

  // Object storage (SeaweedFS in dev, S3 later). Names shared with video-processor.
  AWS_REGION: z.string().min(1),
  // Address media-service uses for storage calls. Unset for AWS S3.
  AWS_ENDPOINT: z.url().optional(),
  // Address browsers use for presigned uploads, when it differs (dev: localhost vs container name).
  AWS_PRESIGN_ENDPOINT: z.url().optional(),
  AWS_ACCESS_KEY_ID: z.string().min(1),
  AWS_SECRET_ACCESS_KEY: z.string().min(1),
  S3_RAW_BUCKET: z.string().min(1),
  S3_HLS_BUCKET: z.string().min(1),

  // Uploads. The global ceiling: each plan's own maximum (the token's `ent`) applies below it.
  // 5 GB is the most a single presigned POST takes (verified against SeaweedFS in F4).
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 ** 3),
  ALLOWED_CONTENT_TYPES: csv.default(['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska']),
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  // Lifetime of the presigned poster and thumbnail URLs in API responses.
  IMAGE_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),

  // Playback and share links (ADR 0005). One secret signs playback tokens and recipient viewer
  // tokens and keys the one-time-code hashes, each with its own derived key.
  PLAYBACK_TOKEN_SECRET: z.string().min(32),
  // Public addresses, for URLs handed to browsers and written in emails.
  PUBLIC_API_BASE_URL: z.url().default('http://localhost:8001'),
  PUBLIC_APP_URL: z.url().default('http://localhost:5173'),
  PLAYBACK_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),
  // Presigned segment URLs cannot be recalled: this bounds how long a revoked recipient can keep
  // fetching segments they already had. Players reload the playlist when a segment URL expires.
  SEGMENT_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  VIEWER_TOKEN_TTL_SECONDS: z.coerce.number().int().min(300).max(86400).default(4 * 3600),
  SHARE_CODE_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  SHARE_CODE_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  SHARE_CODES_PER_HOUR: z.coerce.number().int().min(1).max(50).default(5),
  SHARE_CODE_RESEND_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  // A playback started again by the same viewer within this window does not count as another view.
  VIEW_DEDUPE_MINUTES: z.coerce.number().int().min(0).max(1440).default(30),
  HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(120).default(10),

  // Email (Mailpit in dev).
  SMTP_URL: z.string().default('smtp://localhost:1025'),
  MAIL_FROM: z.string().default('SecureStream <no-reply@securestream.local>'),
})

// The worker process (outbox relay and processor-result consumer) also needs Kafka.
const workerSchema = schema.extend({
  KAFKA_BROKERS: csv.pipe(z.array(z.string()).min(1)),
  KAFKA_CLIENT_ID: z.string().default('media-service'),
  RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  RELAY_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(500),
  // Published outbox rows and processed event ids are kept this long, then deleted.
  EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
  // The video processor's consumer group (its KAFKA_GROUP_ID), for the transcode-queue lag metric.
  PROCESSOR_GROUP_ID: z.string().default('video-processor'),
})

// Metrics are never served on the app port (ADR 0011).
const differentPorts = (c: { PORT: number; METRICS_PORT?: number | undefined }) => c.METRICS_PORT !== c.PORT
const portMessage = { message: 'METRICS_PORT must differ from PORT', path: ['METRICS_PORT'] }
const appSchema = schema.refine(differentPorts, portMessage)

export type Config = z.infer<typeof schema>
export type WorkerConfig = z.infer<typeof workerSchema>

export const SECRET_FILE_NAMES = ['DATABASE_URL', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'PLAYBACK_TOKEN_SECRET'] as const

export class ConfigError extends Error {}

function parse<T extends z.ZodType>(target: T, env: Record<string, string | undefined>): z.infer<T> {
  // Treat empty strings as unset, so `FOO=` in an env file means "use the default".
  const cleaned = Object.fromEntries(Object.entries(applyFileEnv(env, SECRET_FILE_NAMES)).filter(([, value]) => value !== undefined && value !== ''))
  const result = target.safeParse(cleaned)
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    throw new ConfigError(`Invalid configuration:\n  ${problems.join('\n  ')}`)
  }
  return result.data
}

export const loadConfig = (env: Record<string, string | undefined> = process.env): Config => parse(appSchema, env)

export const loadWorkerConfig = (env: Record<string, string | undefined> = process.env): WorkerConfig =>
  parse(workerSchema, env)
