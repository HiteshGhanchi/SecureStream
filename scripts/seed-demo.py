#!/usr/bin/env python3
"""Fills the two demo companies with sample videos through the real API (F13).

    make demo-seed          # dev stack (make up)
    make prod-seed          # production stack (make prod-up)

For each demo owner it signs in the way a browser does (the company's identity provider, which here is
the dev Keycloak with its published demo password), makes a few short test videos with ffmpeg, uploads
them, waits until they are transcoded, and shares one with an outside address. Everything goes through
the gateway, so it exercises the same path as a user. It can be run again: videos whose title already
exists for that owner are skipped.

It works against the local stacks only (the demo identity provider's redirect addresses are localhost).

Needs: the stack running with the two demo companies (the dev stack seeds them; for the production
stack run `make prod-seed`, which creates them first), and ffmpeg on this machine. Standard library only.
Dev data only: the passwords below are the demo realms' published ones.
"""

import html
import http.cookiejar
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

API = os.environ.get("DEMO_API_URL", "http://localhost:8001").rstrip("/")
APP = os.environ.get("DEMO_APP_URL", "http://localhost:5173").rstrip("/")
PASSWORD = "TestPassword123!"  # the demo realms' published password (keycloak/import/*.json)

COMPANIES = [
    {
        "owner": "alice@companya.com",
        "videos": [
            ("Q4 all-hands recording", "Confidential: quarterly numbers and the plan for next year.", "testsrc2", 12),
            ("Product roadmap walkthrough", "Walkthrough for the sales team.", "smptebars", 8),
        ],
        "share_with": "partner@example.com",
    },
    {
        "owner": "testuser@companyb.com",
        "videos": [
            ("Customer onboarding demo", "Recorded demo for a new customer.", "testsrc", 10),
            ("Board update", "Board members only.", "mandelbrot", 8),
        ],
        "share_with": "investor@example.com",
    },
]


class Stop(urllib.request.HTTPRedirectHandler):
    """Follows redirects, but not the final one to the app: the cookie is what we need from it."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        if newurl.startswith(APP):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class LocalhostJar(http.cookiejar.CookieJar):
    """Browsers send `Secure` cookies to http://localhost; the standard jar does not, so it is told to."""

    def set_cookie(self, cookie: http.cookiejar.Cookie) -> None:
        if cookie.domain.removesuffix(".local") in ("localhost", "127.0.0.1"):
            cookie.secure = False
        super().set_cookie(cookie)


def say(text: str) -> None:
    print(text, flush=True)


def fail(text: str) -> "None":
    print(f"error: {text}", file=sys.stderr)
    sys.exit(1)


def sign_in(email: str) -> str:
    """The access token of `email`, after the same SSO round trip the browser makes."""
    jar = LocalhostJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), Stop())
    origin = {"Origin": APP}

    def call(url: str, data: bytes | None = None, headers: dict[str, str] | None = None) -> tuple[int, str]:
        request = urllib.request.Request(url, data=data, headers=headers or {}, method="POST" if data is not None else "GET")
        try:
            with opener.open(request, timeout=30) as response:
                return response.status, response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode("utf-8", "replace")

    status, body = call(f"{API}/auth/login-init", json.dumps({"email": email}).encode(), {"Content-Type": "application/json", **origin})
    if status != 200 or json.loads(body).get("method") != "sso":
        fail(f"{email}: login-init answered {status}; are the demo companies seeded? ({body[:120]})")
    login_url = json.loads(body)["redirect_url"]

    status, page = call(login_url)
    action = re.search(r'<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"', page) or re.search(r'action="([^"]+)"', page)
    if status != 200 or not action:
        fail(f"{email}: the identity provider's login page did not load (status {status})")
    form = urllib.parse.urlencode({"username": email, "password": PASSWORD, "credentialId": ""}).encode()
    status, _ = call(html.unescape(action.group(1)), form, {"Content-Type": "application/x-www-form-urlencoded"})
    # The last redirect (to the app) is not followed, so the callback's answer ends up as an HTTP error here.
    if status not in (200, 302, 303):
        fail(f"{email}: sign-in was refused (status {status})")

    status, body = call(f"{API}/auth/refresh", b"", {**origin})
    if status != 200 or "access_token" not in body:
        fail(f"{email}: no session after sign-in (status {status}): {body[:120]}")
    return json.loads(body)["access_token"]


