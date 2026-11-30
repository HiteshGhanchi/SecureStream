#!/bin/sh
# Measures transcode speed with the production image (see benchmark.js). Usage, from the repo root:
#   video-processor/scripts/benchmark.sh            # 60 s clips, 3 runs, 2 FFmpeg threads
#   BENCH_SECONDS=30 FFMPEG_THREADS=4 video-processor/scripts/benchmark.sh
set -e
cd "$(dirname "$0")/.."
docker build -q -f Dockerfile.prod -t securestream-video-processor . > /dev/null
docker run --rm \
  -e BENCH_SECONDS -e BENCH_RUNS -e FFMPEG_THREADS \
  -v "$PWD/scripts/benchmark.js:/bench/benchmark.js:ro" \
  --entrypoint node securestream-video-processor /bench/benchmark.js
