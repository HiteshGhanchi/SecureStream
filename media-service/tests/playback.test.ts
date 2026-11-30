import { describe, expect, it } from 'vitest'
import type { ShareLink } from '../src/generated/prisma/client.js'
import { linkStatus, rewriteMaster, rewriteMedia } from '../src/playback.js'
import { topicFor } from '../src/relay.js'
import { maskEmail, newSlug } from '../src/sharing.js'
import { TokenError, Tokens } from '../src/tokens.js'

const MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '#EXT-X-STREAM-INF:BANDWIDTH=5981407,RESOLUTION=1920x1080',
  '1080p/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=507599,RESOLUTION=640x360',
  '360p/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1x1',
  'https://evil.example/steal.m3u8',
].join('\n')

describe('playlist rewriting', () => {
  it('keeps only variants the video has, dropping any other URI', () => {
    const out = rewriteMaster(MASTER, new Set(['1080p', '360p']))
    expect(out).toContain('1080p/index.m3u8')
    expect(out).toContain('360p/index.m3u8')
    expect(out).not.toContain('evil')
    expect(rewriteMaster(MASTER, new Set(['360p']))).not.toContain('1080p/index.m3u8')
  })

  it('replaces every segment with a signed URL and drops anything else', async () => {
    const media = ['#EXTM3U', '#EXTINF:4.0,', 'seg_00000.ts', '#EXTINF:4.0,', 'seg_00001.ts', '../../raw/1/x', '#EXT-X-ENDLIST'].join('\n')
    const out = await rewriteMedia(media, async (s) => `https://storage/${s}?sig=1`)
    expect(out.split('\n')).toEqual([
      '#EXTM3U',
      '#EXTINF:4.0,',
      'https://storage/seg_00000.ts?sig=1',
      '#EXTINF:4.0,',
      'https://storage/seg_00001.ts?sig=1',
      '#EXT-X-ENDLIST',
    ])
  })
})

describe('link status', () => {
  const link = (overrides: Partial<ShareLink> = {}) =>
    ({ revokedAt: null, expiresAt: null, maxViews: null, viewCount: 0, ...overrides }) as ShareLink
  const ready = { status: 'ready' as const }

  it('is active by default and reports why it is not', () => {
    expect(linkStatus(link(), ready)).toBe('active')
    expect(linkStatus(link({ revokedAt: new Date() }), ready)).toBe('revoked')
    expect(linkStatus(link({ expiresAt: new Date(Date.now() - 1000) }), ready)).toBe('expired')
    expect(linkStatus(link({ maxViews: 2, viewCount: 2 }), ready)).toBe('exhausted')
    expect(linkStatus(link(), { status: 'processing' })).toBe('unavailable')
    expect(linkStatus(link(), null)).toBe('unavailable')
  })

  it('revocation wins over everything else', () => {
    expect(linkStatus(link({ revokedAt: new Date(), expiresAt: new Date(0), maxViews: 1, viewCount: 5 }), ready)).toBe('revoked')
  })
})

describe('slugs and masking', () => {
  it('slugs are 12 base62 characters and do not repeat', () => {
    const slugs = Array.from({ length: 2000 }, () => newSlug())
    expect(slugs.every((s) => /^[0-9A-Za-z]{12}$/.test(s))).toBe(true)
    expect(new Set(slugs).size).toBe(slugs.length)
  })

  it('masks the local part of an email', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j******@example.com')
    expect(maskEmail('a@b.io')).toBe('a*@b.io')
  })
})

describe('tokens', () => {
  const tokens = new Tokens('a'.repeat(40))
  const claims = { sid: 's', vid: 'v', cid: 1, kind: 'recipient' as const, lid: 'l' }

  it('round-trips playback and viewer tokens', async () => {
    const { token } = await tokens.signPlayback(claims, 60)
    expect(await tokens.verifyPlayback(token)).toEqual(claims)
    const viewer = await tokens.signViewer({ lid: 'l', vid: 'v', cid: 1, email: 'r@x.io' }, 60)
    expect(await tokens.verifyViewer(viewer.token)).toEqual({ lid: 'l', vid: 'v', cid: 1, email: 'r@x.io' })
  })

  it('never accepts one kind of token as the other', async () => {
    const playback = (await tokens.signPlayback(claims, 60)).token
    const viewer = (await tokens.signViewer({ lid: 'l', vid: 'v', cid: 1, email: 'r@x.io' }, 60)).token
    await expect(tokens.verifyViewer(playback)).rejects.toBeInstanceOf(TokenError)
    await expect(tokens.verifyPlayback(viewer)).rejects.toBeInstanceOf(TokenError)
  })

  it('rejects tokens from another secret, tampered tokens, and flags expiry', async () => {
    const other = new Tokens('b'.repeat(40))
    await expect(tokens.verifyPlayback((await other.signPlayback(claims, 60)).token)).rejects.toMatchObject({ expired: false })
    const token = (await tokens.signPlayback(claims, 60)).token
    const [h, p, s] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), cid: 2 })).toString('base64url')
    await expect(tokens.verifyPlayback(`${h}.${forged}.${s}`)).rejects.toBeInstanceOf(TokenError)
    const expired = (await tokens.signPlayback(claims, -10)).token
    await expect(tokens.verifyPlayback(expired)).rejects.toMatchObject({ expired: true })
  })

  it('code hashes are keyed and bound to the link', () => {
    const hash = tokens.hashCode('link-1', '123456')
    expect(tokens.codeMatches('link-1', '123456', hash)).toBe(true)
    expect(tokens.codeMatches('link-1', '123457', hash)).toBe(false)
    expect(tokens.codeMatches('link-2', '123456', hash)).toBe(false)
    expect(new Tokens('b'.repeat(40)).codeMatches('link-1', '123456', hash)).toBe(false)
  })
})

describe('relay topics', () => {
  it('sends playback events to playback.events and video events to their own topic', () => {
    expect(topicFor('playback.heartbeat')).toBe('playback.events')
    expect(topicFor('playback.started')).toBe('playback.events')
    expect(topicFor('video.uploaded')).toBe('video.uploaded')
  })
})
