// Transcode speed of the production pipeline: the image's FFmpeg and the built transcode code
// (the whole HLS ladder plus poster and thumbnail), on generated 1080p clips.
//
// Run with scripts/benchmark.sh, which builds the image and mounts this file. Prints one JSON
// line per case with the median of RUNS runs.
const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { probe, transcode } = require('/app/dist/media.js')

const SECONDS = Number(process.env.BENCH_SECONDS || 60)
const RUNS = Number(process.env.BENCH_RUNS || 3)
const THREADS = Number(process.env.FFMPEG_THREADS || 2)
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg'
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe'

const CASES = [
  { name: 'test pattern, low complexity', source: (s) => `testsrc2=size=1920x1080:rate=30:duration=${s}` },
  {
    name: 'test pattern with temporal noise, high complexity',
    source: (s) => `testsrc2=size=1920x1080:rate=30:duration=${s},noise=alls=25:allf=t`,
  },
]

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

async function main() {
  const signal = new AbortController().signal
  const environment = {
    cpu: os.cpus()[0].model.trim(),
    logical_cpus: os.cpus().length,
    ffmpeg: execFileSync(ffmpeg, ['-version']).toString().split('\n')[0],
    ffmpeg_threads: THREADS,
    segment_seconds: 4,
  }
  console.log(JSON.stringify({ environment }))

  for (const testCase of CASES) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bench-'))
    const input = path.join(dir, 'source.mp4')
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', testCase.source(SECONDS),
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${SECONDS}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-c:a', 'aac', '-shortest', input,
    ])
    const probed = await probe(ffprobe, input, 86400, signal)
    const timings = []
    let renditions = []
    for (let run = 0; run < RUNS; run++) {
      const out = mkdtempSync(path.join(dir, 'out-'))
      const started = process.hrtime.bigint()
      const variants = await transcode(ffmpeg, input, out, probed, { segmentSeconds: 4, threads: THREADS, timeoutMs: 3_600_000 }, signal)
      timings.push(Number(process.hrtime.bigint() - started) / 1e6)
      renditions = variants.map((v) => v.name)
      rmSync(out, { recursive: true, force: true })
    }
    const ms = median(timings)
    console.log(
      JSON.stringify({
        case: testCase.name,
        video_seconds: Math.round(probed.durationSeconds * 10) / 10,
        renditions,
        runs_ms: timings.map(Math.round),
        median_ms: Math.round(ms),
        ms_per_video_minute: Math.round(ms / (probed.durationSeconds / 60)),
        realtime_factor: Math.round((probed.durationSeconds * 1000 / ms) * 100) / 100,
      }),
    )
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
