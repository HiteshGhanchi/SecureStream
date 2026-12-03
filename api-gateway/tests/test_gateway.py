"""The whole gateway app: routing, authentication, rate limits, forwarding and errors, with a
fake upstream behind httpx.MockTransport and real RS256 tokens."""

import gzip
import json
import time

import httpx
import pytest

from app import main
from app.proxy import build_client
from app.rate_limit import Decision, Limit
from tests.tokens import make_token


class Streamed(httpx.AsyncByteStream):
    """A body httpx has not read yet, like one from the network (Response(content=...) is pre-read)."""

    def __init__(self, data: bytes) -> None:
        self.data = data

    async def __aiter__(self):
        yield self.data


def streamed(response: httpx.Response) -> httpx.Response:
    return httpx.Response(
        response.status_code,
        headers=response.headers.multi_items(),
        stream=Streamed(b"".join(response.stream)),
    )


class FakeUpstream:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.bodies: list[bytes] = []
        self.reply = lambda request: httpx.Response(200, json={"ok": True})

    async def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self.bodies.append(await request.aread())
        return streamed(self.reply(request))


class FakeLimiter:
    def __init__(self) -> None:
        self.calls: list[list[Limit]] = []
        self.decision = Decision(allowed=True)

    async def check(self, limits: list[Limit], request_id: str) -> Decision:
        self.calls.append(limits)
        return self.decision


@pytest.fixture
def upstream(monkeypatch, fake_auth) -> FakeUpstream:
    fake = FakeUpstream()
    main.app.state.http_client = build_client(httpx.MockTransport(fake.handler))
    return fake


@pytest.fixture
def limiter(monkeypatch) -> FakeLimiter:
    fake = FakeLimiter()
    monkeypatch.setattr(main, "rate_limiter", fake)
    return fake


@pytest.fixture
async def client(upstream, limiter):
    transport = httpx.ASGITransport(app=main.app, client=("203.0.113.5", 1234))
    async with httpx.AsyncClient(transport=transport, base_url="http://gateway.test") as c:
        yield c


def bearer(**claims) -> dict[str, str]:
    return {"Authorization": f"Bearer {make_token(**claims)}"}


# --- routing ---


async def test_media_route_forwards_path_query_and_token(client, upstream) -> None:
    headers = bearer()
    response = await client.get("/api/media/videos/a%2Fb?q=1%202&x=y", headers=headers)

    assert response.status_code == 200
    sent = upstream.requests[0]
    assert sent.url.host == "media.test"
    assert sent.url.raw_path == b"/api/media/videos/a%2Fb?q=1%202&x=y"
    assert sent.headers["authorization"] == headers["Authorization"]


async def test_auth_route_goes_to_auth(client, upstream) -> None:
    await client.post("/auth/login-init", json={"email": "a@b.com"})
    assert upstream.requests[0].url.host == "auth.test"
    assert upstream.requests[0].url.path == "/auth/login-init"


async def test_unknown_prefix_is_404_without_calling_upstream(client, upstream) -> None:
    for path in ("/", "/admin", "/authx/login-init", "/api/mediax", "/api"):
        response = await client.get(path, headers=bearer())
        assert response.status_code == 404, path
    assert upstream.requests == []


async def test_encoded_dot_segments_are_rejected(client, upstream) -> None:
    response = await client.get("/auth/%2e%2e/api/media/videos", headers=bearer())
    assert response.status_code == 400
    assert upstream.requests == []


def test_dot_segment_detection() -> None:
    assert main.has_dot_segments("/auth/../api/media")
    assert main.has_dot_segments("/auth/./x")
    assert not main.has_dot_segments("/auth/..hidden/x.y")


# --- authentication and trust ---


async def test_protected_route_without_token_is_401(client, upstream) -> None:
    response = await client.get("/api/media/videos")
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"
    assert upstream.requests == []


@pytest.mark.parametrize(
    "claims",
    [
        pytest.param({"exp": int(time.time()) - 120}, id="expired"),
        pytest.param({"aud": "media-service"}, id="wrong-audience"),
        pytest.param({"typ": "JWT"}, id="wrong-type"),
        pytest.param({"iss": "evil"}, id="wrong-issuer"),
    ],
)
async def test_bad_tokens_are_401(client, upstream, claims) -> None:
    response = await client.get("/api/media/videos", headers=bearer(**claims))
    assert response.status_code == 401
    assert upstream.requests == []


