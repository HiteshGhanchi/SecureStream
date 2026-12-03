# ADR 0009: Frontend architecture

- Status: accepted
- Date: 2026-12-03

## Context

F9 replaces the copied StreamFlow frontend with an app written from scratch (ROADMAP F9). It
must cover the public landing page and sign-in, the company library, upload, watching with a
moving watermark, sharing, company administration, and the page recipients open from an email.
It sits behind the API gateway (ADR 0002, ADR 0007) and object storage serves the video bytes
straight to the browser (ADR 0005). Three constraints shape the choices:

- The browser holds the only copy of the session. The refresh token has to survive a reload and
  must not be readable by scripts (a stolen token is a stolen session).
- Refresh tokens rotate, and reusing a rotated token ends the session (ADR 0002). Two refreshes
  racing each other would look like a reuse attack.
- Video and playlists are authorised per request with short-lived URLs, and the watermark must be
  visible to the viewer on every frame they watch.

## Options

Where the browser talks to:

1. Static single page app calling the gateway directly, with CORS and credentials. The app is
   served from its own origin (nginx image); the API is on another origin.
2. Backend for frontend: a server beside the SPA holds the tokens and the browser only has a
   session cookie for that server.
3. Same-origin proxy: the app's web server also forwards `/auth/*` and `/api/*` to the gateway, so
   everything is first-party and there is no CORS.

Where the access and refresh tokens live:

1. `localStorage` for both: survives reloads, and any script on the page can read them.
2. Access token in memory, refresh token in an httpOnly cookie that auth rotates; a fresh access
   token is fetched on load and before expiry.
3. Both in httpOnly cookies, with the gateway reading the access token from a cookie. Every
   state-changing call then needs CSRF protection, and the gateway's token contract (ADR 0002)
   changes.

Watermark:

1. Drawn by the page over the `<video>`, with the viewer's email and the time, moving every few
   seconds.
2. Burned into the video per viewer during transcoding (one rendition set per viewer).

Libraries:

1. A full UI kit (component library with its own theming and data fetching) versus plain CSS.
2. A data-fetching cache (for example TanStack Query) versus a small hook.
3. React Router in library mode (`createBrowserRouter`) versus a framework with server rendering.
4. hls.js for playback versus native HLS only. Chrome, Edge and Firefox have no native HLS, so
   hls.js is needed; Safari plays HLS natively and is the fallback path.

## Decision

- **Option 1: a static SPA that calls the gateway directly.** The gateway is already the single
  entry point and holds the verification logic, so a backend for frontend would add a second
  service with its own session state and a second place where tokens are handled. The app is
  static files behind nginx. The IETF draft on OAuth for browser-based apps describes a
  backend-for-frontend pattern as the recommended one, with tokens in the browser and rotating
  refresh tokens as the alternative
  ([draft-ietf-oauth-browser-based-apps](https://datatracker.ietf.org/doc/draft-ietf-oauth-browser-based-apps/)).
  We take the browser-token alternative: the gateway is already the one API boundary, and a
  backend for frontend would need a session store of its own. The draft's constraints still apply
  (no tokens in web storage, refresh-token rotation), and the reasons are the ones given above.
- **Option 2 for tokens.** Scripts cannot read an httpOnly cookie, and `localStorage` is readable
  by any script that runs on the page
  ([OWASP HTML5 Security Cheat Sheet, Local Storage](https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html)).
  The access token is kept in memory (`src/lib/session.ts`) and lasts 10 minutes. The refresh
  cookie is `SameSite=Strict` ([MDN, SameSite](https://developer.mozilla.org/en-US/docs/Web/HTTP/Cookies#samesite_attribute)),
  so browsers do not send it on cross-site requests. Refreshes run one at a time: one in-flight
  promise per tab, and the Web Locks API across tabs
  ([MDN, Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)). Sign-out
  in one tab is broadcast to the others
  ([MDN, BroadcastChannel](https://developer.mozilla.org/en-US/docs/Web/API/BroadcastChannel)).
- **Watermark drawn by the page.** Burning the email into each viewer's copy would mean one
  transcoded rendition set per viewer, which multiplies storage and transcoding cost for every
  playback. A page overlay costs nothing per view, shows the current time, and moves. It is a
  deterrent and a trace, not a control: anyone can remove an overlay in the browser's developer
  tools or record the screen. The per-viewer variant with leak tracing (F7b) is the business
  tier's answer, and it is deferred.
- **Dependencies.** React Router in library mode for the routes, since the app has no server
  rendering to justify a framework. No data-fetching library: `useResource` is a small hook
  (with polling where a page needs it), and the app has no shared cache to keep. No UI library: forms use native inputs and
  `<dialog>` with `showModal()` ([MDN, dialog](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/dialog)),
  and colours are CSS custom properties in `src/styles/tokens.css`, using `light-dark()`
  ([MDN, light-dark()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/light-dark))
  with a media-query fallback for browsers without it. This keeps the bundle small (hls.js is its
  own chunk, loaded when someone presses play) and leaves accessibility in our hands. Uploads use
  `XMLHttpRequest` because `fetch` has no upload progress events
  ([MDN, XMLHttpRequestUpload](https://developer.mozilla.org/en-US/docs/Web/API/XMLHttpRequestUpload)).
  Versions are pinned exactly in `frontend/package.json`.

## Consequences

- The app and the API must be on the same site (scheme and registrable domain). In development
  both are `localhost`. In production they must be placed on one site: either a shared parent
  domain, or a same-origin proxy (option 3), which we will consider when the deploy round picks
  the hosting. Until then a cross-site deployment would break refresh, and the frontend README says so.
- Every page load (and the first request after the access token expires) costs one refresh call.
  That is the price of keeping the token out of storage.
- The CORS allow-list and the object storage CORS policy must list the app origin
  (`CORS_ALLOWED_ORIGINS`, `-s3.allowedOrigins`). The production image's Content-Security-Policy
  names the API and storage origins at start-up (`API_ORIGIN`, `STORAGE_ORIGIN`).
- Anything that needs a new front-end library must justify itself against the plain-CSS and
  small-hook approach above. The UI is ours to test and make accessible, which the Playwright
  journey and the form-accessibility layer (`src/lib/fieldAria.ts`) cover.
- Watermark removal is not prevented. Anyone who must stop a leak needs F7b, or DRM, which is out
  of scope (ADR 0005, ROADMAP F12 threat model).

## Sources

- [draft-ietf-oauth-browser-based-apps](https://datatracker.ietf.org/doc/draft-ietf-oauth-browser-based-apps/) (token handling for browser apps)
- [OWASP HTML5 Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html) (web storage)
- [MDN: Cookies and SameSite](https://developer.mozilla.org/en-US/docs/Web/HTTP/Cookies#samesite_attribute)
- [MDN: Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API), [MDN: BroadcastChannel](https://developer.mozilla.org/en-US/docs/Web/API/BroadcastChannel)
- [MDN: light-dark()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/light-dark), [MDN: dialog](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/dialog), [MDN: XMLHttpRequestUpload](https://developer.mozilla.org/en-US/docs/Web/API/XMLHttpRequestUpload)
- [hls.js](https://github.com/video-dev/hls.js) (pinned at 1.7.4 in `frontend/package.json`)
- [React Router](https://reactrouter.com/) (library mode, pinned at 8.5.1)
