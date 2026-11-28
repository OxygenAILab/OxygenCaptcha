from __future__ import annotations

import json
import os
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright

BASE = os.environ.get("OXY_TEST_BASE", "http://127.0.0.1:8791").rstrip("/")
HOST_BASE = os.environ.get("OXY_TEST_HOST_BASE", "http://127.0.0.1:8792").rstrip("/")
SITE_KEY = os.environ.get("OXY_TEST_SITE_KEY", "oc_dev_public")


def run(browser) -> None:
    context = browser.new_context(viewport={"width": 900, "height": 760})
    host = context.new_page()
    host.route(
        f"{HOST_BASE}/**",
        lambda route: route.fulfill(
            status=200,
            content_type="text/html",
            body=f"""<!doctype html>
<html><head><meta charset="utf-8"><title>CSS Color 4 host</title>
<style>
html,body{{min-height:100%}}
body{{margin:0;background-color:lab(12% 20 30);font:16px system-ui;padding:32px}}
form{{max-width:420px;margin:auto}}
</style></head>
<body><form>
<oxygen-challenge sitekey="{SITE_KEY}" action="submit"></oxygen-challenge>
</form>
<script src="{BASE}/widget.js" defer></script>
</body></html>""",
        ),
    )
    host.goto(f"{HOST_BASE}/", wait_until="networkidle")
    widget = host.locator("oxygen-challenge")
    widget.wait_for()
    raw_background = host.evaluate(
        "() => getComputedStyle(document.body).backgroundColor"
    )
    assert raw_background.startswith("lab("), raw_background

    iframe_src = widget.evaluate(
        "(el) => el.shadowRoot.querySelector('iframe').src"
    )
    query = parse_qs(urlparse(iframe_src).query)
    client_context = json.loads(query["clientContext"][0])
    color = client_context["embed"]["backgroundColor"]
    assert color.startswith("rgb(") and color.endswith(")"), color

    iframe_handle = widget.evaluate_handle(
        "(el) => el.shadowRoot.querySelector('iframe')"
    ).as_element()
    assert iframe_handle
    frame = iframe_handle.content_frame()
    assert frame
    frame.wait_for_selector("#oc-entry-check", state="visible")
    context.close()


with sync_playwright() as playwright:
    edge_path = os.environ.get(
        "PLAYWRIGHT_BROWSER_PATH",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    )
    launch_options: dict = {"headless": True}
    if Path(edge_path).exists():
        launch_options["executable_path"] = edge_path
    launch_options["args"] = [
        "--disable-web-security",
        "--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights",
    ]
    browser = playwright.chromium.launch(**launch_options)
    run(browser)
    browser.close()

print("css color 4 smoke passed")
