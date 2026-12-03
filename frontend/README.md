# SecureStream frontend

The product UI: the public landing page, sign-in, the company library and uploads, the watch
page, sharing, company administration, and the page recipients open from a share link. A single
page app in React 19, built with Vite 8 and TypeScript 6. It talks to the API gateway only.

Written from scratch in F9. The StreamFlow app that was copied into this folder in F1 is gone.

## Running it

With the stack (`make up` from the repository root), the app is served on http://localhost:5173.
This is the production build behind nginx, with the dev-only helpers switched on
(`VITE_DEV_TOOLS=true` in [`docker-compose.yml`](../docker-compose.yml)).

For live reload while you change the code:

```bash
docker compose stop frontend      # frees port 5173
cd frontend
cp .env.example .env.local        # once
npm run dev                       # Vite on http://localhost:5173 (strict port)
```

Vite reads `.env.local`. Restart `npm run dev` after changing it: values are inlined at build
time, not read at run time.

## Configuration

Two settings, both in [`.env.example`](.env.example):

| Variable | Default | What |
|---|---|---|
| `VITE_API_BASE_URL` | `http://localhost:8001` | The API gateway. Every API call and playback URL goes through it. |
| `VITE_DEV_TOOLS` | `true` in the example, `false` in the image | Shows dev-only helpers, such as publishing a simulated DNS record on the company page. Never `true` in production. |

