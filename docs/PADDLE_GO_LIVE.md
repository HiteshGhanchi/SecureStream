# Going live with Paddle

This note is for the account owner, not for code. It lists what Paddle requires before SecureStream
can take real payments, what the repository must change first, and the decisions only the owner can
make. Live payments are not possible in the current code: `PADDLE_ENVIRONMENT` only accepts
`sandbox`, and the settings check refuses live keys (ADR 0010).

Paddle facts were checked on 2026-12-03. Paddle changes its pages, so check the links again before
you act on them.

## 1. Paddle requirements

Work through these in order. Sandbox and live are separate: a live account has its own catalog,
API keys, client-side tokens and notification destinations, so each one is created again in live.

1. **Create a live account.** Sign up at https://vendors.paddle.com/signup, then follow the
   go-live checklist: https://developer.paddle.com/build/go-live-checklist
2. **Verify the business.** An account admin completes verification in Paddle, under Get started.
   Paddle asks for personal details, the legal business name and address, the website, what you
   sell, and any documents it requests:
   https://www.paddle.com/help/start/account-verification
3. **Check the acceptable-use policy.** The product must be something Paddle allows to be sold:
   https://www.paddle.com/help/start/intro-to-paddle/what-am-i-not-allowed-to-sell-on-paddle
4. **Publish the website pages Paddle needs.** A public terms of service, privacy policy and refund
   policy; prices that match the Paddle catalog; and a contact email or form reachable from the
   homepage. The application has none of these pages yet (the frontend has no terms, privacy or
   refund pages).
5. **Get domains approved.** Live checkout works only on approved domains. Each subdomain needs its
   own approval: `app.example.com` is not covered by an approved `example.com`. Domains cannot be
   submitted through the API; check their status with the checkout domains endpoint:
   https://www.paddle.com/help/start/account-verification/what-is-domain-verification and
   https://developer.paddle.com/api-reference/checkout-domains
6. **Set the default payment link** to a page on an approved domain, where Paddle.js is loaded:
   https://developer.paddle.com/build/transactions/default-payment-link
7. **Recreate the catalog in live.** Create the products and prices for Pro and Business, keep a
   record of the sandbox and live IDs, and set tax and currency:
   https://developer.paddle.com/concepts/sell/supported-currencies and
   https://developer.paddle.com/build/products/offer-localized-pricing
8. **Create live credentials:**
   - a live API key (`pdl_live_apikey_...`): https://developer.paddle.com/api-reference/about/authentication
   - a live client-side token (`live_...`): https://developer.paddle.com/paddle-js/about/client-side-tokens
   - a live notification destination, with its own secret: https://developer.paddle.com/webhooks/about/notification-destinations
   - the live API base URL is `https://api.paddle.com`, and sandbox uses `https://sandbox-api.paddle.com`:
     https://developer.paddle.com/sdks/sandbox
9. **Restrict webhook sources if you want to.** Paddle publishes its sending IP addresses through an
   API, and they can change. Read the list from `GET /ips` rather than copying it:
   https://developer.paddle.com/api-reference/ip-addresses/get-ip-addresses and
   https://developer.paddle.com/webhooks/about/respond-to-webhooks. The repository has no allowlist
   yet (see section 2).
10. **Set up payouts and dunning.** Paddle pays out to the account's payout settings. Payment
    recovery and cancellation flows are part of Paddle Retain:
    https://www.paddle.com/help/manage/get-paid/how-do-i-set-up-my-payout-settings and
    https://developer.paddle.com/build/retain
11. **Test a real live payment, refund it, then open to customers.** The reconciliation job and
    alerting on failed notifications must exist before this step (section 2). The reconciliation job
    exists now ([ADR 0014](adr/0014-billing-reconciliation.md), `make billing-reconcile`); run it
    against the Paddle account before this step.

## 2. Repository changes needed for live mode

Nothing below is done yet. Each item is a code change, so it needs its own review and tests.

- **Allow live in settings** (`auth/app/core/config.py`). `paddle_environment` is
  `Literal["sandbox"]`, and the validator in `check_billing` requires the `pdl_sdbx_apikey_` prefix
  and a `test_` client token. Both rules need a live branch. Keep the two branches apart: a live key
  must never be accepted together with the sandbox setting, and the reverse.
- **Use the live API host** (`auth/app/billing/paddle.py`). `SANDBOX_BASE_URL` is a constant that
  every Paddle call uses. It must follow the environment.
- **Widen the frontend checkout type** (`frontend/src/lib/types.ts`). `CheckoutConfig.environment`
  is typed as `'sandbox'` only. `loadPaddle` in `frontend/src/lib/billing.ts` already maps any
  other value to Paddle's production environment.
- **Reconciliation job** (built in F13, [ADR 0014](adr/0014-billing-reconciliation.md); `make billing-reconcile`). Paddle recommends a job that compares
  subscriptions with the Paddle API and repairs drift. Without it, a missed webhook leaves the
  company on the wrong plan until someone fixes it by hand.
- **Failed-notification alerts** (planned for F11). Watch for webhooks that answer with an error
  and for events stored as `unmatched`.
- **Webhook source allowlist** (optional). Not built. If you add one, take the addresses from
  `GET /ips` (section 1, step 9).
- **Live catalog IDs and secrets** (environment). `PADDLE_PRODUCT_IDS` (product to plan),
  `PADDLE_PRICE_IDS` (plan to price), `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN` and
  `PADDLE_WEBHOOK_SECRET` must all come from the live account. Do not reuse the sandbox
  notification secret. The code default is already `paddle`; only dev compose and the tests set `fake`.
- **Content-Security-Policy** (`frontend/Dockerfile`, `PADDLE_*_ORIGINS`). The defaults already
  include both the sandbox and the production checkout frame. Still open a live checkout in a
  browser and check the console for blocked origins (see the frontend README).
- **Sandbox-only tooling.** The simulated provider and its dev endpoints return 404 when the
  provider is `paddle`. The Playwright billing test uses the simulated provider, so it does not
  test live Paddle.

## 3. Owner decisions still open

These choices change the code or the price list. They are not settled in the repository.

1. **Pricing model.** Flat tiers with seat caps (the current design, ADR 0006), or a price per
   person? The Plan page once said "priced per person", and that copy has been removed. Per-seat
   pricing would mean keeping the Paddle item quantity in step with seat changes.
2. **Real prices**, and whether to offer an annual plan (for example, two months free). Annual
   needs a second price for each product.
3. **Currencies and tax.** USD is the base price, and Paddle converts it. Do you also set local
   prices for markets such as the euro, pound or rupee? Are prices shown with or without tax?
4. **Trial.** A card-required trial on Pro and Business, set on the Paddle price, or none?
5. **Past due.** The application keeps the plan while Paddle retries a failed payment. Decide how
   long to keep that, and whether Paddle Retain should pause or cancel when retries run out.
6. **Who may buy, change and cancel.** Owners and admins (the current rule), or owners only?
7. **Storage limit.** Uploaded source files only (the current rule), or renditions too?
8. **Minutes reset.** On the UTC calendar month (the current rule), or each customer's billing date?
9. **Seats.** Do invited people who have never signed in use a seat? The current rule says yes.
10. **Manual or enterprise plans** outside Paddle. Not in the current design.
11. **Eligibility and trademark.** Confirm that Paddle accepts sellers in your country and your payout
    method, and check the SecureStream name before you sell (ROADMAP, "Decisions already made").

The placeholder limits (storage, minutes, seats, links and upload size per plan) are in
`auth/AUTH_README.md`, in the Billing section. They are not prices; the owner sets those.
