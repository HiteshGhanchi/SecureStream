import httpx
import pytest

from app.services import oidc_provider

ISSUER = "https://issuer.example.com"
DISCOVERY = {
    "issuer": ISSUER,
    "authorization_endpoint": f"{ISSUER}/authorize",
    "token_endpoint": f"{ISSUER}/token",
    "jwks_uri": f"{ISSUER}/jwks",
}


@pytest.fixture
def serve(monkeypatch):
    """Route the provider's HTTP calls to a handler function."""

    def install(handler):
        monkeypatch.setattr(
            oidc_provider, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))
        )

    return install


@pytest.mark.asyncio
async def test_get_metadata_parses_and_caches(serve):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(200, json=DISCOVERY)

    serve(handler)
    first = await oidc_provider.get_metadata(ISSUER)
    second = await oidc_provider.get_metadata(ISSUER)

    assert first == second
    assert first.token_endpoint == f"{ISSUER}/token"
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_get_metadata_expires_after_ttl(serve, monkeypatch):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(200, json=DISCOVERY)

    serve(handler)
    now = [1000.0]
    monkeypatch.setattr(oidc_provider.time, "monotonic", lambda: now[0])
    await oidc_provider.get_metadata(ISSUER)
    now[0] += oidc_provider.settings.oidc_discovery_ttl_seconds + 1
    await oidc_provider.get_metadata(ISSUER)

    assert len(calls) == 2


@pytest.mark.parametrize(
    ("response", "message"),
    [
        pytest.param(httpx.Response(500), "request failed", id="server-error"),
        pytest.param(httpx.Response(200, text="<html>"), "request failed", id="not-json"),
        pytest.param(httpx.Response(200, json=[1, 2]), "malformed", id="not-an-object"),
        pytest.param(
            httpx.Response(200, json={**DISCOVERY, "issuer": "https://evil"}), "issuer", id="issuer"
        ),
        pytest.param(
            httpx.Response(200, json={k: v for k, v in DISCOVERY.items() if k != "jwks_uri"}),
            "missing",
            id="missing-field",
        ),
    ],
)
@pytest.mark.asyncio
async def test_get_metadata_errors_are_idp_unavailable(serve, response, message):
    serve(lambda request: response)

    with pytest.raises(oidc_provider.IdPUnavailableError, match=message):
        await oidc_provider.get_metadata(ISSUER)


@pytest.mark.asyncio
async def test_failed_discovery_is_not_cached(serve):
    responses = [httpx.Response(503), httpx.Response(200, json=DISCOVERY)]
    serve(lambda request: responses.pop(0))

    with pytest.raises(oidc_provider.IdPUnavailableError):
        await oidc_provider.get_metadata(ISSUER)
    assert (await oidc_provider.get_metadata(ISSUER)).issuer == ISSUER


@pytest.mark.asyncio
async def test_timeout_is_reported_as_timeout(serve):
    def handler(request):
        raise httpx.ReadTimeout("slow", request=request)

    serve(handler)

    with pytest.raises(oidc_provider.IdPTimeoutError):
        await oidc_provider.get_metadata(ISSUER)
    with pytest.raises(oidc_provider.IdPTimeoutError):
        await oidc_provider.request_tokens(f"{ISSUER}/token", {})


@pytest.mark.asyncio
async def test_connection_error_is_idp_unavailable(serve):
    def handler(request):
        raise httpx.ConnectError("refused", request=request)

    serve(handler)

    with pytest.raises(oidc_provider.IdPUnavailableError):
        await oidc_provider.get_jwks(f"{ISSUER}/jwks")


@pytest.mark.asyncio
async def test_get_jwks_requires_keys(serve):
    serve(lambda request: httpx.Response(200, json={"not": "keys"}))

    with pytest.raises(oidc_provider.IdPUnavailableError, match="no keys"):
        await oidc_provider.get_jwks(f"{ISSUER}/jwks")


@pytest.mark.asyncio
async def test_request_tokens_returns_tokens(serve):
    serve(lambda request: httpx.Response(200, json={"id_token": "a.b.c", "access_token": "x"}))

    tokens = await oidc_provider.request_tokens(f"{ISSUER}/token", {"code": "c"})

    assert tokens["id_token"] == "a.b.c"


@pytest.mark.asyncio
async def test_request_tokens_invalid_grant_is_rejected_login(serve):
    serve(lambda request: httpx.Response(400, json={"error": "invalid_grant"}))

    with pytest.raises(oidc_provider.TokenRequestRejectedError, match="invalid_grant"):
        await oidc_provider.request_tokens(f"{ISSUER}/token", {})


@pytest.mark.parametrize(
    "response",
    [
        pytest.param(httpx.Response(400, json={"error": "invalid_client"}), id="invalid-client-400"),
        pytest.param(httpx.Response(401, json={"error": "invalid_client"}), id="invalid-client-401"),
        pytest.param(httpx.Response(502), id="bad-gateway"),
        pytest.param(httpx.Response(200, json={"access_token": "x"}), id="no-id-token"),
        pytest.param(httpx.Response(200, text="oops"), id="not-json"),
    ],
)
@pytest.mark.asyncio
async def test_request_tokens_server_side_problems_are_idp_unavailable(serve, response):
    serve(lambda request: response)

    with pytest.raises(oidc_provider.IdPUnavailableError):
        await oidc_provider.request_tokens(f"{ISSUER}/token", {})


