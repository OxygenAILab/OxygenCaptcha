from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlencode

from playwright.sync_api import Browser, sync_playwright

BASE = os.environ.get("OXY_TEST_BASE", "http://127.0.0.1:8791").rstrip("/")
HOST_BASE = os.environ.get("OXY_TEST_HOST_BASE", "http://127.0.0.1:8792").rstrip("/")
SITE_KEY = os.environ.get("OXY_TEST_SITE_KEY", "oc_dev_public")
OUT = Path("_devdocs/evidence")
OUT.mkdir(parents=True, exist_ok=True)


def assert_compact_geometry(browser: Browser) -> None:
    context = browser.new_context(viewport={"width": 900, "height": 760})
    page = context.new_page()
    query = urlencode(
        {
            "sitekey": SITE_KEY,
            "action": "submit",
            "parentOrigin": BASE,
            "challengeType": "inverse_occlusion",
            "test": "1",
            "launch": "1",
        }
    )
    page.goto(f"{BASE}/embed?{query}", wait_until="networkidle")
    page.locator("#oc-form").wait_for(state="visible")
    identifier = page.locator(".oc-shell").get_attribute("data-challenge-id")
    assert identifier
    state = page.evaluate(
        """async (id) => {
          const response = await fetch(`/__test/challenge/${encodeURIComponent(id)}`);
          return response.json();
        }""",
        identifier,
    )
    page.locator("#oc-answer").fill(state["visibleCode"])
    page.locator("#oc-submit").click()
    page.wait_for_function(
        "() => document.body.dataset.entryState === 'success'",
        timeout=2_000,
    )
    geometry = page.evaluate(
        """() => {
          const entry = document.querySelector('.oc-entry');
          const bar = document.querySelector('.oc-entry-bar');
          const brand = document.querySelector('.oc-entry-brand');
          const rect = (element) => element.getBoundingClientRect();
          return {
            entryHeight: rect(entry).height,
            barHeight: rect(bar).height,
            brandHeight: rect(brand).height,
            animationName: getComputedStyle(entry).animationName,
            scrollHeight: document.documentElement.scrollHeight,
            viewportHeight: window.innerHeight
          };
        }"""
    )
    assert abs(geometry["entryHeight"] - 96) <= 0.1, geometry
    assert abs(geometry["barHeight"] - 72) <= 0.1, geometry
    assert abs(geometry["brandHeight"] - 24) <= 0.1, geometry
    assert geometry["animationName"] == "none", geometry
    assert geometry["scrollHeight"] <= geometry["viewportHeight"], geometry
    page.screenshot(path=str(OUT / "compact-success-iframe.png"), full_page=True)
    context.close()


def assert_host_success_geometry(browser: Browser) -> None:
    context = browser.new_context(viewport={"width": 900, "height": 760})
    host = context.new_page()
    host.route(
        f"{HOST_BASE}/**",
        lambda route: route.fulfill(
            status=200,
            content_type="text/html",
            body=f"""<!doctype html>
<html><head><meta charset="utf-8"><title>Compact layout host</title>
<style>
body{{margin:0;background:#f5f5f7;padding:32px}}
oxygen-challenge{{display:block}}
</style></head>
<body>
<oxygen-challenge sitekey="{SITE_KEY}" action="submit" background-color="#f5f5f7"></oxygen-challenge>
<script src="{BASE}/widget.js" defer></script>
</body></html>""",
        ),
    )
    host.goto(f"{HOST_BASE}/", wait_until="networkidle")
    widget = host.locator("oxygen-challenge")
    widget.wait_for()
    wait_for_iframe = widget.evaluate_handle(
        "(el) => el.shadowRoot.querySelector('iframe')"
    ).as_element()
    assert wait_for_iframe
    frame = wait_for_iframe.content_frame()
    assert frame
    frame.wait_for_selector("#oc-entry-check", state="visible")
    initial_geometry = widget.evaluate(
        """(el) => {
          const iframe = el.shadowRoot.querySelector('iframe');
          const rect = (element) => element.getBoundingClientRect();
          return {
            hostWidth: rect(el).width,
            hostHeight: rect(el).height,
            iframeWidth: rect(iframe).width,
            iframeHeight: rect(iframe).height
          };
        }"""
    )
    assert abs(initial_geometry["hostHeight"] - 96) <= 0.1, initial_geometry
    assert abs(initial_geometry["iframeHeight"] - 96) <= 0.1, initial_geometry
    assert abs(initial_geometry["hostWidth"] - initial_geometry["iframeWidth"]) <= 0.1, (
        initial_geometry
    )
    widget.screenshot(path=str(OUT / "compact-waiting-host.png"))
    frame.evaluate(
        """() => {
          window.parent.postMessage({
            source: 'oxygenchallenge',
            type: 'verified',
            token: 'header.eyJleHAiOjk5OTk5OTk5OTl9.signature'
          }, '*');
        }"""
    )
    host.wait_for_function(
        """() => document.querySelector('oxygen-challenge')
          ?.shadowRoot?.querySelector('.oc-success-label')
          ?.textContent.includes('验证通过')"""
    )
    geometry = widget.evaluate(
        """(el) => {
          const root = el.shadowRoot.querySelector('.oc-success');
          const bar = el.shadowRoot.querySelector('.oc-success-bar');
          const brand = el.shadowRoot.querySelector('.oc-success-brand');
          const rect = (element) => element.getBoundingClientRect();
          return {
            hostHeight: rect(el).height,
            rootHeight: rect(root).height,
            barHeight: rect(bar).height,
            brandHeight: rect(brand).height,
            contentBottom: rect(brand).bottom - rect(root).top,
            boxSizing: getComputedStyle(bar).boxSizing
          };
        }"""
    )
    assert abs(geometry["hostHeight"] - 96) <= 0.1, geometry
    assert abs(geometry["hostHeight"] - initial_geometry["hostHeight"]) <= 0.1, (
        initial_geometry,
        geometry,
    )
    assert abs(geometry["rootHeight"] - 96) <= 0.1, geometry
    assert abs(geometry["barHeight"] - 72) <= 0.1, geometry
    assert abs(geometry["brandHeight"] - 24) <= 0.1, geometry
    assert abs(geometry["contentBottom"] - 96) <= 0.1, geometry
    assert geometry["boxSizing"] == "border-box", geometry
    widget.screenshot(path=str(OUT / "compact-success-host.png"))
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
    assert_compact_geometry(browser)
    assert_host_success_geometry(browser)
    browser.close()

print("compact layout smoke passed")
