import os

os.environ.setdefault("REDIS_URL", "redis://localhost:6379/0")
os.environ.setdefault("AUTH_SERVICE_URL", "http://localhost:8000")
os.environ.setdefault("AUTH_JWKS_URL", "http://auth.test/auth/.well-known/jwks.json")
