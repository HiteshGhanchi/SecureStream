// Typed configuration, validated once at start-up. Names match media-service so both
// services read the same storage settings; nothing falls back to a silent default.

export interface StorageConfig {
  region: string
  /** Set for S3-compatible storage (SeaweedFS in dev); unset for AWS S3. */
  endpoint?: string
  accessKeyId: string
  secretAccessKey: string
  rawBucket: string
  hlsBucket: string
}

export interface Config {
  databaseUrl: string
  kafkaBrokers: string[]
  storage: StorageConfig
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>

export function loadConfig(env: Env = process.env): Config {
  const missing: string[] = []
  const required = (name: string): string => {
    const value = env[name]?.trim()
    if (!value) {
      missing.push(name)
      return ''
    }
    return value
  }

  const config: Config = {
    databaseUrl: required('DATABASE_URL'),
    kafkaBrokers: required('KAFKA_BROKERS')
      .split(',')
      .map((broker) => broker.trim())
      .filter(Boolean),
    storage: {
      region: required('AWS_REGION'),
      endpoint: env.AWS_ENDPOINT?.trim() || undefined,
      accessKeyId: required('AWS_ACCESS_KEY_ID'),
      secretAccessKey: required('AWS_SECRET_ACCESS_KEY'),
      rawBucket: required('S3_RAW_BUCKET'),
      hlsBucket: required('S3_HLS_BUCKET'),
    },
  }

  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variables: ${missing.join(', ')}`)
  }
  return config
}
