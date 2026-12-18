"""The Paddle API client against a fake transport: what it sends, and how failures map (F10)."""

import json

import httpx
import pytest

from app.billing.paddle import PaddleProvider
from app.billing.provider import BillingProviderError
from app.models.db_models import BillingSubscription


class Recorder:
    def __init__(self, reply: httpx.Response | Exception) -> None:
        self.reply = reply
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply

    @property
    def body(self) -> dict:
        return json.loads(self.requests[-1].content or b"{}")


def provider(reply: httpx.Response | Exception) -> tuple[PaddleProvider, Recorder]:
    recorder = Recorder(reply)
    return PaddleProvider("pdl_sdbx_apikey_test", 4.0, transport=httpx.MockTransport(recorder)), recorder


def subscription() -> BillingSubscription:
    return BillingSubscription(provider_subscription_id="sub_123", currency_code="USD", plan_id="pro")


async def test_checkout_creates_a_transaction_with_the_company_in_custom_data():
    paddle, sent = provider(httpx.Response(201, json={"data": {"id": "txn_abc"}}))
    session = await paddle.create_checkout(
        company_id=7, checkout_id="chk-1", price_id="pri_pro", customer_id=None
    )
    assert session.transaction_id == "txn_abc"
    request = sent.requests[0]
    assert (request.method, str(request.url)) == ("POST", "https://sandbox-api.paddle.com/transactions")
    assert request.headers["Authorization"] == "Bearer pdl_sdbx_apikey_test"
    assert request.headers["Paddle-Version"] == "1"
    assert sent.body == {
        "items": [{"price_id": "pri_pro", "quantity": 1}],
        "custom_data": {"ss_company_id": "7", "ss_checkout_id": "chk-1"},
    }


async def test_a_known_customer_is_reused():
    paddle, sent = provider(httpx.Response(201, json={"data": {"id": "txn_abc"}}))
    await paddle.create_checkout(company_id=7, checkout_id="chk-1", price_id="pri_pro", customer_id="ctm_1")
    assert sent.body["customer_id"] == "ctm_1"


async def test_plan_changes_are_prorated_immediately():
    paddle, sent = provider(httpx.Response(200, json={"data": {}}))
    await paddle.change_plan(subscription(), "pri_business")
    assert (sent.requests[0].method, sent.requests[0].url.path) == ("PATCH", "/subscriptions/sub_123")
    assert sent.body == {
        "items": [{"price_id": "pri_business", "quantity": 1}],
        "proration_billing_mode": "prorated_immediately",
    }


async def test_cancel_waits_for_the_end_of_the_period():
    paddle, sent = provider(httpx.Response(200, json={"data": {}}))
    await paddle.cancel(subscription())
    assert sent.requests[0].url.path == "/subscriptions/sub_123/cancel"
    assert sent.body == {"effective_from": "next_billing_period"}


async def test_keeping_the_plan_removes_the_scheduled_change():
    paddle, sent = provider(httpx.Response(200, json={"data": {}}))
    await paddle.remove_scheduled_change(subscription())
    assert sent.body == {"scheduled_change": None}


async def test_preview_reads_the_totals():
    paddle, _ = provider(
        httpx.Response(
            200,
            json={
                "data": {
                    "currency_code": "EUR",
                    "next_billed_at": "2027-01-03T10:00:00Z",
                    "immediate_transaction": {"details": {"totals": {"grand_total": "12000"}}},
                    "next_transaction": {"details": {"totals": {"grand_total": "23880"}}},
                }
            },
        )
    )
    result = await paddle.preview_change(subscription(), "pri_business")
    assert (result.immediate_total, result.next_total, result.currency_code) == (12000, 23880, "EUR")
    assert result.next_billed_at is not None


async def test_invoice_pdf_link_is_fetched_inline():
    paddle, sent = provider(httpx.Response(200, json={"data": {"url": "https://paddle.test/inv.pdf"}}))
    assert await paddle.invoice_pdf_url("txn_1") == "https://paddle.test/inv.pdf"
    assert sent.requests[0].url.params["disposition"] == "inline"


async def test_portal_links():
    urls = {
        "general": {"overview": "https://portal/o"},
        "subscriptions": [{"update_subscription_payment_method": "https://portal/pm"}],
    }
    paddle, sent = provider(httpx.Response(201, json={"data": {"urls": urls}}))
    links = await paddle.portal_links("ctm_1", ["sub_123"])
    assert (links.overview, links.update_payment_method) == ("https://portal/o", "https://portal/pm")
    assert sent.body == {"subscription_ids": ["sub_123"]}


async def test_paddle_errors_keep_their_code_and_are_not_retryable():
    paddle, _ = provider(
        httpx.Response(
            400, json={"error": {"code": "subscription_locked_pending_changes", "detail": "Pending changes"}}
        )
    )
    with pytest.raises(BillingProviderError) as caught:
        await paddle.change_plan(subscription(), "pri_business")
    assert (caught.value.code, caught.value.retryable) == ("subscription_locked_pending_changes", False)