class Session:
    """An access token that is renewed (a new sign-in) when the API says it expired: they last 10 minutes."""

    def __init__(self, email: str) -> None:
        self.email = email
        self.token = sign_in(email)

    def call(self, method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
        status, body = api(self.token, method, path, payload)
        if status == 401:
            self.token = sign_in(self.email)
            status, body = api(self.token, method, path, payload)
        return status, body

    def expect(self, ok: tuple[int, ...], method: str, path: str, payload: dict | None = None) -> dict:
        status, body = self.call(method, path, payload)
        if status not in ok:
            fail(f"{method} {path} answered {status}: {body.get('detail')}")
        return body


def api(token: str, method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(payload).encode() if payload is not None else None
    headers = {"Authorization": f"Bearer {token}", "Origin": APP}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(f"{API}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            raw = response.read()
            return response.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, {"detail": raw.decode("utf-8", "replace")[:200]}


def make_video(source: str, seconds: int, path: str) -> None:
    command = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", f"{source}=size=1280x720:rate=30",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
        "-t", str(seconds), "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
    ]  # fmt: skip
    subprocess.run(command, check=True)


def post_file(upload: dict, path: str, content_type: str) -> None:
    """The presigned storage form: the fields first, the file last."""
    boundary = uuid.uuid4().hex
    parts = []
    for name, value in upload["fields"].items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    with open(path, "rb") as fh:
        content = fh.read()
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="video.mp4"\r\nContent-Type: {content_type}\r\n\r\n'.encode()
        + content
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    request = urllib.request.Request(
        upload["url"], data=b"".join(parts), method="POST", headers={"Content-Type": f"multipart/form-data; boundary={boundary}"}
    )
    try:
        urllib.request.urlopen(request, timeout=120).read()
    except urllib.error.HTTPError as e:
        fail(f"storage refused the upload ({e.code}): {e.read()[:200]!r}")


def seed_company(company: dict, workdir: str) -> None:
    owner = company["owner"]
    say(f"==> {owner}")
    session = Session(owner)

    listing = session.expect((200,), "GET", "/api/media/videos?uploader=me&limit=100")
    existing = {item["title"]: item for item in listing["items"]}
    created: list[dict] = []
    for title, description, source, seconds in company["videos"]:
        found = existing.get(title)
        if found and found["status"] in ("pending_upload", "failed"):
            # A run that stopped half-way, or a failed transcode: start that video over.
            say(f"    {title}: was {found['status']}, uploading again")
            session.expect((204,), "DELETE", f"/api/media/videos/{found['id']}")
            found = None
        if found:
            say(f"    {title}: already there")
            created.append(found)
            continue
        path = os.path.join(workdir, f"{source}.mp4")
        make_video(source, seconds, path)
        started = session.expect(
            (201,), "POST", "/api/media/videos/uploads",
            {"filename": f"{source}.mp4", "contentType": "video/mp4", "sizeBytes": os.path.getsize(path), "title": title, "description": description},
        )  # fmt: skip
        post_file(started["upload"], path, "video/mp4")
        done = session.expect((200,), "POST", f"/api/media/videos/{started['video']['id']}/upload-complete")
        say(f"    {title}: uploaded, transcoding")
        created.append(done["video"])

    for video in created:
        deadline = time.time() + 300
        while time.time() < deadline:
            current = session.expect((200,), "GET", f"/api/media/videos/{video['id']}")["video"]
            if current["status"] == "ready":
                say(f"    {video['title']}: ready")
                break
            if current["status"] == "failed":
                fail(f"{video['title']}: transcoding failed: {current.get('failure_reason')}")
            time.sleep(3)
        else:
            fail(f"{video['title']}: not ready after 5 minutes (is video-processor running?)")

    first = created[0]
    shares = session.expect((200,), "GET", f"/api/media/videos/{first['id']}/shares")
    if any(s["recipient_email"] == company["share_with"] for s in shares["shares"]):
        say(f"    {first['title']}: already shared with {company['share_with']}")
    else:
        session.expect((201,), "POST", f"/api/media/videos/{first['id']}/shares", {"emails": [company["share_with"]], "max_views": 5})
        say(f"    {first['title']}: shared with {company['share_with']} (the link is in the mail inbox, http://localhost:8025)")


def main() -> None:
    if subprocess.run(["ffmpeg", "-version"], capture_output=True).returncode != 0:  # noqa: S603, S607
        fail("ffmpeg is needed on this machine to make the sample videos")
    with tempfile.TemporaryDirectory() as workdir:
        for company in COMPANIES:
            seed_company(company, workdir)
    say("done: sign in at " + APP + " as the owners above (password in keycloak/import).")


if __name__ == "__main__":
    main()