async def test_spoofed_identity_headers_never_reach_upstream(client, upstream) -> None:
    await client.get(
        "/api/media/videos",
        headers={**bearer(), "X-User-Id": "999", "X-Company-Id": "999", "X-Forwarded-For": "6.6.6.6"},
    )
    sent = upstream.requests[0].headers
    assert "x-user-id" not in sent and "x-company-id" not in sent
    assert sent["x-forwarded-for"] == "203.0.113.5"


async def test_public_paths_skip_authentication(client, upstream) -> None:
    public = ["/auth/login-init", "/auth/refresh", "/auth/logout", "/auth/logout-all", "/auth/signup"]
    public += ["/auth/magic-link/consume"]
    for path in public:
        assert (await client.post(path)).status_code == 200, path
    for path in ["/auth/callback", "/auth/.well-known/jwks.json"]:
        assert (await client.get(path)).status_code == 200, path


async def test_share_and_playback_subtrees_are_public(client, upstream, limiter) -> None:
    paths = ("/api/media/share/abc123", "/api/media/share/abc123/verify", "/api/media/playback/t/master.m3u8")
    for path in paths:
        assert (await client.get(path)).status_code == 200, path
    assert [limits[0].key for limits in limiter.calls] == [
        "gateway:rl:ip:203.0.113.5",
        "gateway:rl:ip:203.0.113.5",
        "gateway:rl:playback:203.0.113.5",
    ]
    assert limiter.calls[2][0].requests == 600


async def test_paddle_webhooks_pass_without_a_token_unchanged_with_their_own_limit(
    client, upstream, limiter
) -> None:
    """auth verifies the signature over the raw body, so body and Paddle-Signature must arrive intact."""
    body = b'{"event_id":"evt_1","event_type":"subscription.created","data":{"x":"\u00e9"}}'
    response = await client.post(
        "/auth/billing/webhooks/paddle",
        content=body,
        headers={"Paddle-Signature": "ts=1;h1=abc", "Content-Type": "application/json"},
    )
    assert response.status_code == 200
    assert upstream.bodies[0] == body
    assert upstream.requests[0].headers["paddle-signature"] == "ts=1;h1=abc"
    assert limiter.calls[0][0].key == "gateway:rl:webhook:203.0.113.5"
    assert limiter.calls[0][0].requests == 120


async def test_plan_catalog_is_public_but_billing_is_not(client, upstream) -> None:
    assert (await client.get("/auth/billing/plans")).status_code == 200
    assert (await client.get("/auth/billing")).status_code == 401
    assert (await client.post("/auth/billing/checkout")).status_code == 401
    assert (await client.post("/auth/billing/webhooks/paddle/extra")).status_code == 401


async def test_public_prefixes_do_not_cover_their_neighbours(client, upstream) -> None:
    paths = ("/api/media/share", "/api/media/playback", "/api/media/shares", "/api/media/videos/x/shares")
    for path in paths:
        assert (await client.get(path)).status_code == 401, path


async def test_non_public_auth_paths_need_a_token(client, upstream) -> None:
    assert (await client.get("/auth/login-init/extra")).status_code == 401
    assert (await client.get("/auth/anything")).status_code == 401
    # Company administration is behind the gateway's token check (and auth checks again).
    assert (await client.get("/auth/company/users")).status_code == 401
    assert (await client.get("/auth/me")).status_code == 401


# --- rate limits ---


async def test_anonymous_requests_are_limited_per_ip(client, limiter) -> None:
    await client.post("/auth/refresh")
    [limit] = limiter.calls[0]
    assert limit.key == "gateway:rl:ip:203.0.113.5"


PLAN_CASES = [("free", 60, 300), ("business", 600, 6000), ("unknown", 60, 300)]


