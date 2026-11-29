import { describe, expect, it } from 'vitest'
import { hlsObjectKey, hlsPlaylistKey } from '../src/s3'

describe('HLS object keys', () => {
  it('stores the playlist as a bucket-relative key, not a URL', () => {
    const key = hlsPlaylistKey('2f1c-video-id')
    expect(key).toBe('2f1c-video-id/playlist.m3u8')
    expect(key).not.toMatch(/^https?:/)
  })

  it('puts segments next to the playlist', () => {
    expect(hlsObjectKey('2f1c-video-id', 'playlist0.ts')).toBe('2f1c-video-id/playlist0.ts')
  })
})