def test_backchannel_url_rewrites_only_matching_prefixes(monkeypatch):
    monkeypatch.setattr(
        oidc_provider.settings, "oidc_backchannel_rewrites", {"http://localhost:8080": "http://keycloak:8080"}
    )
    rewrite = oidc_provider.backchannel_url
    assert rewrite("http://localhost:8080/realms/a/protocol/openid-connect/token") == (
        "http://keycloak:8080/realms/a/protocol/openid-connect/token"
    )
    assert rewrite("http://localhost:8080") == "http://keycloak:8080"
    assert rewrite("http://localhost:80800/x") == "http://localhost:80800/x"
    assert rewrite("https://login.example.com/x") == "https://login.example.com/x"


async def test_discovery_goes_to_the_backchannel_address_but_checks_the_public_issuer(monkeypatch):
    public = "http://localhost:8080/realms/a"
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(
            200,
            json={
                "issuer": public,
                "authorization_endpoint": f"{public}/auth",
                "token_endpoint": f"{public}/token",
                "jwks_uri": f"{public}/certs",
            },
        )

    monkeypatch.setattr(
        oidc_provider.settings, "oidc_backchannel_rewrites", {"http://localhost:8080": "http://keycloak:8080"}
    )
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(oidc_provider, "_client", lambda: httpx.AsyncClient(transport=transport))

    metadata = await oidc_provider.get_metadata(public)

    assert seen == ["http://keycloak:8080/realms/a/.well-known/openid-configuration"]
    assert metadata.authorization_endpoint == f"{public}/auth"  # browsers still get the public URL


@pytest.mark.parametrize(
    ("url", "addresses"),
    [
        ("http://issuer.example.com", ["8.8.8.8"]),
        ("https://127.0.0.1", []),
        ("https://[::1]", []),
        ("https://169.254.169.254/latest", []),
        ("https://internal.example.com", ["10.0.0.5"]),
        ("https://internal.example.com", ["172.16.3.4"]),
        ("https://internal.example.com", ["192.168.1.1"]),
        ("https://cgnat.example.com", ["100.64.0.1"]),
        ("https://mixed.example.com", ["8.8.8.8", "127.0.0.1"]),
        ("https://mapped.example.com", ["::ffff:127.0.0.1"]),
        ("https://link-local.example.com", ["fe80::1"]),
        ("https://compat.example.com", ["::a9fe:a9fe"]),
        ("https://nat64.example.com", ["64:ff9b::a9fe:a9fe"]),
        ("https://6to4.example.com", ["2002:a9fe:a9fe::1"]),
        ("https://teredo.example.com", ["2001:0:4136:e378:8000:63bf:5601:5601"]),
        ("https://zero.example.com", ["0.0.0.0"]),  # noqa: S104 (an address to refuse, not a bind)
    ],
)
@pytest.mark.asyncio
async def test_private_or_plain_http_idps_are_refused(serve, monkeypatch, url, addresses):
    async def resolve(host):
        return addresses

    monkeypatch.setattr(oidc_provider, "_resolve", resolve)
    calls = []
    serve(lambda request: calls.append(request) or httpx.Response(200, json={}))
    with pytest.raises(oidc_provider.IdPNotAllowedError):
        await oidc_provider.get_metadata(url)
    with pytest.raises(oidc_provider.IdPNotAllowedError):
        await oidc_provider.request_tokens(f"{url}/token", {})
    assert calls == []


@pytest.mark.asyncio
async def test_endpoints_from_discovery_are_checked_too(serve, monkeypatch):
    async def resolve(host):
        return ["10.0.0.9"] if host == "internal" else ["8.8.8.8"]

    monkeypatch.setattr(oidc_provider, "_resolve", resolve)
    serve(lambda request: httpx.Response(200, json={**DISCOVERY, "jwks_uri": "https://internal/jwks"}))
    metadata = await oidc_provider.get_metadata(ISSUER)
    with pytest.raises(oidc_provider.IdPNotAllowedError):
        await oidc_provider.get_jwks(metadata.jwks_uri)


@pytest.mark.asyncio
async def test_operator_mapped_urls_are_trusted(serve, monkeypatch):
    monkeypatch.setattr(
        oidc_provider.settings, "oidc_backchannel_rewrites", {"http://localhost:8080": "http://keycloak:8080"}
    )
    issuer = "http://localhost:8080/realms/dev"
    serve(lambda request: httpx.Response(200, json={**DISCOVERY, "issuer": issuer}))
    assert (await oidc_provider.get_metadata(issuer)).issuer == issuer


@pytest.mark.asyncio
async def test_unresolvable_hosts_are_unavailable_not_allowed(serve, monkeypatch):
    async def resolve(host):
        raise OSError("no such host")

    monkeypatch.setattr(oidc_provider, "_resolve", resolve)
    with pytest.raises(oidc_provider.IdPUnavailableError) as info:
        await oidc_provider.get_metadata(ISSUER)
    assert not isinstance(info.value, oidc_provider.IdPNotAllowedError)
