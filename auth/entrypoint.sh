#!/bin/sh
set -e

# Dev only: create a signing key on first start. Never enabled outside dev, where every
# replica must share one key mounted as a secret (a generated key would differ per container).
if [ "${GENERATE_DEV_SIGNING_KEY:-false}" = "true" ] && [ ! -f "$JWT_PRIVATE_KEY_PATH" ]; then
  python generate_signing_key.py "$JWT_PRIVATE_KEY_PATH"
fi

echo "Running migrations..."
alembic upgrade head

echo "Seeding development data..."
python seed.py

echo "Starting server..."
exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload --no-access-log --no-server-header