@pytest.mark.parametrize(
    "reply", [httpx.Response(503, text="down"), httpx.ConnectError("refused"), httpx.ReadTimeout("slow")]
)
async def test_outages_and_timeouts_are_retryable(reply):
    paddle, _ = provider(reply)
    with pytest.raises(BillingProviderError) as caught:
        await paddle.cancel(subscription())
    assert caught.value.retryable is True


async def test_a_paused_subscription_is_canceled_immediately():
    paddle, sent = provider(httpx.Response(200, json={"data": {}}))
    await paddle.cancel(subscription(), immediately=True)
    assert sent.body == {"effective_from": "immediately"}


async def test_resume_starts_billing_again_now():
    paddle, sent = provider(httpx.Response(200, json={"data": {}}))
    await paddle.resume(subscription())
    assert (sent.requests[0].method, sent.requests[0].url.path) == ("POST", "/subscriptions/sub_123/resume")
    assert sent.body == {"effective_from": "immediately"}


# --- Reading, for reconciliation (F13) ---


def remote_subscription(sub_id: str) -> dict:
    return {
        "id": sub_id,
        "status": "active",
        "customer_id": "ctm_1",
        "currency_code": "USD",
        "updated_at": "2026-12-01T10:00:00Z",
        "items": [{"price": {"id": "pri_pro", "product_id": "pro_1"}}],
    }


def paddle_with(handler) -> tuple[PaddleProvider, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    return PaddleProvider("pdl_sdbx_apikey_test", 4.0, transport=httpx.MockTransport(record)), seen


async def test_subscriptions_are_listed_by_id_following_the_cursor_on_the_same_host():
    def handler(request: httpx.Request) -> httpx.Response:
        if "after" not in request.url.params:
            return httpx.Response(
                200,
                json={
                    "data": [remote_subscription("sub_a")],
                    # Only the cursor is used: the next request stays on Paddle's sandbox host.
                    "meta": {
                        "pagination": {
                            "has_more": True,
                            "next": "https://elsewhere.test/subscriptions?after=sub_a",
                        }
                    },
                },
            )
        return httpx.Response(
            200, json={"data": [remote_subscription("sub_b")], "meta": {"pagination": {"has_more": False}}}
        )

    paddle, seen = paddle_with(handler)
    found = await paddle.get_subscriptions(["sub_a", "sub_b", "sub_gone"])

    assert sorted(found) == ["sub_a", "sub_b"]
    assert found["sub_a"].updated_at.isoformat() == "2026-12-01T10:00:00+00:00"
    assert [r.url.host for r in seen] == ["sandbox-api.paddle.com", "sandbox-api.paddle.com"]
    assert seen[0].url.params["id"] == "sub_a,sub_b,sub_gone"
    assert seen[0].url.params["per_page"] == "200"
    assert seen[1].url.params["after"] == "sub_a"


async def test_more_than_one_page_of_ids_is_asked_in_chunks():
    paddle, seen = paddle_with(lambda _: httpx.Response(200, json={"data": [], "meta": {"pagination": {}}}))
    await paddle.get_subscriptions([f"sub_{i}" for i in range(450)])
    assert [len(r.url.params["id"].split(",")) for r in seen] == [200, 200, 50]


async def test_an_unknown_transaction_is_none_and_outages_stay_errors():
    paddle, _ = paddle_with(lambda _: httpx.Response(404, json={"error": {"code": "entity_not_found"}}))
    assert await paddle.get_transaction("txn_x") is None

    paddle, _ = paddle_with(lambda _: httpx.Response(503))
    with pytest.raises(BillingProviderError) as info:
        await paddle.get_transaction("txn_x")
    assert info.value.retryable and info.value.status == 503


async def test_a_transaction_is_read():
    paddle, seen = paddle_with(
        lambda _: httpx.Response(
            200, json={"data": {"id": "txn_1", "status": "completed", "subscription_id": "sub_1"}}
        )
    )
    transaction = await paddle.get_transaction("txn_1")
    assert transaction is not None
    assert (transaction.status, transaction.subscription_id) == ("completed", "sub_1")
    assert seen[0].url.path == "/transactions/txn_1"


async def test_one_unreadable_subscription_is_recorded_and_the_others_are_still_read():
    odd = {**remote_subscription("sub_odd"), "items": []}  # a subscription without items
    paddle, _ = paddle_with(
        lambda _: httpx.Response(
            200,
            json={"data": [odd, remote_subscription("sub_ok")], "meta": {"pagination": {"has_more": False}}},
        )
    )
    found = await paddle.get_subscriptions(["sub_odd", "sub_ok"])
    assert sorted(found) == ["sub_ok"]
    assert paddle.unparseable == ["sub_odd"]
