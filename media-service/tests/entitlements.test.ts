// The plan's limits from the access token (ADR 0010), and the upload ceiling they give.
import { describe, expect, it } from 'vitest'
import { maxUploadBytes } from '../src/usage.js'
import { FREE_ENT, makeToken, testConfig, verify } from './helpers.js'

describe('entitlements claim', () => {
  it('is read from the token', async () => {
    const identity = await verify(await makeToken({ ent: { storage_bytes: null, active_links: 3 } }))
    expect(identity.entitlements).toEqual({ ...FREE_ENT, storage_bytes: null, active_links: 3 })
  })

  it('is null for a token from before F10, so only global limits apply', async () => {
    expect((await verify(await makeToken())).entitlements).toBeNull()
  })

  it('is null when malformed, never a crash or a guess', async () => {
    const identity = await verify(await makeToken({ extra: { ent: { v: 2, storage_bytes: 'lots' } } }))
    expect(identity.entitlements).toBeNull()
  })
})

describe('maxUploadBytes', () => {
  it('uses the plan maximum below the global ceiling', () => {
    expect(maxUploadBytes({ ...FREE_ENT, max_upload_bytes: 1000 }, testConfig)).toEqual({ max: 1000, reason: 'plan' })
  })

  it('never goes above the global ceiling', () => {
    const huge = { ...FREE_ENT, max_upload_bytes: testConfig.MAX_UPLOAD_BYTES * 10 }
    expect(maxUploadBytes(huge, testConfig)).toEqual({ max: testConfig.MAX_UPLOAD_BYTES, reason: 'global' })
    expect(maxUploadBytes(null, testConfig)).toEqual({ max: testConfig.MAX_UPLOAD_BYTES, reason: 'global' })
  })
})
