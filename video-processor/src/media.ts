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

/**
 * Put before every -i: the source is read only as a local file, and only by the demuxers for the
 * upload types media-service accepts (mp4 and QuickTime are "mov", webm and mkv are "matroska").
 * Without this an uploaded HLS playlist or ffconcat file would make ffmpeg open other local files
 * or URLs (F12).
 */
export const INPUT_WHITELIST = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska']

/** Caps on what a source may claim, so a crafted header cannot ask for absurd work. */
export const MAX_DIMENSION = 8192
export const MAX_PIXELS = 8192 * 4320
export const MAX_STREAMS = 32
export const MAX_FRAME_RATE = 240

export interface ProbeResult {
  durationSeconds: number
  width: number
  height: number
  hasAudio: boolean
}

interface ProbeJson {
  streams?: {
    codec_type?: string
    width?: number
    height?: number
    avg_frame_rate?: string
    disposition?: { attached_pic?: number }
  }[]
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
  if (streams.length > MAX_STREAMS) throw new PermanentError('invalid_media', 'The file has too many streams')
  // Cover art in audio files shows up as a one-frame "video" stream; it is not a video.
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video?.width || !video.height) throw new PermanentError('invalid_media', 'The file has no video stream')
  if (Math.max(video.width, video.height) > MAX_DIMENSION || video.width * video.height > MAX_PIXELS) {
    throw new PermanentError('invalid_media', 'The video is larger than 8K')
  }
  // avg_frame_rate, not r_frame_rate: r_frame_rate is a timebase guess, 1000/1 for a WebM from a
  // browser's MediaRecorder (uneven timestamps, no DefaultDuration). 0/0 (unknown) skips the cap.
  if (frameRate(video.avg_frame_rate) > MAX_FRAME_RATE) {
    throw new PermanentError('invalid_media', `The video has more than ${MAX_FRAME_RATE} frames per second`)
  }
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

/** ffprobe's "30000/1001" as a number; 0 when absent, 0/0 or unreadable (the cap then does not apply). */
function frameRate(value: string | undefined): number {
  if (!value) return 0
  const [num, den = '1'] = value.split('/')
  const rate = Number(num) / Number(den)
  return Number.isFinite(rate) ? rate : 0
}