@pytest.mark.parametrize(("plan", "user", "company"), PLAN_CASES)
async def test_signed_in_limits_per_user_and_company_by_plan(client, limiter, plan, user, company) -> None:
    await client.get("/api/media/videos", headers=bearer(sub="7", cid=9, plan=plan))
    user_limit, company_limit = limiter.calls[0]
    assert (user_limit.key, user_limit.requests) == ("gateway:rl:user:9:7", user)
    assert (company_limit.key, company_limit.requests) == ("gateway:rl:company:9", company)


async def test_rate_limited_request_is_429_with_retry_after(client, upstream, limiter) -> None:
    limiter.decision = Decision(allowed=False, refused_by=Limit("company", "k", 1), retry_after=17)
    response = await client.get("/api/media/videos", headers=bearer())
    assert response.status_code == 429
    assert response.headers["retry-after"] == "17"
    assert "company" in response.json()["detail"]
    assert upstream.requests == []


# --- forwarding ---


async def test_request_body_is_streamed_upstream(client, upstream) -> None:
    payload = {"title": "x" * 5000}
    await client.post("/api/media/videos", json=payload, headers=bearer())
    assert json.loads(upstream.bodies[0]) == payload
    assert upstream.requests[0].headers["content-length"] == str(len(upstream.bodies[0]))


async def test_get_without_body_sends_no_body(client, upstream) -> None:
    await client.get("/api/media/videos", headers=bearer())
    assert upstream.bodies[0] == b""
    assert "transfer-encoding" not in upstream.requests[0].headers


async def test_multiple_set_cookies_and_compressed_body_pass_through(client, upstream) -> None:
    body = gzip.compress(json.dumps({"hello": "world"}).encode())
    upstream.reply = lambda request: httpx.Response(
        200,
        headers=[
            ("set-cookie", "refresh_token=new; Path=/auth; HttpOnly"),
            ("set-cookie", "oauth_state=; Max-Age=0; Path=/auth"),
            ("content-type", "application/json"),
            ("content-encoding", "gzip"),
            ("server", "uvicorn"),
        ],
        content=body,
    )
    response = await client.post("/auth/refresh")

    assert response.headers.get_list("set-cookie") == [
        "refresh_token=new; Path=/auth; HttpOnly",
        "oauth_state=; Max-Age=0; Path=/auth",
    ]
    assert response.headers["content-encoding"] == "gzip"
    assert response.json() == {"hello": "world"}  # still valid gzip: bytes were not re-encoded
    assert "server" not in response.headers


async def test_upstream_cookies_are_never_shared_between_clients(client, upstream) -> None:
    """The shared HTTP client must not keep a cookie jar: a refresh cookie auth sets for one
    person would otherwise be sent upstream with every later request, from anyone."""
    upstream.reply = lambda request: httpx.Response(
        200, headers=[("set-cookie", "refresh_token=victim-session; Path=/auth; HttpOnly")], json={}
    )
    await client.post("/auth/refresh", headers={"Cookie": "refresh_token=victim-old"})

    upstream.reply = lambda request: httpx.Response(401, json={"detail": "No refresh token"})
    # Another browser, with no cookie at all (the test client above keeps its own cookies, as a
    # browser would, so the second visitor needs a client of its own).
    transport = httpx.ASGITransport(app=main.app, client=("198.51.100.7", 4321))
    async with httpx.AsyncClient(transport=transport, base_url="http://gateway.test") as other:
        response = await other.post("/auth/refresh")

    assert response.status_code == 401
    assert "cookie" not in upstream.requests[1].headers
    assert "victim" not in upstream.requests[1].headers.get("cookie", "")


def test_shared_client_stores_no_cookies() -> None:
    client = build_client()
    response = httpx.Response(
        200, headers=[("set-cookie", "a=1; Path=/")], request=httpx.Request("GET", "http://auth.test/x")
    )
    client.cookies.extract_cookies(response)
    assert list(client.cookies.jar) == []


async def test_client_cookies_are_forwarded_as_sent(client, upstream) -> None:
    await client.post("/auth/refresh", headers={"Cookie": "refresh_token=mine"})
    assert upstream.requests[0].headers["cookie"] == "refresh_token=mine"


