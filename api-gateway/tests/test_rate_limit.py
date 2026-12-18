import time
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from redis.asyncio import Redis
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import ResponseError

from app.core.config import settings
from app.rate_limit import Limit, RateLimiter, anonymous_limits, identity_limits


def mocked_limiter(script: AsyncMock, retry_seconds: float = 5.0) -> RateLimiter:
    redis = MagicMock()
    redis.register_script.return_value = script
    return RateLimiter(redis, window_seconds=60, redis_retry_seconds=retry_seconds)


async def test_allowed_decision() -> None:
    limiter = mocked_limiter(AsyncMock(return_value=[1, 0, "0"]))
    assert (await limiter.check([Limit("ip", "k", 2)], "r1")).allowed is True


async def test_refused_decision_names_the_limit_and_retry_after() -> None:
    limits = identity_limits(1, 2, 60, 300)
    limiter = mocked_limiter(AsyncMock(return_value=[0, 2, "12.3"]))
    decision = await limiter.check(limits, "r1")
    assert decision.allowed is False
    assert decision.refused_by == limits[1]
    assert decision.refused_by.name == "company"
    assert decision.retry_after == 13


async def test_redis_failure_fails_open_and_backs_off() -> None:
    script = AsyncMock(side_effect=RedisConnectionError("down"))
    limiter = mocked_limiter(script)

    first = await limiter.check([Limit("ip", "k", 1)], "r1")
    second = await limiter.check([Limit("ip", "k", 1)], "r2")

    assert first.allowed and first.degraded
    assert second.allowed and second.degraded
    script.assert_awaited_once()  # the second request did not wait on Redis


async def test_redis_is_tried_again_after_the_back_off() -> None:
    script = AsyncMock(side_effect=[RedisConnectionError("down"), [1, 0, "0"]])
    limiter = mocked_limiter(script, retry_seconds=0)

    await limiter.check([Limit("ip", "k", 1)], "r1")
    decision = await limiter.check([Limit("ip", "k", 1)], "r2")

    assert decision.allowed and not decision.degraded


def test_keys_are_scoped_by_tenant() -> None:
    user, company = identity_limits(user_id=7, company_id=9, user_requests=1, company_requests=2)
    assert user.key == "gateway:rl:user:9:7" and company.key == "gateway:rl:company:9"
    assert anonymous_limits("203.0.113.5", 3)[0].key == "gateway:rl:ip:203.0.113.5"


# --- against a real Redis (CI has one; skipped locally when none is running) ---


@pytest.fixture
async def real_redis():
    client = Redis.from_url(settings.redis_url, decode_responses=True, socket_connect_timeout=0.5)
    try:
        await client.ping()
    except Exception:
        await client.aclose()
        pytest.skip("Redis not reachable")
    yield client
    await client.aclose()


def unique(name: str) -> str:
    return f"gateway:test:{name}:{uuid.uuid4().hex}"


async def test_real_redis_enforces_the_window(real_redis) -> None:
    limiter = RateLimiter(real_redis, window_seconds=60, redis_retry_seconds=5)
    limit = Limit("ip", unique("ip"), 3)

    results = [(await limiter.check([limit], f"r{i}")).allowed for i in range(5)]

    assert results == [True, True, True, False, False]
    refused = await limiter.check([limit], "r6")
    assert 1 <= refused.retry_after <= 60


async def test_a_repeated_request_id_does_not_get_around_the_limit(real_redis) -> None:
    limiter = RateLimiter(real_redis, window_seconds=60, redis_retry_seconds=5)
    limit = Limit("ip", unique("same-id"), 3)

    results = [(await limiter.check([limit], "same-id")).allowed for _ in range(5)]

    assert results == [True, True, True, False, False]


async def test_real_redis_company_limit_spans_users_and_refusals_use_no_capacity(real_redis) -> None:
    limiter = RateLimiter(real_redis, window_seconds=60, redis_retry_seconds=5)
    company_key = unique("company")
    alice = [Limit("user", unique("alice"), 2), Limit("company", company_key, 3)]
    bob = [Limit("user", unique("bob"), 2), Limit("company", company_key, 3)]

    assert (await limiter.check(alice, "a1")).allowed
    assert (await limiter.check(alice, "a2")).allowed
    refused = await limiter.check(alice, "a3")  # alice's own limit
    assert refused.refused_by is not None and refused.refused_by.name == "user"
    assert (await limiter.check(bob, "b1")).allowed  # alice's refusal did not use company capacity
    refused = await limiter.check(bob, "b2")
    assert refused.refused_by is not None and refused.refused_by.name == "company"
    assert await real_redis.zcard(company_key) == 3


async def test_real_redis_window_slides(real_redis) -> None:
    limiter = RateLimiter(real_redis, window_seconds=1, redis_retry_seconds=5)
    limit = Limit("ip", unique("slide"), 1)
    assert (await limiter.check([limit], "r1")).allowed
    assert not (await limiter.check([limit], "r2")).allowed
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        if (await limiter.check([limit], "r3")).allowed:
            return
    pytest.fail("window never slid")


def test_default_plan_must_have_limits() -> None:
    with pytest.raises(ValueError, match="RATE_LIMIT_DEFAULT_PLAN"):
        settings.__class__(rate_limit_plans={"pro": {"user": 1, "company": 1}})


async def test_a_script_refused_by_redis_is_logged_as_an_error(caplog: pytest.LogCaptureFixture) -> None:
    limiter = mocked_limiter(AsyncMock(side_effect=ResponseError("NOPERM no permissions to run evalsha")))
    decision = await limiter.check([Limit("ip", "k", 1)], "r1")
    assert decision.allowed is True and decision.degraded is True
    assert any(
        r.levelname == "ERROR" and "refused the rate-limit script" in r.message for r in caplog.records
    )
