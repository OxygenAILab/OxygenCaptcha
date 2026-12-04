from __future__ import annotations

import json
import os
import statistics
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE = os.environ.get("OXY_V5_BASE", "https://v5-captcha.oxygenai.top").rstrip(
    "/"
)
DURATION = int(os.environ.get("OXY_V5_SOAK_SECONDS", "600"))
INTERVAL = float(os.environ.get("OXY_V5_SOAK_INTERVAL_MS", "10000")) / 1000
OUT = Path("_devdocs/evidence/v5.3")
OUT.mkdir(parents=True, exist_ok=True)


def request(
    path: str,
    *,
    method: str = "GET",
    payload: dict | None = None,
    timeout: float = 20,
) -> tuple[int, float, dict]:
    headers = {
        "X-Oxygen-Challenge-API-Version": "5.3",
        "User-Agent": os.environ.get(
            "OXY_V5_SOAK_USER_AGENT",
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/142.0.0.0 Safari/537.36"
            ),
        ),
        "Accept": "application/json",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    data: bytes | None = None
    if payload is not None:
        data = json.dumps(payload, separators=(",", ":")).encode()
        headers["Content-Type"] = "application/json"
        headers["Origin"] = BASE
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            body = json.loads(response.read() or b"{}")
            return response.status, (time.perf_counter() - started) * 1000, body
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            body = {"raw": raw.decode("utf-8", "replace")}
        return error.code, (time.perf_counter() - started) * 1000, body


def main() -> None:
    started = time.monotonic()
    deadline = started + DURATION
    latencies: list[float] = []
    failures: list[dict] = []
    retries: list[dict] = []
    rounds = 0
    while time.monotonic() < deadline:
        rounds += 1
        fingerprint = (
            f"fp_soak_{rounds}_{int(time.time() * 1000)}_"
            f"{os.urandom(8).hex()}"
        )
        checks = (
            ("/shield/ready", "GET", None, {200}),
            ("/v5/meta", "GET", None, {200}),
            (
                "/v5/sessions",
                "POST",
                {
                    "siteKey": "oc_v5_test",
                    "action": "submit",
                    "origin": BASE,
                    "fingerprint": {
                        "compositeId": fingerprint,
                        "confidence": 0.88,
                    },
                    "clientContext": {
                        "timezone": "Asia/Hong_Kong",
                        "timezoneOffsetMinutes": -480,
                        "systemLanguage": "zh-HK",
                        "languages": ["zh-HK", "zh", "en"],
                        "platform": "Win32",
                        "webdriver": False,
                        "cookiesEnabled": True,
                    },
                },
                {201},
            ),
        )
        for path, method, payload, expected in checks:
            last_error: Exception | None = None
            status = 0
            latency = 0.0
            body: dict = {}
            for attempt in range(3):
                try:
                    status, latency, body = request(path, method=method, payload=payload)
                    last_error = None
                    break
                except Exception as error:
                    last_error = error
                    if attempt < 2:
                        retries.append(
                            {
                                "round": rounds,
                                "path": path,
                                "attempt": attempt + 1,
                                "error": f"{type(error).__name__}: {error}",
                            }
                        )
                        time.sleep(1)
            if last_error is not None:
                failures.append(
                    {
                        "round": rounds,
                        "path": path,
                        "error": f"{type(last_error).__name__}: {last_error}",
                    }
                )
                continue
            latencies.append(latency)
            if status not in expected:
                failures.append(
                    {
                        "round": rounds,
                        "path": path,
                        "status": status,
                        "body": body,
                    }
                )
            if path == "/v5/sessions" and status == 201:
                verification = body.get("edgeVerification", {})
                if verification.get("status") != "verified":
                    failures.append(
                        {
                            "round": rounds,
                            "path": path,
                            "edgeVerification": verification,
                        }
                    )
        remaining = deadline - time.monotonic()
        if remaining > 0:
            time.sleep(min(INTERVAL, remaining))

    elapsed = time.monotonic() - started
    ordered = sorted(latencies)

    def percentile(fraction: float) -> int:
        if not ordered:
            return 0
        index = min(len(ordered) - 1, round((len(ordered) - 1) * fraction))
        return round(ordered[index])

    summary = {
        "result": "v5.3 HK2 shield soak passed"
        if not failures
        else "v5.3 HK2 shield soak failed",
        "base": BASE,
        "finishedAt": datetime.now(timezone.utc).isoformat(),
        "durationSeconds": round(elapsed, 2),
        "rounds": rounds,
        "requests": len(latencies),
        "retries": retries,
        "failures": failures,
        "latencyMs": {
            "p50": percentile(0.5),
            "p95": percentile(0.95),
            "p99": percentile(0.99),
            "max": round(max(latencies)) if latencies else 0,
            "mean": round(statistics.mean(latencies)) if latencies else 0,
        },
    }
    output = OUT / "v5.3-hk2-shield-soak.json"
    output.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
