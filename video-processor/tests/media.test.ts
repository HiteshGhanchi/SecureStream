import { describe, expect, it } from 'vitest'
import {
  AbortedError,
  imageArgs,
  INPUT_WHITELIST,
  parseMasterPlaylist,
  parseProbe,
  PermanentError,
  posterTime,
  ProcessError,
  run,
  selectVariants,
  transcodeArgs,
} from '../src/media'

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
    ['wider than 8K', probeJson({ streams: [{ codec_type: 'video', width: 8200, height: 100 }] }), 'invalid_media'],
    ['more pixels than 8K', probeJson({ streams: [{ codec_type: 'video', width: 8192, height: 8192 }] }), 'invalid_media'],
    ['too many streams', probeJson({ streams: [{ codec_type: 'video', width: 640, height: 360 }, ...Array(32).fill({ codec_type: 'audio' })] }), 'invalid_media'],
    ['over 240 fps', probeJson({ streams: [{ codec_type: 'video', width: 640, height: 360, avg_frame_rate: '1000/1' }] }), 'invalid_media'],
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

describe('selectVariants', () => {
  const names = (w: number, h: number) => selectVariants(w, h).map((v) => `${v.name} ${v.width}x${v.height}`)

  it('keeps every rung at or below the source', () => {
    expect(names(1920, 1080)).toEqual(['1080p 1920x1080', '720p 1280x720', '360p 640x360'])
    expect(names(3840, 2160)).toEqual(['1080p 1920x1080', '720p 1280x720', '360p 640x360'])
  })

  it('never upscales', () => {
    expect(names(1280, 720)).toEqual(['720p 1280x720', '360p 640x360'])
    expect(names(1600, 900)).toEqual(['720p 1280x720', '360p 640x360'])
    expect(names(640, 360)).toEqual(['360p 640x360'])
  })

  it('gives a small source one rendition at its own size', () => {
    expect(names(320, 240)).toEqual(['240p 320x240'])
    expect(names(321, 181)).toEqual(['180p 318x180'])
    expect(selectVariants(320, 240)[0]!.maxrateKbps).toBe(600)
  })

  it('handles portrait video by its shorter side', () => {
    expect(names(1080, 1920)).toEqual(['1080p 1080x1920', '720p 720x1280', '360p 360x640'])
  })

  it('keeps every dimension even', () => {
    for (const [w, h] of [[1918, 1078], [853, 480], [1000, 1777], [999, 361]] as const) {
      for (const v of selectVariants(w, h)) {
        expect(v.width % 2).toBe(0)
        expect(v.height % 2).toBe(0)
      }
    }
  })
})

describe('parseProbe limits', () => {
  it('accepts 8K at 60 fps and an NTSC rate', () => {
    const uhd = probeJson({ streams: [{ codec_type: 'video', width: 7680, height: 4320, avg_frame_rate: '60/1' }] })
    expect(parseProbe(uhd, 3600).width).toBe(7680)
    const ntsc = probeJson({ streams: [{ codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '30000/1001' }] })
    expect(parseProbe(ntsc, 3600).height).toBe(1080)
  })

  it('accepts a browser recording whose timebase looks like 1000 fps', () => {
    // MediaRecorder WebM: r_frame_rate is the 1 ms timebase, the real rate is unknown (0/0).
    const recorded = probeJson({ streams: [{ codec_type: 'video', width: 1280, height: 720, r_frame_rate: '1000/1', avg_frame_rate: '0/0' }] })
    expect(parseProbe(recorded, 3600).width).toBe(1280)
  })
})

describe('transcodeArgs', () => {
  const variants = selectVariants(1920, 1080)
  const args = transcodeArgs('/tmp/in', '/tmp/out', variants, true, { segmentSeconds: 4, threads: 2 })
  const after = (flag: string) => args[args.indexOf(flag) + 1]

  it('reads the source only as a local mp4, mov, webm or mkv file', () => {
    const i = args.indexOf('-i')
    expect(args.slice(i - INPUT_WHITELIST.length, i)).toEqual(INPUT_WHITELIST)
    const images = imageArgs('/in', '/out', 100)
    const j = images.indexOf('-i')
    expect(images.slice(j - INPUT_WHITELIST.length, j)).toEqual(INPUT_WHITELIST)
  })

  it('scales each rendition from one decoded source', () => {
    expect(after('-filter_complex')).toBe(
      '[0:v]split=3[v0in][v1in][v2in];[v0in]scale=1920:1080[v0];[v1in]scale=1280:720[v1];[v2in]scale=640:360[v2]',
    )
    expect(args.filter((a) => a === '0:a:0')).toHaveLength(3)
  })

  it('caps each rendition at its rung bitrate', () => {
    expect(after('-maxrate:v:0')).toBe('6000k')
    expect(after('-bufsize:v:0')).toBe('12000k')
    expect(after('-maxrate:v:2')).toBe('900k')
  })

  it('aligns keyframes with segments and writes a master playlist', () => {
    expect(after('-force_key_frames')).toBe('expr:gte(t,n_forced*4)')
    expect(after('-hls_time')).toBe('4')
    expect(after('-master_pl_name')).toBe('master.m3u8')
    expect(after('-var_stream_map')).toBe('v:0,a:0,name:1080p v:1,a:1,name:720p v:2,a:2,name:360p')
    expect(after('-hls_segment_filename')).toBe('/tmp/out/%v/seg_%05d.ts')
    expect(args.at(-1)).toBe('/tmp/out/%v/index.m3u8')
  })

  it('leaves audio out when the source has none', () => {
    const silent = transcodeArgs('/i', '/o', variants, false, { segmentSeconds: 6, threads: 1 })
    expect(silent).not.toContain('0:a:0')
    expect(silent).not.toContain('-c:a')
    expect(silent[silent.indexOf('-var_stream_map') + 1]).toBe('v:0,name:1080p v:1,name:720p v:2,name:360p')
  })
})

describe('posters', () => {
  it('takes the frame 10% in, at least 1 s, never past the middle', () => {
    expect(posterTime(100)).toBe(10)
    expect(posterTime(5)).toBe(1)
    expect(posterTime(1.2)).toBe(0.6)
  })

  it('writes a poster and a thumbnail from one frame', () => {
    const args = imageArgs('/in', '/out', 100)
    expect(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 2)).toEqual(['-ss', '10'])
    expect(args).toContain('/out/poster.jpg')
    expect(args).toContain('/out/thumb.jpg')
  })
})

describe('parseMasterPlaylist', () => {
  it('reads bandwidth, resolution and uri for each variant', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-STREAM-INF:BANDWIDTH=6740800,AVERAGE-BANDWIDTH=2000000,RESOLUTION=1920x1080,CODECS="avc1.4d4028,mp4a.40.2"',
      '1080p/index.m3u8',
      '',
      '#EXT-X-STREAM-INF:BANDWIDTH=1130800,RESOLUTION=640x360',
      '360p/index.m3u8',
    ].join('\n')
    expect(parseMasterPlaylist(text)).toEqual([
      { uri: '1080p/index.m3u8', bandwidth: 6740800, width: 1920, height: 1080 },
      { uri: '360p/index.m3u8', bandwidth: 1130800, width: 640, height: 360 },
    ])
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
