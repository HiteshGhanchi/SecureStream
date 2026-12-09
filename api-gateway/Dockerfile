# Pinned by version and digest (F12). Dependencies are installed into a venv in a build stage, so
# the runtime image has no pip; it runs as an unprivileged user and owns none of its files.
FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS build
COPY requirements.txt /tmp/requirements.txt
RUN python -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir -r /tmp/requirements.txt \
 && /opt/venv/bin/pip uninstall -y pip

FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS runtime
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 && python -m pip uninstall -y pip \
 && groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home --shell /usr/sbin/nologin app
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH=/opt/venv/bin:$PATH
WORKDIR /app
COPY --from=build /opt/venv /opt/venv
COPY app ./app
USER 10001:10001

EXPOSE 8001

# The gateway writes its own JSON access log and resolves client IPs itself (TRUSTED_PROXIES).
# h11 explicitly: the request limits (app/limits.py) rely on its parsing. Its buffer is above the
# 16 KiB header limit, so oversized headers get the gateway's 431. One worker per container (each
# process serves its own metrics port); past the concurrency limit uvicorn answers 503 itself.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001", \
     "--no-access-log", "--no-server-header", "--no-proxy-headers", \
     "--http", "h11", "--h11-max-incomplete-event-size", "32768", \
     "--limit-concurrency", "1024", "--timeout-graceful-shutdown", "20"]