For the production image these are build arguments (`VITE_API_BASE_URL`, `VITE_DEV_TOOLS`), and
the Content-Security-Policy origins are runtime variables (see [Production image](#production-image)).

## Structure

```
src/
  App.tsx            routes (React Router in library mode: createBrowserRouter)
  main.tsx           entry point
  auth/              session context and provider, route guards (RequireAuth, RequireRole)
  components/        app shell, Player, Dialog (native <dialog>), form fields, shared UI
  lib/
    api.ts           API client: sends the access token, refreshes once and retries once on 401
    session.ts       access token in memory, refresh through the cookie, sign-out
    upload.ts        presigned POST to object storage, progress, upload-complete
    fieldAria.ts     keeps aria-invalid and aria-describedby in step with validation
    errors.ts        one ApiError type for every API failure, with a readable message
    config.ts        build-time settings
    useResource.ts   loads a resource, reloads it, and polls while asked to
    billing.ts       Paddle.js checkout, waiting for a plan change, money formatting
    limits.ts        plan and seat limit errors, as sentences
  pages/
    public/          landing, sign-in, sign-up, magic link
    app/             library, video page (watch, settings, sharing, viewer analytics), upload, profile
    admin/           company, users and roles, plan, invoices
    share/           recipient page (email code, watch)
  styles/            tokens.css (colours, spacing), base.css, components.css
  test/              test setup
e2e/                 Playwright journey and helpers
nginx/               templates for the production image (security headers, SPA fallback)
```

Routes (in `src/App.tsx`). The paths `/`, `/login`, `/signup`, `/auth/magic` and `/s/:slug` are
fixed by the backend's emails and redirects, so change them only together with auth and media-service.

| Path | Who | What |
|---|---|---|
| `/` | everyone | Landing page. After SSO sign-in, auth sends the browser here, and it forwards to the remembered page or `/videos`. |
| `/login` | visitors | Work email; starts SSO or emails a sign-in link. `?error=<code>` shows what the SSO callback reports. |
| `/signup` | visitors | Create a company (the person becomes its owner). |
| `/auth/magic?token=` | visitors | Consumes a magic link. The page POSTs the token itself, so mail scanners cannot use it up. |
| `/s/:slug` | recipients | Share link: status, who shared it, the masked recipient, then the code and the player. |
| `/videos`, `/videos/:id` | signed in | Library, and one video (watch, share, viewer analytics, settings). |
| `/profile` | signed in | The signed-in person. |
| `/admin/company`, `/admin/users`, `/admin/plan`, `/admin/billing` | owner and admin | Company settings and domain proof, IdP settings, users and roles, plan and usage, plan changes, invoices. |

## How it works

**Sessions.** The access token is kept in memory only, never in `localStorage`. The refresh token
is an httpOnly cookie that auth rotates on every use, and presenting a used one ends the whole
session. So refreshes never run in parallel: a tab shares one in-flight refresh, and tabs
serialise through the Web Locks API. Signing out in one tab signs out the others (BroadcastChannel).
Signing out always succeeds locally, even when the API cannot be reached.

**Requests.** `api()` sends the token, and on a `401` refreshes once and retries once. A second
`401` is shown to the caller.

**Upload.** The app asks media-service for a presigned POST, then sends the file straight to
object storage with `XMLHttpRequest` (for upload progress; `fetch` has none). The policy fields
come before the file, as the policy requires. Then `upload-complete` is called. The library polls
every 5 seconds while any video is `pending_upload`, `uploaded` or `processing`.

**Playback.** `Player` starts a playback session and gives hls.js the playlist URL. hls.js is
loaded on first play, so it is its own chunk. Safari without Media Source Extensions plays HLS
natively. The quality picker appears when there is more than one rendition.

- A moving watermark shows the viewer's email and the current time. The page draws it, over the video.
- `controlsList` hides download, fullscreen and remote playback, and picture-in-picture is off.
  Fullscreen is applied to the frame, not the `<video>`, so the watermark stays on screen.
- Heartbeats are sent every `heartbeat_interval_seconds`, and once more when the page is hidden
  (with `keepalive`).
- When the playback token or a segment URL expires (401 or 403), the player starts playback again
  at the same position, without a message. It gives up after four restarts in a minute.

The watermark deters copying and shows who leaked a copy. It does not prevent copying, and the
app does not use DRM.

**Recipients.** `/s/:slug` shows the link's status. The recipient asks for a 6-digit code, which
is emailed to the link's address. The viewer token from verifying the code is kept only in this
tab's memory. Media error codes (`link_revoked`, `link_expired`, `link_exhausted`,
`video_unavailable`) are shown as sentences.

**Forms.** Errors appear only after someone has interacted with a field or submitted the form
(CSS `:user-invalid`). `fieldAria.ts` sets `aria-invalid` and `aria-describedby` to match, and
announces a new error once through a single polite live region.

## Billing

Owners and admins manage the plan under `/admin/plan` and `/admin/billing`. The API does the work
and is described in [`auth/AUTH_README.md`](../auth/AUTH_README.md#billing-f10).

- **Plan.** The current plan and its status: a past-due banner with a link to update the payment
  method, or the date a cancellation takes effect, with "Keep my plan". Usage meters for storage,
  minutes this month, active links and people. A grid of plans with their limits and placeholder
  USD prices. Choosing a plan opens a dialog that shows the price now and at renewal. Cancelling
  moves the company to Free at the end of the period.
- **Invoices.** Date, number, amount and status. The PDF link is fetched when asked for. In
  simulated mode no PDF is available, and the page says so.
- **Checkout.** Paddle.js (`@paddle/paddle-js`) loads on first use and opens Paddle's overlay. With
  `BILLING_PROVIDER=fake` (what dev compose uses), a "Simulated checkout" dialog opens instead and takes no payment.
- After a change, the page polls `/auth/billing` until the plan has changed, then refreshes the
  access token, so the new limits apply at once.
- Limit errors on upload, share links, people and sign-in are shown as sentences, with a link to the
  plan page for owners and admins.

The Paddle origins are runtime settings, because Paddle publishes no official list. The Content-
Security-Policy takes them from these variables. The defaults are set in the [`Dockerfile`](Dockerfile);
compose does not set them, so override them in the frontend service's environment when needed.
Values are space-separated origins.

| Variable | Default | Used for |
|---|---|---|
| `PADDLE_SCRIPT_ORIGINS` | `https://cdn.paddle.com` | `script-src`: Paddle.js |
| `PADDLE_FRAME_ORIGINS` | `https://sandbox-buy.paddle.com https://buy.paddle.com` | `frame-src`: the checkout overlay |
| `PADDLE_CONNECT_ORIGINS` | `https://*.paddle.com` | `connect-src`: requests from the page |
| `PADDLE_IMG_ORIGINS` | `https://*.paddle.com` | `img-src`: images |

These defaults are not yet verified in a browser. When you run a sandbox checkout, watch the
browser console for blocked scripts or frames, and tighten the list once you know which origins
Paddle uses.

## Testing

```bash
npm test          # Vitest + Testing Library: 41 unit tests (API client, session, upload, errors, format, plan limits, money, pages)
npm run lint      # ESLint
npm run typecheck # tsc -b --noEmit
npm run build     # type check, then the production build
```

From the repository root, `make test-unit`, `make lint` and `make e2e` run these for the frontend too.

End to end: `make e2e` (needs `make up`; it installs Chromium on first run).
The Playwright tests in [`e2e/journey.spec.ts`](e2e/journey.spec.ts) use the running stack, with
nothing mocked:

1. Sign in as a Company A owner through the dev Keycloak of that company.
2. Upload a 6-second clip ([`e2e/fixtures/sample.mp4`](e2e/fixtures/sample.mp4)) and wait for Ready.
3. Play it, and check the watermark shows the owner's email.
4. Share it with an outside address. The invitation and the code are read from Mailpit's API.
5. Open the link as the recipient, verify the code, play it, and check the watermark shows their email.
6. Revoke the link as the owner; the recipient is refused.
7. Sign in as a Company B user: the video is "Video not found", and it is absent from the library.
8. Delete the video.

The journey takes about 20 seconds on a local machine, plus transcoding time. A second test checks
that signed-out visitors are sent to sign-in and that the landing page loads.

CI: [`.github/workflows/frontend.yml`](../.github/workflows/frontend.yml) runs lint, the type
check, unit tests, the build and the production image build. The Playwright run is in
[`.github/workflows/compose-smoke.yml`](../.github/workflows/compose-smoke.yml), against the
whole stack. Failure reports are uploaded as artifacts.

## Production image

The [`Dockerfile`](Dockerfile) has two stages. A Node stage runs `npm ci` and `npm run build`. The
runtime stage is `nginxinc/nginx-unprivileged`, which runs as a non-root user and listens on 8080.

- **Single page app:** every path that is not a file falls back to `index.html`.
- **Caching:** `/assets/` is fingerprinted and cached for a year; `index.html` is `no-cache`.
- **Health:** `GET /healthz` returns `ok`, and the image's healthcheck uses it.
- **Content-Security-Policy:** `nginx/security-headers.inc.template` is filled in at start-up from
  `API_ORIGIN` (the gateway), `STORAGE_ORIGIN` (object storage) and the Paddle origins (see
  [Billing](#billing)). Scripts come from the app's own origin and Paddle's script origin. Styles
  come from the app's own origin (inline styles are allowed). Images, video and segments may also
  come from object storage, and images from Paddle. Frames are allowed only for Paddle's checkout.
  The app cannot be framed (`frame-ancestors 'none'`).
- **Other headers:** `nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`, and a `Permissions-Policy`
  that turns off camera, microphone and geolocation.

In production the app and the API must share a site (see Limitations).

## Limitations

- **HTTPS outside localhost.** Refreshes are serialised across tabs with the Web Locks API, which
  browsers only offer on secure origins (HTTPS, or `localhost`). Served over plain HTTP from any
  other host, two tabs refreshing at once look like token reuse to auth and end the session.
- **Firefox and Safari ignore `controlsList="nofullscreen"`.** Their native fullscreen button
  makes the `<video>` fullscreen, without the watermark. Use the app's own fullscreen button.
- **Cross-site deployment.** The refresh cookie is `SameSite=Strict`. The app and the API must be
  on the same site. In development both are on `localhost`, which is the same site. If they are
  deployed on different sites, the browser will not send the refresh cookie, so the session does
  not survive a reload.
- **No DRM, and the watermark does not prevent copying.** Segments are presigned and short-lived,
  but a viewer can still record the screen.
- **Billing is simulated unless the API is set to Paddle's sandbox.** Live payments are refused by
  the API's settings. What going live needs is in [`docs/PADDLE_GO_LIVE.md`](../docs/PADDLE_GO_LIVE.md).
  The landing page lists plans without prices.