export async function probe(
  ffprobe: string,
  file: string,
  maxDurationSeconds: number,
  signal: AbortSignal,
): Promise<ProbeResult> {
  let json: string
  try {
    json = await run(ffprobe, [...INPUT_WHITELIST, '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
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

export const MASTER_PLAYLIST = 'master.m3u8'
export const POSTER_NAME = 'poster.jpg'
export const THUMBNAIL_NAME = 'thumb.jpg'

/** One rung of the bitrate ladder. `short` is the shorter side (720 for 1280x720 and 720x1280). */
export interface Rung {
  name: string
  short: number
  maxrateKbps: number
}

export const LADDER: Rung[] = [
  { name: '1080p', short: 1080, maxrateKbps: 6000 },
  { name: '720p', short: 720, maxrateKbps: 3000 },
  { name: '360p', short: 360, maxrateKbps: 900 },
]

export const AUDIO_KBPS = 128

export interface Variant extends Rung {
  width: number
  height: number
}

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2)

/**
 * The renditions for a source: every rung no larger than the source (never upscale). A source
 * smaller than the lowest rung gets one rendition at its own size. Rungs are chosen by the shorter
 * side, so portrait videos get the same quality levels as landscape ones.
 */
export function selectVariants(width: number, height: number, ladder: Rung[] = LADDER): Variant[] {
  const short = Math.min(width, height)
  const portrait = height > width
  const sized = (rung: Rung): Variant => {
    const longSide = even(((portrait ? height : width) * rung.short) / short)
    return { ...rung, width: portrait ? rung.short : longSide, height: portrait ? longSide : rung.short }
  }
  const fitting = ladder.filter((rung) => rung.short <= short)
  if (fitting.length > 0) return fitting.map(sized)
  const lowest = ladder[ladder.length - 1]!
  const own = even(short)
  return [sized({ name: `${own}p`, short: own, maxrateKbps: Math.round((lowest.maxrateKbps * own) / lowest.short) })]
}

/**
 * All renditions and the master playlist in one ffmpeg run. Every rendition gets keyframes forced
 * on the same segment boundaries, so segments line up across renditions and players can switch
 * quality at any segment. Quality is constant-rate-factor capped by a per-rung maxrate; FFmpeg
 * writes the measured peak bitrate (at most the cap) as BANDWIDTH in the master playlist.
 */
export function transcodeArgs(
  input: string,
  outputDir: string,
  variants: Variant[],
  hasAudio: boolean,
  options: TranscodeOptions,
): string[] {
  const seconds = options.segmentSeconds
  const n = variants.length
  const labels = variants.map((_, i) => `v${i}`)
  const filter = [
    `[0:v]split=${n}${labels.map((l) => `[${l}in]`).join('')}`,
    ...variants.map((v, i) => `[${labels[i]}in]scale=${v.width}:${v.height}[${labels[i]}]`),
  ].join(';')

  const args = ['-hide_banner', '-nostdin', '-y', ...INPUT_WHITELIST, '-i', input, '-filter_complex', filter]
  for (const label of labels) args.push('-map', `[${label}]`)
  if (hasAudio) for (let i = 0; i < n; i++) args.push('-map', '0:a:0')

  args.push(
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-force_key_frames', `expr:gte(t,n_forced*${seconds})`,
  )
  variants.forEach((v, i) => args.push(`-maxrate:v:${i}`, `${v.maxrateKbps}k`, `-bufsize:v:${i}`, `${v.maxrateKbps * 2}k`))
  if (hasAudio) args.push('-c:a', 'aac', '-b:a', `${AUDIO_KBPS}k`, '-ac', '2')

  const streamMap = variants.map((v, i) => `v:${i}${hasAudio ? `,a:${i}` : ''},name:${v.name}`).join(' ')
  args.push(
    '-threads', String(options.threads),
    '-f', 'hls',
    '-hls_time', String(seconds),
    '-hls_playlist_type', 'vod',
    '-hls_flags', 'independent_segments',
    '-master_pl_name', MASTER_PLAYLIST,
    '-var_stream_map', streamMap,
    '-hls_segment_filename', path.join(outputDir, '%v', 'seg_%05d.ts'),
    path.join(outputDir, '%v', 'index.m3u8'),
  )
  return args
}

/** Where the poster frame is taken: 10% in, at least 1 s, never past the middle of short clips. */
export function posterTime(durationSeconds: number): number {
  return Math.round(Math.min(Math.max(1, durationSeconds * 0.1), durationSeconds / 2) * 100) / 100
}

/** A poster (at most 720 lines) and a 320-wide thumbnail, from one frame. */
export function imageArgs(input: string, outputDir: string, durationSeconds: number): string[] {
  return [
    '-hide_banner', '-nostdin', '-y',
    '-ss', String(posterTime(durationSeconds)),
    ...INPUT_WHITELIST,
    '-i', input,
    '-filter_complex', "[0:v]split=2[p][t];[p]scale=-2:'trunc(min(720,ih)/2)*2'[poster];[t]scale=320:-2[thumb]",
    '-map', '[poster]', '-frames:v', '1', '-q:v', '3', path.join(outputDir, POSTER_NAME),
    '-map', '[thumb]', '-frames:v', '1', '-q:v', '4', path.join(outputDir, THUMBNAIL_NAME),
  ]
}

export async function transcode(
  ffmpeg: string,
  input: string,
  outputDir: string,
  probed: ProbeResult,
  options: TranscodeOptions & { timeoutMs: number },
  signal: AbortSignal,
): Promise<Variant[]> {
  const variants = selectVariants(probed.width, probed.height)
  await run(ffmpeg, transcodeArgs(input, outputDir, variants, probed.hasAudio, options), {
    signal,
    timeoutMs: options.timeoutMs,
  })
  await run(ffmpeg, imageArgs(input, outputDir, probed.durationSeconds), { signal, timeoutMs: 120_000 })
  return variants
}

/**
 * The variant streams listed in a master playlist ffmpeg wrote: what BANDWIDTH and RESOLUTION it
 * advertises for each rendition.
 */
export function parseMasterPlaylist(text: string): { uri: string; bandwidth: number; width: number; height: number }[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim())
  const result = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    const bandwidth = Number(/[:,]BANDWIDTH=(\d+)/.exec(line)?.[1])
    const [width, height] = (/RESOLUTION=(\d+)x(\d+)/.exec(line)?.slice(1) ?? []).map(Number)
    const uri = lines.slice(i + 1).find((next) => next && !next.startsWith('#'))
    if (uri && bandwidth && width && height) result.push({ uri, bandwidth, width, height })
  }
  return result
}
