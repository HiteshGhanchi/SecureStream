// ffprobe and ffmpeg, spawned directly (fluent-ffmpeg is deprecated). Every run can be
// cancelled (shutdown) and has a timeout; a cancelled or timed-out process is killed.
import { spawn } from 'node:child_process'
import path from 'node:path'

/** The input can never be processed: retrying will not help. */
export class PermanentError extends Error {
  constructor(
    readonly code: 'invalid_media' | 'too_long' | 'source_missing',
    message: string,
  ) {
    super(message)
  }
}

export class ProcessError extends Error {
  constructor(
    message: string,
    readonly stderrTail: string,
  ) {
    super(message)
  }
}

export class AbortedError extends Error {
  constructor() {
    super('Aborted')
  }
}

const STDERR_TAIL_BYTES = 4096

export function run(
  command: string,
  args: string[],
  { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AbortedError())
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    let stderr = ''
    let timedOut = false

    const kill = () => child.kill('SIGKILL')
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    signal.addEventListener('abort', kill, { once: true })

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_BYTES)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
      reject(new ProcessError(`${path.basename(command)} could not start: ${err.message}`, ''))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
      if (signal.aborted) return reject(new AbortedError())
      if (timedOut) return reject(new ProcessError(`${path.basename(command)} timed out after ${timeoutMs} ms`, stderr))
      if (code !== 0) return reject(new ProcessError(`${path.basename(command)} exited with code ${code}`, stderr))
      resolve(Buffer.concat(stdout).toString())
    })
  })
}

export interface ProbeResult {
  durationSeconds: number
  width: number
  height: number
  hasAudio: boolean
}

interface ProbeJson {
  streams?: { codec_type?: string; width?: number; height?: number; disposition?: { attached_pic?: number } }[]
  format?: { duration?: string }
}

/** Validate ffprobe's JSON: a real video stream, a positive duration, within the allowed length. */
export function parseProbe(json: string, maxDurationSeconds: number): ProbeResult {
  let data: ProbeJson
  try {
    data = JSON.parse(json) as ProbeJson
  } catch {
    throw new PermanentError('invalid_media', 'The file could not be read as a video')
  }
  const streams = data.streams ?? []
  // Cover art in audio files shows up as a one-frame "video" stream; it is not a video.
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video?.width || !video.height) throw new PermanentError('invalid_media', 'The file has no video stream')
  const duration = Number(data.format?.duration)
  if (!Number.isFinite(duration) || duration <= 0) throw new PermanentError('invalid_media', 'The video has no duration')
  if (duration > maxDurationSeconds) {
    throw new PermanentError('too_long', `The video is longer than the ${Math.floor(maxDurationSeconds / 60)} minute limit`)
  }
  return {
    durationSeconds: duration,
    width: video.width,
    height: video.height,
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
  }
}

export async function probe(
  ffprobe: string,
  file: string,
  maxDurationSeconds: number,
  signal: AbortSignal,
): Promise<ProbeResult> {
  let json: string
  try {
    json = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
      signal,
      timeoutMs: 60_000,
    })
  } catch (err) {
    // ffprobe itself failing on a file means the file is not a readable media file.
    if (err instanceof ProcessError && err.stderrTail) {
      throw new PermanentError('invalid_media', 'The file could not be read as a video')
    }
    throw err
  }
  return parseProbe(json, maxDurationSeconds)
}

export interface TranscodeOptions {
  segmentSeconds: number
  threads: number
}

export const PLAYLIST_NAME = 'index.m3u8'

/**
 * One H.264/AAC HLS rendition at most 720 lines high, never upscaled (F6 adds the full ladder).
 * Keyframes are forced on segment boundaries so every segment starts with one.
 */
export function transcodeArgs(input: string, outputDir: string, options: TranscodeOptions): string[] {
  const seconds = options.segmentSeconds
  return [
    '-hide_banner', '-nostdin', '-y',
    '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', "scale=-2:'trunc(min(720,ih)/2)*2'",
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-force_key_frames', `expr:gte(t,n_forced*${seconds})`,
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-threads', String(options.threads),
    '-f', 'hls',
    '-hls_time', String(seconds),
    '-hls_playlist_type', 'vod',
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', path.join(outputDir, 'seg_%05d.ts'),
    path.join(outputDir, PLAYLIST_NAME),
  ]
}

export async function transcode(
  ffmpeg: string,
  input: string,
  outputDir: string,
  options: TranscodeOptions & { timeoutMs: number },
  signal: AbortSignal,
): Promise<void> {
  await run(ffmpeg, transcodeArgs(input, outputDir, options), { signal, timeoutMs: options.timeoutMs })
}
