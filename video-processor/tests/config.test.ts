import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../src/config'

const VALID = {
  KAFKA_BROKERS: 'kafka:9094, kafka2:9094',
  AWS_REGION: 'us-east-1',
  AWS_ENDPOINT: 'http://object-storage:8333',
  AWS_ACCESS_KEY_ID: 'key',
  AWS_SECRET_ACCESS_KEY: 'secret',
  S3_RAW_BUCKET: 'securestream-raw',
  S3_HLS_BUCKET: 'securestream-media',
}

describe('loadConfig', () => {
  it('reads every setting and applies defaults', () => {
    const config = loadConfig(VALID)
    expect(config.KAFKA_BROKERS).toEqual(['kafka:9094', 'kafka2:9094'])
    expect(config.S3_HLS_BUCKET).toBe('securestream-media')
    expect(config.SEGMENT_SECONDS).toBe(4)
    expect(config.MAX_ATTEMPTS).toBe(3)
    expect(config.KAFKA_GROUP_ID).toBe('video-processor')
  })

  it('no longer needs a database', () => {
    expect(loadConfig(VALID)).not.toHaveProperty('DATABASE_URL')
  })

  it('treats AWS_ENDPOINT as optional (real AWS S3)', () => {
    const { AWS_ENDPOINT: _, ...withoutEndpoint } = VALID
    expect(loadConfig(withoutEndpoint).AWS_ENDPOINT).toBeUndefined()
  })

  it('lists every missing variable instead of falling back to defaults', () => {
    expect(() => loadConfig({})).toThrow(ConfigError)
    expect(() => loadConfig({})).toThrow(
      'Missing or invalid environment variables: KAFKA_BROKERS, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, S3_RAW_BUCKET, S3_HLS_BUCKET',
    )
  })

  it('treats blank values as missing and rejects bad numbers', () => {
    expect(() => loadConfig({ ...VALID, S3_HLS_BUCKET: '  ' })).toThrow('S3_HLS_BUCKET')
    expect(() => loadConfig({ ...VALID, SEGMENT_SECONDS: '30' })).toThrow('SEGMENT_SECONDS')
  })
})
