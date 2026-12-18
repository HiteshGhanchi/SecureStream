// Typed configuration, validated once at start-up. Storage names match media-service; the worker
// refuses to start, naming every missing or invalid variable, instead of guessing defaults for
// anything that has to match the rest of the system.
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { applyFileEnv } from './file-env'

const positiveInt = z.coerce.number().int().positive()

const schema = z.object({
  KAFKA_BROKERS: z
    .string()
    .transform((value) => value.split(',').map((b) => b.trim()).filter(Boolean))
    .pipe(z.array(z.string()).min(1)),
  KAFKA_CLIENT_ID: z.string().default('video-processor'),
  KAFKA_GROUP_ID: z.string().default('video-processor'),

  AWS_REGION: z.string().min(1),
  AWS_ENDPOINT: z.url().optional(),
  AWS_ACCESS_KEY_ID: z.string().min(1),
  AWS_SECRET_ACCESS_KEY: z.string().min(1),
  S3_RAW_BUCKET: z.string().min(1),
  S3_HLS_BUCKET: z.string().min(1),

  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFPROBE_PATH: z.string().default('ffprobe'),
  FFMPEG_THREADS: positiveInt.default(2),
  TEMP_DIR: z.string().default(path.join(os.tmpdir(), 'video-processor')),
  SEGMENT_SECONDS: positiveInt.max(10).default(4),
  MAX_DURATION_SECONDS: positiveInt.default(4 * 3600),
  TRANSCODE_TIMEOUT_SECONDS: positiveInt.default(2 * 3600),
  MAX_ATTEMPTS: positiveInt.max(10).default(3),
  RETRY_BASE_DELAY_MS: z.coerce.number().int().min(0).default(2000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  // Port for /metrics, /health and /ready (F11); unset means no server.
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
})

export type Config = z.infer<typeof schema>

export const SECRET_FILE_NAMES = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>

export function loadConfig(env: Env = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(applyFileEnv(env, SECRET_FILE_NAMES)).filter(([, v]) => v !== undefined && v.trim() !== ''))
  const result = schema.safeParse(cleaned)
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))]
    throw new ConfigError(`Missing or invalid environment variables: ${names.join(', ')}`)
  }
  return result.data
}
