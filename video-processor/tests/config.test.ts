import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../src/config'

const VALID = {
  DATABASE_URL: 'postgresql://postgres:postgres@media-postgres:5432/mediastream_db',
  KAFKA_BROKERS: 'kafka:9094, kafka2:9094',
  AWS_REGION: 'us-east-1',
  AWS_ENDPOINT: 'http://object-storage:8333',
  AWS_ACCESS_KEY_ID: 'key',
  AWS_SECRET_ACCESS_KEY: 'secret',
  S3_RAW_BUCKET: 'securestream-raw',
  S3_HLS_BUCKET: 'securestream-media',
}

describe('loadConfig', () => {
  it('reads every setting', () => {
    const config = loadConfig(VALID)
    expect(config.databaseUrl).toBe(VALID.DATABASE_URL)
    expect(config.kafkaBrokers).toEqual(['kafka:9094', 'kafka2:9094'])
    expect(config.storage).toEqual({
      region: 'us-east-1',
      endpoint: 'http://object-storage:8333',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      rawBucket: 'securestream-raw',
      hlsBucket: 'securestream-media',
    })
  })

  it('treats AWS_ENDPOINT as optional (real AWS S3)', () => {
    const { AWS_ENDPOINT: _, ...withoutEndpoint } = VALID
    expect(loadConfig(withoutEndpoint).storage.endpoint).toBeUndefined()
  })

  it('lists every missing variable instead of falling back to defaults', () => {
    expect(() => loadConfig({})).toThrow(ConfigError)
    expect(() => loadConfig({})).toThrow(
      'DATABASE_URL, KAFKA_BROKERS, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, S3_RAW_BUCKET, S3_HLS_BUCKET',
    )
  })

  it('treats blank values as missing', () => {
    expect(() => loadConfig({ ...VALID, S3_HLS_BUCKET: '  ' })).toThrow('S3_HLS_BUCKET')
  })
})
