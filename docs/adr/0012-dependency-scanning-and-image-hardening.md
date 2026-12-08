# ADR 0012: Dependency scanning and image hardening

- Status: accepted
- Date: 2026-12-03
- Builds on: ADR 0011 (the two-week rule for new versions), ADR 0002 (services verify tokens themselves)

## Context

F12 has to make the shipped images and dependencies safe to run, and keep them that way. On
2026-12-03, Trivy 0.76.2 found fixable HIGH and CRITICAL findings in every app image:

- FFmpeg 8.1.3 in the processor (one critical and 16 high, fixed in 8.1.4), which parses untrusted uploads;
- PyJWT 2.13.0, Authlib 1.7.2, certifi, dnspython and joserfc in auth and the gateway;
- `tar` and Alpine packages in media-service, and Alpine packages in the frontend.

Before this, auth and the gateway ran as root, the Node images ran on floating tags, and npm, yarn,
corepack and pip shipped in the runtime images. The processor held the one SeaweedFS identity with
access to every bucket, so an FFmpeg exploit reached every company's media.

Constraints: the owner allows no pull requests and no bots (Dependabot was removed). A red scheduled
run on `main` is the only notification. New tool and library versions wait two weeks after release.
Image tags are pinned and never `latest`.

## Options

Scanners:

1. npm audit and pip-audit. Both are native. npm audit has no per-advisory ignore, so the build-time
   `tar` would block the gate for good, and neither scans images.
2. osv-scanner v2.7.1. It scans lockfiles and images, with `ignoreUntil` for exceptions. It has no
   severity threshold, so unfixed OS findings make it noisy.
3. Dependabot or Renovate. Automatic updates through pull requests, excluded by the owner.
4. Trivy 0.76.2. One tool for lockfiles, Dockerfiles and images. `--severity` and `--ignore-unfixed`
   match the policy, and `.trivyignore.yaml` supports statements and expiry dates. Its GitHub action
   is not used: in March 2026 the `trivy-action` and `setup-trivy` tags were hijacked, and Docker Hub
   tags 0.69.5 and 0.69.6 were malicious. The scanner runs as a digest-pinned image instead.

Base images:

1. Distroless. The Python image (Debian 13) ships Python 3.13, and the project runs 3.12. The auth
   entrypoint needs `sh` until F13, the processor needs FFmpeg, and the healthcheck paths would change.
2. Chainguard. The free tier publishes only `latest`, which breaks the pinning rule.
3. Slim and Alpine images pinned by version and digest, with OS packages upgraded at build and the
   package managers removed from runtime. Chosen.

## Decision

- **Trivy is the only gate.** It runs as `aquasec/trivy:0.76.2` pinned by digest, never through
  `trivy-action`. The security workflow runs on pushes to `main` that touch dependencies, Dockerfiles
  or the exceptions file, weekly (Mondays 05:17 UTC), and on demand. `make scan` runs the same gates
  locally.
- **Thresholds.** The gate fails on fixable HIGH and CRITICAL findings in production lockfile
  dependencies, in the five app images, and in Dockerfile misconfigurations. Everything else is
  reported: every severity for lockfiles, and the third-party and build-only images.
- **Exceptions** live in `.trivyignore.yaml`. Each has an id, a path or purl, a statement of why it is
  not exploitable and what removes it, and an expiry at most 90 days away. An expired entry fails the
  workflow. There are 18 node-tar advisories, scoped by purl (`pkg:npm/tar@7.5.24`) and by paths
  (`media-service/package-lock.json`, `video-processor/package-lock.json`, `app/node_modules/tar/package.json`).
  They are build-time only and expire 2027-03-01. Other `tar` versions and paths are still reported. There
  is also one cross-spawn advisory (dev only, Windows only, expires 2026-12-19).
- **Images.** Bases are pinned by version and digest: `python:3.12.16-slim-trixie`,
  `node:24.23.0-alpine3.24` and `nginxinc/nginx-unprivileged:1.31.7-alpine3.24`. OS packages are
  upgraded at build. Runtime images have no pip (Python) and no npm, npx, corepack or yarn (Node).
  Dependencies are installed in build stages. Application files are owned by root. Processes run as
  numeric users: 10001 for the Python services, 1000 (`node`) for media-service, media-worker and the
  processor, and 101 for the frontend.
