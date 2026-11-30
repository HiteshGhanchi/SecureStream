import { describe, expect, it } from 'vitest'
import { AbortedError, parseProbe, PermanentError, ProcessError, run, transcodeArgs } from '../src/media'

const probeJson = (overrides: object = {}) =>
  JSON.stringify({
    streams: [
      { codec_type: 'video', width: 1920, height: 1080 },
      { codec_type: 'audio' },
    ],
    format: { duration: '12.480000' },
    ...overrides,
  })

describe('parseProbe', () => {
  it('reads duration, size and audio', () => {
    expect(parseProbe(probeJson(), 3600)).toEqual({ durationSeconds: 12.48, width: 1920, height: 1080, hasAudio: true })
  })

  it.each([
    ['no video stream', probeJson({ streams: [{ codec_type: 'audio' }] }), 'invalid_media'],
    ['only cover art', probeJson({ streams: [{ codec_type: 'video', width: 500, height: 500, disposition: { attached_pic: 1 } }] }), 'invalid_media'],
    ['no duration', probeJson({ format: {} }), 'invalid_media'],
    ['zero duration', probeJson({ format: { duration: '0' } }), 'invalid_media'],
    ['too long', probeJson({ format: { duration: '3601' } }), 'too_long'],
    ['not JSON', 'garbage', 'invalid_media'],
  ])('rejects %s permanently', (_name, json, code) => {
    try {
      parseProbe(json, 3600)
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(PermanentError)
      expect((err as PermanentError).code).toBe(code)
    }
  })
})

describe('transcodeArgs', () => {
  const args = transcodeArgs('/tmp/in', '/tmp/out', { segmentSeconds: 4, threads: 2 })
  const after = (flag: string) => args[args.indexOf(flag) + 1]

  it('never upscales and keeps even dimensions', () => {
    expect(after('-vf')).toBe("scale=-2:'trunc(min(720,ih)/2)*2'")
  })

  it('cuts segments of the configured length, each starting on a keyframe', () => {
    expect(after('-hls_time')).toBe('4')
    expect(after('-force_key_frames')).toBe('expr:gte(t,n_forced*4)')
    expect(after('-hls_playlist_type')).toBe('vod')
  })

  it('uses a profile that plays 720p everywhere and makes audio optional', () => {
    expect(after('-profile:v')).toBe('main')
    expect(args).toContain('0:a:0?')
    expect(args.at(-1)).toBe('/tmp/out/index.m3u8')
    expect(after('-hls_segment_filename')).toBe('/tmp/out/seg_%05d.ts')
  })
})

describe('run', () => {
  const node = process.execPath
  const signal = () => new AbortController().signal

  it('returns stdout', async () => {
    expect(await run(node, ['-e', 'process.stdout.write("hi")'], { signal: signal(), timeoutMs: 5000 })).toBe('hi')
  })

  it('reports a non-zero exit with the end of stderr', async () => {
    const err = await run(node, ['-e', 'console.error("boom"); process.exit(3)'], { signal: signal(), timeoutMs: 5000 }).catch((e) => e)
    expect(err).toBeInstanceOf(ProcessError)
    expect(err.message).toContain('code 3')
    expect(err.stderrTail).toContain('boom')
  })

  it('kills a process that runs past its timeout', async () => {
    const err = await run(node, ['-e', 'setTimeout(() => {}, 60000)'], { signal: signal(), timeoutMs: 200 }).catch((e) => e)
    expect(err).toBeInstanceOf(ProcessError)
    expect(err.message).toContain('timed out')
  })

  it('kills a process when cancelled', async () => {
    const controller = new AbortController()
    const pending = run(node, ['-e', 'setTimeout(() => {}, 60000)'], { signal: controller.signal, timeoutMs: 60000 })
    setTimeout(() => controller.abort(), 100)
    await expect(pending).rejects.toBeInstanceOf(AbortedError)
  })

  it('reports a missing binary', async () => {
    await expect(run('/no/such/ffmpeg', [], { signal: signal(), timeoutMs: 1000 })).rejects.toThrow('could not start')
  })
})
