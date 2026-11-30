// Real ffprobe and ffmpeg on a generated clip. Skipped where FFmpeg is not installed (CI and the
// production image have it).
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { PermanentError, probe, transcode } from '../src/media'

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

  async function clip(width: number, height: number, seconds: number): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'clip-'))
    const file = path.join(dir, 'clip.mp4')
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=25:duration=${seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
      '-c:v', 'libx264', '-c:a', 'aac', '-shortest', file,
    ])
    return file
  }

  it('probes, transcodes to HLS with 4 s segments, and never upscales', async () => {
    const input = await clip(640, 360, 9)
    const probed = await probe(ffprobe, input, 3600, signal)
    expect(probed).toMatchObject({ width: 640, height: 360, hasAudio: true })
    expect(probed.durationSeconds).toBeGreaterThan(8.5)

    const out = await mkdtemp(path.join(os.tmpdir(), 'hls-'))
    await transcode(ffmpeg, input, out, { segmentSeconds: 4, threads: 2, timeoutMs: 120_000 }, signal)

    const files = (await readdir(out)).sort()
    expect(files).toEqual(['index.m3u8', 'seg_00000.ts', 'seg_00001.ts', 'seg_00002.ts'])
    const playlist = await readFile(path.join(out, 'index.m3u8'), 'utf8')
    expect(playlist).toContain('#EXT-X-PLAYLIST-TYPE:VOD')
    expect(playlist).toContain('#EXT-X-ENDLIST')
    const durations = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]))
    expect(durations.slice(0, -1).every((d) => Math.abs(d - 4) < 0.1)).toBe(true)
    const segment = await probe(ffprobe, path.join(out, 'seg_00000.ts'), 3600, signal)
    expect([segment.width, segment.height]).toEqual([640, 360])
  }, 120_000)

  it('scales tall sources down to 720 lines', async () => {
    const input = await clip(1920, 1080, 2)
    const out = await mkdtemp(path.join(os.tmpdir(), 'hls-'))
    await transcode(ffmpeg, input, out, { segmentSeconds: 4, threads: 2, timeoutMs: 120_000 }, signal)
    const segment = await probe(ffprobe, path.join(out, 'seg_00000.ts'), 3600, signal)
    expect([segment.width, segment.height]).toEqual([1280, 720])
  }, 120_000)

  it('rejects a file that is not a video as a permanent error', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'bad-'))
    const file = path.join(dir, 'fake.mp4')
    await writeFile(file, 'this is not a video')
    await expect(probe(ffprobe, file, 3600, signal)).rejects.toBeInstanceOf(PermanentError)
  })
})