async def test_redirects_are_returned_not_followed(client, upstream) -> None:
    upstream.reply = lambda request: httpx.Response(303, headers={"location": "http://app.test/"})
    response = await client.get("/auth/callback?code=c&state=s")
    assert response.status_code == 303
    assert response.headers["location"] == "http://app.test/"
    assert len(upstream.requests) == 1


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (httpx.ConnectError("refused"), 502),
        (httpx.RemoteProtocolError("bad"), 502),
        (httpx.ReadTimeout("slow"), 504),
        (httpx.ConnectTimeout("slow"), 504),
        (httpx.PoolTimeout("busy"), 503),
    ],
)
async def test_upstream_failures_map_to_clear_statuses(client, upstream, error, status) -> None:
    def fail(request):
        raise error

    upstream.reply = fail
    response = await client.get("/api/media/videos", headers=bearer())
    assert response.status_code == status
    assert response.json()["request_id"] == response.headers["x-request-id"]


# --- request ids and CORS ---


async def test_request_id_is_generated_returned_and_forwarded(client, upstream) -> None:
    response = await client.get("/api/media/videos", headers=bearer())
    request_id = response.headers["x-request-id"]
    assert len(request_id) == 32
    assert upstream.requests[0].headers["x-request-id"] == request_id


async def test_valid_client_request_id_is_kept_and_invalid_one_replaced(client, upstream) -> None:
    kept = await client.get("/api/media/videos", headers={**bearer(), "X-Request-Id": "abc-123"})
    bad = "bad id\twith spaces"
    replaced = await client.get("/api/media/videos", headers={**bearer(), "X-Request-Id": bad})
    assert kept.headers["x-request-id"] == "abc-123"
    assert upstream.requests[0].headers["x-request-id"] == "abc-123"
    assert replaced.headers["x-request-id"] != bad


async def test_cors_preflight_is_answered_without_a_token(client, upstream) -> None:
    response = await client.options(
        "/api/media/videos",
        headers={
            "Origin": "https://app.test",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "https://app.test"
    assert response.headers["access-control-allow-credentials"] == "true"
    assert "x-request-id" in response.headers
    assert upstream.requests == []


async def test_cors_preflight_from_unknown_origin_is_refused(client, upstream) -> None:
    response = await client.options(
        "/api/media/videos", headers={"Origin": "http://evil.test", "Access-Control-Request-Method": "GET"}
    )
    assert response.status_code == 400
    assert "access-control-allow-origin" not in response.headers


async def test_cors_headers_come_from_the_gateway_only(client, upstream) -> None:
    upstream.reply = lambda request: httpx.Response(
        200, headers={"access-control-allow-origin": "*"}, json={}
    )
    response = await client.get("/api/media/videos", headers={**bearer(), "Origin": "https://app.test"})
    assert response.headers.get_list("access-control-allow-origin") == ["https://app.test"]


async def test_cors_preflight_allows_the_methods_and_headers_the_app_uses(client, upstream) -> None:
    response = await client.options(
        "/api/media/videos/1",
        headers={
            "Origin": "https://app.test",
            "Access-Control-Request-Method": "PATCH",
            "Access-Control-Request-Headers": "authorization,content-type,x-request-id",
        },
    )
    assert response.status_code == 200
    assert "PATCH" in response.headers["access-control-allow-methods"]
    assert "HEAD" not in response.headers["access-control-allow-methods"]


async def test_cors_preflight_refuses_other_headers(client, upstream) -> None:
    response = await client.options(
        "/api/media/videos",
        headers={
            "Origin": "https://app.test",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "x-user-id",
        },
    )
    assert response.status_code == 400


async def test_cors_gives_null_and_unknown_origins_nothing(client, upstream) -> None:
    for origin in ("null", "https://evil.test", "http://app.test"):
        response = await client.get("/auth/billing/plans", headers={"Origin": origin})
        # Starlette still sends Allow-Credentials; without a matching Allow-Origin the browser
        # withholds the response, so Allow-Origin is what decides access.
        assert "access-control-allow-origin" not in response.headers, origin


async def test_cors_responses_vary_by_origin(client, upstream) -> None:
    response = await client.get("/auth/billing/plans", headers={"Origin": "https://app.test"})
    assert response.headers["access-control-allow-origin"] == "https://app.test"
    assert "origin" in response.headers["vary"].lower()
