"""Sliding-window rate limits in Redis (ADR 0007).

One request can be checked against several limits at once (the user's and the company's).
A Lua script checks all of them and records the request only if every limit has room, so a
rejected request never uses up capacity. If Redis fails, requests are allowed (fail open) and
Redis is left alone for a few seconds instead of adding its timeout to every request.
"""

import logging
import math
import secrets
import time
from dataclasses import dataclass

from redis.asyncio import Redis
from redis.exceptions import RedisError, ResponseError

logger = logging.getLogger(__name__)

# KEYS: one sorted set per limit. ARGV: now, window, member, then one limit per key.
# Returns {allowed, index of the limit that refused (1-based) or 0, seconds until it has room}.
SLIDING_WINDOW_SCRIPT = """
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local member = ARGV[3]

for i, key in ipairs(KEYS) do
    redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
    if redis.call('ZCARD', key) >= tonumber(ARGV[3 + i]) then
        local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
        local retry = window
        if oldest[2] then
            retry = tonumber(oldest[2]) + window - now
        end
        return {0, i, tostring(retry)}
    end
end

for _, key in ipairs(KEYS) do
    redis.call('ZADD', key, now, member)
    redis.call('EXPIRE', key, math.ceil(window))
end
return {1, 0, '0'}
"""


@dataclass(frozen=True)
class Limit:
    name: str  # shown to the client when this limit refuses: "ip", "user" or "company"
    key: str
    requests: int


@dataclass(frozen=True)
class Decision:
    allowed: bool
    refused_by: Limit | None = None
    retry_after: int = 0
    degraded: bool = False  # Redis was unavailable and the request was let through


class RateLimiter:
    def __init__(self, redis: Redis, window_seconds: int, redis_retry_seconds: float) -> None:
        self.redis = redis
        self.window_seconds = window_seconds
        self.redis_retry_seconds = redis_retry_seconds
        self._script = redis.register_script(SLIDING_WINDOW_SCRIPT)
        self._skip_until = 0.0

    async def check(self, limits: list[Limit], request_id: str) -> Decision:
        if not limits:
            return Decision(allowed=True)
        if time.monotonic() < self._skip_until:
            return Decision(allowed=True, degraded=True)

        try:
            result = await self._script(
                keys=[limit.key for limit in limits],
                # One entry per request, whatever id the client chose: with a repeated X-Request-Id a sorted
                # set would keep a single member and the limit would never be reached.
                args=[
                    time.time(),
                    self.window_seconds,
                    f"{request_id}:{secrets.token_hex(8)}",
                    *[limit.requests for limit in limits],
                ],
            )
        except (RedisError, OSError, TimeoutError) as e:
            self._skip_until = time.monotonic() + self.redis_retry_seconds
            if isinstance(e, ResponseError):
                # Redis answered but refused the script (for example a missing ACL permission): rate
                # limiting is off until this is fixed, which is not an outage that heals itself.
                logger.error("Rate limiting disabled: Redis refused the rate-limit script (%s)", e)
            else:
                logger.warning(
                    "Rate limiting disabled for %ss: Redis unavailable (%s)",
                    self.redis_retry_seconds,
                    type(e).__name__,
                )
            return Decision(allowed=True, degraded=True)

        allowed, index, retry = int(result[0]), int(result[1]), float(result[2])
        if allowed:
            return Decision(allowed=True)
        return Decision(
            allowed=False,
            refused_by=limits[index - 1],
            retry_after=max(1, math.ceil(retry)),
        )


def anonymous_limits(client_ip: str, requests: int) -> list[Limit]:
    return [Limit("ip", f"gateway:rl:ip:{client_ip}", requests)]


def identity_limits(user_id: int, company_id: int, user_requests: int, company_requests: int) -> list[Limit]:
    return [
        Limit("user", f"gateway:rl:user:{company_id}:{user_id}", user_requests),
        Limit("company", f"gateway:rl:company:{company_id}", company_requests),
    ]
