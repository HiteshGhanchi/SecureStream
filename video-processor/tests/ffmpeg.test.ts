// Real ffprobe and ffmpeg on a generated clip. Skipped where FFmpeg is not installed (CI and the
// production image have it).
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildManifest } from '../src/job'
import { parseProbe, PermanentError, probe, transcode } from '../src/media'
import { listFiles } from '../src/storage'

const ffmpeg = process.env['FFMPEG_PATH'] ?? 'ffmpeg'
const ffprobe = process.env['FFPROBE_PATH'] ?? 'ffprobe'
const available = (() => {
  try {
    execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' })
    execFileSync(ffprobe, ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.runIf(available)('with real FFmpeg', () => {
  const signal = new AbortController().signal

  async function clip(width: number, height: number, seconds: number, audio = true): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'clip-'))
    const file = path.join(dir, 'clip.mp4')
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=25:duration=${seconds}`,
      ...(audio ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', 'aac', '-shortest'] : []),
      '-c:v', 'libx264', '-preset', 'ultrafast', file,
    ])
    return file
  }

  async function transcodeClip(width: number, height: number, seconds: number, audio = true) {
    const input = await clip(width, height, seconds, audio)
    const probed = await probe(ffprobe, input, 3600, signal)
    const out = await mkdtemp(path.join(os.tmpdir(), 'hls-'))
    const variants = await transcode(ffmpeg, input, out, probed, { segmentSeconds: 4, threads: 2, timeoutMs: 300_000 }, signal)
    return { probed, out, variants }
  }

  // Our own HLS output is MPEG-TS, which probe() refuses as a source (INPUT_WHITELIST): read it directly.
  const probeSegment = (file: string) =>
    parseProbe(
      execFileSync(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' }),
      3600,
    )

  const segmentDurations = async (playlist: string) =>
    [...(await readFile(playlist, 'utf8')).matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]))

  it('writes the full ladder with a master playlist, aligned segments and images', async () => {
    const { probed, out, variants } = await transcodeClip(1920, 1080, 9)
    expect(probed).toMatchObject({ width: 1920, height: 1080, hasAudio: true })
    expect(variants.map((v) => v.name)).toEqual(['1080p', '720p', '360p'])

    const files = await listFiles(out)
    for (const name of ['1080p', '720p', '360p']) {
      expect(files).toEqual(expect.arrayContaining([`${name}/index.m3u8`, `${name}/seg_00000.ts`, `${name}/seg_00002.ts`]))
    }
    expect(files).toEqual(expect.arrayContaining(['master.m3u8', 'poster.jpg', 'thumb.jpg']))

    // Same segment boundaries in every rendition: players can switch at any segment.
    const durations = await Promise.all(['1080p', '720p', '360p'].map((n) => segmentDurations(path.join(out, n, 'index.m3u8'))))
    expect(durations[1]).toEqual(durations[0])
    expect(durations[2]).toEqual(durations[0])
    expect(durations[0]!.slice(0, -1).every((d) => Math.abs(d - 4) < 0.1)).toBe(true)

    const manifest = await buildManifest(out, variants, probed.durationSeconds)
    expect(manifest.renditions.map((r) => [r.name, r.width, r.height])).toEqual([
      ['1080p', 1920, 1080],
      ['720p', 1280, 720],
      ['360p', 640, 360],
    ])
    // BANDWIDTH is the measured peak bitrate, bounded by the rung cap: lower rungs advertise less.
    const bandwidths = manifest.renditions.map((r) => r.bandwidth)
    expect(bandwidths[0]).toBeGreaterThan(bandwidths[1]!)
    expect(bandwidths[1]).toBeGreaterThan(bandwidths[2]!)
    expect(bandwidths[0]).toBeLessThanOrEqual((6000 + 128) * 1000 * 1.2)

    const segment = probeSegment(path.join(out, '720p', 'seg_00001.ts'))
    expect([segment.width, segment.height, segment.hasAudio]).toEqual([1280, 720, true])
    const size = (file: string) =>
      execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', path.join(out, file)])
        .toString()
        .trim()
    expect(size('poster.jpg')).toBe('1280,720')
    expect(size('thumb.jpg')).toBe('320,180')
  }, 300_000)

  it('never upscales: a 360p source gets only 360p', async () => {
    const { variants, out } = await transcodeClip(640, 360, 3)
    expect(variants.map((v) => v.name)).toEqual(['360p'])
    expect((await listFiles(out)).filter((f) => f.endsWith('index.m3u8'))).toEqual(['360p/index.m3u8'])
  }, 120_000)

  it('handles a tiny portrait source without audio', async () => {
    const { variants, out } = await transcodeClip(240, 320, 3, false)
    expect(variants.map((v) => `${v.name} ${v.width}x${v.height}`)).toEqual(['240p 240x320'])
    const segment = probeSegment(path.join(out, '240p', 'seg_00000.ts'))
    expect([segment.width, segment.height, segment.hasAudio]).toEqual([240, 320, false])
  }, 120_000)

  it('rejects a file that is not a video as a permanent error', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'bad-'))
    const file = path.join(dir, 'fake.mp4')
    await writeFile(file, 'this is not a video')
    await expect(probe(ffprobe, file, 3600, signal)).rejects.toBeInstanceOf(PermanentError)
  })

  it.each([
    ['an HLS playlist', '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2,\nfile:///etc/hostname\n#EXT-X-ENDLIST\n'],
    ['an ffconcat list', 'ffconcat version 1.0\nfile /etc/hostname\n'],
  ])('refuses %s uploaded as the source, without opening what it names', async (_name, content) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'hostile-'))
    const file = path.join(dir, 'source')
    await writeFile(file, content)
    const err = await probe(ffprobe, file, 3600, signal).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PermanentError)
    expect((err as PermanentError).code).toBe('invalid_media')
  })

  it('still reads webm, mkv and mov sources', async () => {
    const mp4 = await clip(320, 240, 1)
    for (const [ext, codec] of [['webm', ['-c:v', 'libvpx-vp9', '-an']], ['mkv', ['-c', 'copy']], ['mov', ['-c', 'copy']]] as const) {
      const out = mp4.replace(/\.mp4$/, `.${ext}`)
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', mp4, ...codec, out])
      expect((await probe(ffprobe, out, 3600, signal)).width).toBe(320)
    }
  }, 120_000)
})