- **Runtime.** Compose runs the app containers read-only, with `cap_drop: ALL`, `no-new-privileges`,
  a 64 MiB `/tmp` and a pid limit. The processor writes to a volume and has a 3 GiB memory limit and
  256 pids. Source mounts are read-only. Auth's dev signing key is in a named volume at `/keys`, the
  only writable path. Infrastructure containers get `no-new-privileges` only.
- **Pins.** Actions are pinned by commit SHA with a version comment. CI images are pinned by digest.
- **Versions.** Libraries are the newest release at least two weeks old. Where the plan named a
  newer release, the older one was taken: PyJWT 2.15.1 and certifi 2026.10.23 in the gateway; PyJWT
  2.15.1, certifi 2026.10.23, Authlib 1.9.9, joserfc 1.7.7 and dnspython 2.9.2 in auth. cross-spawn
  stays at 7.0.6 in media-service, because every fixed release (7.1.0 to 7.1.2) came out on
  2026-11-28, and its update is due on or after 2026-12-12.

## Consequences

- `main` can turn red without a code change, when a new advisory with a fix appears or an exception
  expires. That red run is the notification. The weekly schedule is the check.
- Builds are not byte-reproducible, because the OS upgrade at build pulls the current Alpine and
  Debian packages. A lagging mirror can make a build fail.
- Image sizes grew slightly, because the OS-upgrade layer is now in the runtime images: api-gateway
  157 to 165 MB, auth 226 to 234 MB, media-service 312 to 317 MB, video-processor 358 to 364 MB,
  frontend 66 to 79.6 MB (uncompressed, 2026-12-03, see `docs/RESUME_FACTS.md`). That layer is what
  removes the OS findings.
- Fixable Trivy findings went from 9, 16, 44, 180 and 27 (gateway, auth, media-service,
  video-processor and frontend) to zero, apart from the 18 excepted tar advisories.
- The tar exception is a build-time risk, not a runtime one. It expires on 2027-03-01 or when
  `@confluentinc/kafka-javascript` allows tar 8.
- Trivy 0.77.0 (released 2026-12-01) is adopted no earlier than 2026-12-15, under the same two-week rule.
- The security job mounts the Docker socket to scan built images. It runs only on pushes to `main`,
  schedules and manual dispatch, never on pull requests from other people, so it runs with trusted code only.
- Bumping a digest or a version is a manual commit, since Dependabot is removed. Re-resolve digests
  with `docker buildx imagetools inspect` and versions from PyPI and npm when bumping.
- Infrastructure images (Postgres, Redis, Kafka, SeaweedFS, Mailpit, Keycloak, Prometheus, Grafana)
  are reported, not gated, because they are not built here.
- Distroless can be reconsidered in F13, once the auth entrypoint no longer needs a shell.

## Sources

- [Trivy releases](https://github.com/aquasecurity/trivy/releases): 0.76.2 (2026-11-05) and 0.77.0 (2026-12-01).
- [Trivy filtering and `.trivyignore.yaml`](https://trivy.dev/latest/docs/configuration/filtering/).
- [Aqua: Trivy supply chain attack](https://www.aquasec.com/blog/trivy-supply-chain-attack-what-you-need-to-know/) and [Snyk on the trivy-action compromise](https://snyk.io/articles/trivy-github-actions-supply-chain-compromise/).
- Image tags on Docker Hub: [python](https://hub.docker.com/_/python/tags), [node](https://hub.docker.com/_/node/tags), [nginx-unprivileged](https://hub.docker.com/r/nginxinc/nginx-unprivileged/tags).
- [PyPI](https://pypi.org/) release dates for PyJWT, certifi, Authlib, joserfc and dnspython, read from `pypi.org/pypi/<package>/json`.
- [FFmpeg format options](https://ffmpeg.org/ffmpeg-formats.html#Format-Options), for the demuxer and protocol whitelists in the processor.
