#!/usr/bin/env python3
"""A small load test of the key endpoints, through the gateway (F13).

    scripts/loadtest.sh                 # 8 connections for 20 s per endpoint
    scripts/loadtest.sh --duration 30 --concurrency 16

Each endpoint is hit by N threads with keep-alive connections for a fixed time, after a short warm-up.
It prints requests per second, the 50th, 95th and 99th percentile latency and the error count, as a
table and as JSON. It is one machine talking to itself, so the numbers show the cost of the code
paths (gateway, token check, database, storage), not what a deployment would serve.

Needs the production stack with the demo data (`make prod-up prod-seed`) and the gateway started with
raised rate limits, which scripts/loadtest.sh does for you. Standard library only.
"""

import argparse
import http.client
import importlib.util
import json
import os
import statistics
import sys
import threading
import time
import urllib.parse

API = os.environ.get("DEMO_API_URL", "http://localhost:8001").rstrip("/")
HERE = os.path.dirname(os.path.abspath(__file__))


def load_seed_module():  # type: ignore[no-untyped-def]
    """The seed script's sign-in, reused (the same SSO round trip as a browser)."""
    spec = importlib.util.spec_from_file_location("seed_demo", os.path.join(HERE, "..", "scripts", "seed-demo.py"))
    module = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    return module


class Endpoint:
    def __init__(self, name: str, method: str, path: str, token: str | None = None, body: dict | None = None, ok: tuple[int, ...] = (200,)):
        self.name, self.method, self.path, self.token, self.body, self.ok = name, method, path, token, body, ok


def hit(conn: http.client.HTTPConnection, ep: Endpoint) -> tuple[bool, float]:
    headers = {"Origin": "http://localhost:5173"}
    payload = None
    if ep.token:
        headers["Authorization"] = f"Bearer {ep.token}"
    if ep.body is not None:
        payload = json.dumps(ep.body)
        headers["Content-Type"] = "application/json"
    start = time.perf_counter()
    try:
        conn.request(ep.method, ep.path, body=payload, headers=headers)
        response = conn.getresponse()
        response.read()
        ok = response.status in ep.ok
    except (OSError, http.client.HTTPException):
        conn.close()
        ok = False
    return ok, (time.perf_counter() - start) * 1000


def run_endpoint(ep: Endpoint, concurrency: int, duration: float, warmup: float) -> dict:
    host = urllib.parse.urlsplit(API)
    latencies: list[float] = []
    errors = [0]
    lock = threading.Lock()
    begin = time.perf_counter()
    measure_from = begin + warmup
    stop_at = measure_from + duration

    def worker() -> None:
        conn = http.client.HTTPConnection(host.hostname, host.port, timeout=30)
        mine: list[float] = []
        bad = 0
        while time.perf_counter() < stop_at:
            ok, ms = hit(conn, ep)
            if time.perf_counter() >= measure_from:
                mine.append(ms)
                bad += 0 if ok else 1
        conn.close()
        with lock:
            latencies.extend(mine)
            errors[0] += bad

    threads = [threading.Thread(target=worker) for _ in range(concurrency)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    latencies.sort()

    def pct(p: float) -> float:
        return latencies[min(len(latencies) - 1, int(len(latencies) * p))] if latencies else float("nan")

    return {
        "endpoint": ep.name,
        "requests": len(latencies),
        "rps": round(len(latencies) / duration, 1),
        "p50_ms": round(pct(0.50), 1),
        "p95_ms": round(pct(0.95), 1),
        "p99_ms": round(pct(0.99), 1),
        "mean_ms": round(statistics.fmean(latencies), 1) if latencies else None,
        "errors": errors[0],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--duration", type=float, default=20, help="seconds measured per endpoint")
    parser.add_argument("--warmup", type=float, default=3, help="seconds before measuring")
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--json", help="also write the results to this file")
    args = parser.parse_args()

    seed = load_seed_module()
    token = seed.sign_in("alice@companya.com")
    status, listing = seed.api(token, "GET", "/api/media/videos?limit=20")
    ready = [v for v in listing.get("items", []) if v["status"] == "ready"]
    if status != 200 or not ready:
        sys.exit("no ready video for alice@companya.com: run `make prod-seed` first")
    video_id = ready[0]["id"]
    status, started = seed.api(token, "POST", f"/api/media/videos/{video_id}/playback")
    if status != 201:
        sys.exit(f"could not start playback ({status})")
    playback_path = urllib.parse.urlsplit(started["playlist_url"]).path
    base = playback_path.rsplit("/", 1)[0]

    endpoints = [
        Endpoint("gateway /health", "GET", "/health"),
        Endpoint("auth: GET /auth/billing/plans (public)", "GET", "/auth/billing/plans"),
        Endpoint("media: GET /api/media/videos (list)", "GET", "/api/media/videos?limit=20", token),
        Endpoint("media: GET /api/media/usage", "GET", "/api/media/usage", token),
        Endpoint("media: GET master.m3u8 (playback token)", "GET", playback_path),
        Endpoint("media: POST heartbeat", "POST", f"{base}/heartbeat", body={"position_seconds": 1, "playing": True}, ok=(204,)),
    ]
    results = []
    for ep in endpoints:
        print(f"... {ep.name}", file=sys.stderr, flush=True)
        results.append(run_endpoint(ep, args.concurrency, args.duration, args.warmup))

    print(f"\n{args.concurrency} connections, {args.duration:g} s per endpoint after {args.warmup:g} s warm-up\n")
    print("| Endpoint | req/s | p50 ms | p95 ms | p99 ms | errors |")
    print("|---|---|---|---|---|---|")
    for r in results:
        print(f"| {r['endpoint']} | {r['rps']} | {r['p50_ms']} | {r['p95_ms']} | {r['p99_ms']} | {r['errors']} of {r['requests']} |")
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump({"concurrency": args.concurrency, "duration_s": args.duration, "results": results}, fh, indent=2)
    if any(r["errors"] for r in results):
        sys.exit(1)


if __name__ == "__main__":
    main()
