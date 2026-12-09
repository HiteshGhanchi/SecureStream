# Pinned by version and digest (F12). Dependencies are installed into a venv in a build stage, so
# the runtime image has no pip; it runs as an unprivileged user and owns none of its files.
#
# Targets (F13): `runtime` (the last stage, so a plain `docker build` gives it) is the production
# image: no seed, no reload, no writable path, migrations run separately (`alembic upgrade head`
# as a one-shot job). `dev` adds the seed, the dev signing key and the start-up script, and is what
# docker-compose.yml builds.
FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS build
COPY requirements.txt /tmp/requirements.txt
RUN python -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir -r /tmp/requirements.txt \
 && /opt/venv/bin/pip uninstall -y pip

FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS base
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 && python -m pip uninstall -y pip \
 && groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home --shell /usr/sbin/nologin app
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH=/opt/venv/bin:$PATH
WORKDIR /app
COPY --from=build /opt/venv /opt/venv
COPY alembic.ini .
COPY migrations ./migrations
COPY app ./app
COPY rotate_secrets.py ./
USER 10001:10001
EXPOSE 8000

FROM base AS dev
USER root
RUN mkdir /keys && chown 10001:10001 /keys
COPY seed.py generate_signing_key.py ./
COPY --chmod=755 entrypoint.sh /app/entrypoint.sh
# The only writable path: the dev signing key, generated on first start.
VOLUME /keys
USER 10001:10001
ENTRYPOINT ["/app/entrypoint.sh"]

FROM base AS runtime
# One worker per container (each process serves its own metrics port); scale by replicas. The
# concurrency limit stays above the gateway's upstream pool (200 connections), so pooled
# keep-alive connections are never refused.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", \
     "--no-access-log", "--no-server-header", \
     "--limit-concurrency", "256", "--timeout-graceful-shutdown", "20"]
