from __future__ import annotations

import json
import math
import os
import time
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import (
    Browser,
    FrameLocator,
    Page,
    expect,
    sync_playwright,
)

BASE = os.environ.get("OXY_V5_TEST_BASE", "https://v5-captcha.oxygenai.top").rstrip(
    "/"
)
WIDTH = int(os.environ.get("OXY_V5_VIEWPORT_WIDTH", "1280"))
HEIGHT = int(os.environ.get("OXY_V5_VIEWPORT_HEIGHT", "900"))
OUT = Path("_devdocs/evidence/v5.2")
OUT.mkdir(parents=True, exist_ok=True)


def progress(step: str, **details: object) -> None:
    print(json.dumps({"step": step, **details}, ensure_ascii=False), flush=True)


def move_naturally(page: Page, box: dict[str, float], rounds: int = 60) -> None:
    center_x = box["x"] + box["width"] / 2
    center_y = box["y"] + box["height"] / 2
    for index in range(rounds):
        angle = index * 0.47
        radius_x = 60 + (index % 9) * 10
        radius_y = 30 + (index % 7) * 7
        page.mouse.move(
            center_x + math.cos(angle) * radius_x,
            center_y + math.sin(angle * 1.17) * radius_y,
            steps=2,
        )
        if index % 11 == 0:
            page.wait_for_timeout(12)


def submit_and_wait(page: Page, frame: FrameLocator) -> dict:
    with page.expect_response(
        lambda response: response.request.method == "POST"
        and "/challenges/" in response.url
        and response.url.endswith("/verify"),
        timeout=20_000,
    ) as response_info:
        frame.locator("#oc-submit").click()
    response = response_info.value
    body = response.json()
    assert response.ok, (response.status, body)
    return body


def goto_with_retry(page: Page, url: str) -> None:
    last_error: Exception | None = None
    for attempt in range(3):
        try:
            progress("navigate", attempt=attempt + 1)
            page.goto(url, wait_until="domcontentloaded", timeout=30_000)
            page.locator("#gate-start").wait_for(timeout=20_000)
            return
        except Exception as error:
            last_error = error
            if attempt < 2:
                page.wait_for_timeout(2_000)
    assert last_error is not None
    raise last_error


def semantic_answer(prompt: str) -> str:
    if "会飞" in prompt:
        return "bird"
    if "水果" in prompt:
        return "apple"
    if "2 + 3" in prompt:
        return "5"
    raise AssertionError(f"Unknown semantic prompt: {prompt}")


def run(browser: Browser) -> None:
    progress("browser-flow-start", viewport=f"{WIDTH}x{HEIGHT}")
    mobile = WIDTH < 600
    context_options: dict = {
        "viewport": {"width": WIDTH, "height": HEIGHT},
        "locale": "zh-CN",
    }
    if mobile:
        context_options.update(
            {
                "is_mobile": True,
                "has_touch": True,
                "device_scale_factor": 2,
                "user_agent": (
                    "Mozilla/5.0 (Linux; Android 14; Pixel 8) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/142.0.0.0 Mobile Safari/537.36"
                ),
            }
        )
    context = browser.new_context(**context_options)
    page = context.new_page()
    page.set_default_timeout(15_000)
    console_errors: list[str] = []
    page_errors: list[str] = []
    failed_responses: list[str] = []
    page.on(
        "console",
        lambda message: console_errors.append(message.text)
        if message.type == "error"
        else None,
    )
    page.on(
        "pageerror",
        lambda error: page_errors.append(getattr(error, "stack", None) or str(error)),
    )
    page.on(
        "response",
        lambda response: failed_responses.append(
            f"{response.status} {response.url}"
        )
        if response.status >= 400
        else None,
    )

    screenshot = OUT / f"v5.2-hk2-shield-flow-{WIDTH}x{HEIGHT}.png"
    try:
        goto_with_retry(
            page,
            f"{BASE}/v5/gate?siteKey=oc_v5_test&action=submit"
            f"&origin={quote(BASE, safe='')}",
        )
        move_naturally(
            page,
            {
                "x": max(20, WIDTH * 0.16),
                "y": max(80, HEIGHT * 0.2),
                "width": max(260, WIDTH * 0.62),
                "height": max(240, HEIGHT * 0.4),
            },
            80,
        )
        page.locator("#gate-start").click()
        progress("entry-clicked")
        page.locator("#guard iframe").wait_for(timeout=30_000)
        frame = page.frame_locator("#guard iframe")

        frame.locator("#oc-human-input").wait_for(timeout=20_000)
        progress("challenge-loaded", type="human_check")
        iframe_box = page.locator("#guard iframe").bounding_box()
        move_naturally(
            page,
            iframe_box or {"x": 220, "y": 180, "width": 760, "height": 560},
        )
        page.wait_for_timeout(1_500)
        frame.locator("#oc-human-check").click()
        expect(frame.locator("#oc-human-input")).to_be_checked(timeout=2_000)
        expect(frame.locator("#oc-submit")).to_be_enabled(timeout=5_000)
        progress("human-check-enabled")
        submit_and_wait(page, frame)
        progress("human-check-passed")

        frame.locator(".oc-semantic-choice").first.wait_for(timeout=20_000)
        iframe_box = page.locator("#guard iframe").bounding_box()
        move_naturally(
            page,
            iframe_box or {"x": 220, "y": 180, "width": 760, "height": 560},
        )
        prompt = frame.locator("#oc-prompt").inner_text()
        answer = semantic_answer(prompt)
        frame.locator(f'.oc-semantic-choice[data-choice="{answer}"]').click()
        submit_and_wait(page, frame)
        progress("semantic-passed")

        frame.locator("#oc-rotate-slider").wait_for(timeout=20_000)
        iframe_box = page.locator("#guard iframe").bounding_box()
        move_naturally(
            page,
            iframe_box or {"x": 220, "y": 180, "width": 760, "height": 560},
        )
        frame.locator("#oc-rotate-slider").evaluate(
            """(slider) => {
              slider.value = "0";
              slider.dispatchEvent(new Event("input", { bubbles: true }));
            }"""
        )
        page.wait_for_timeout(50)
        submit_and_wait(page, frame)
        progress("rotate-passed")
        frame.locator('body[data-entry-state="success"]').wait_for(timeout=20_000)
        mark = frame.locator(".oc-entry-mark")
        expect(mark).to_be_visible(timeout=2_000)
        assert mark.evaluate("(image) => image.complete && image.naturalWidth > 0")
        page.wait_for_timeout(600)
        page.screenshot(path=str(screenshot), full_page=True)
    except Exception:
        failure_screenshot = (
            OUT / f"v5.2-hk2-shield-flow-{WIDTH}x{HEIGHT}-failure.png"
        )
        page.screenshot(path=str(failure_screenshot), full_page=True)
        print(
            json.dumps(
                {
                    "result": "v5.2 HK2 public shield flow failed",
                    "viewport": f"{WIDTH}x{HEIGHT}",
                    "failureScreenshot": str(failure_screenshot),
                    "consoleErrors": console_errors,
                    "pageErrors": page_errors,
                    "failedResponses": failed_responses,
                },
                ensure_ascii=False,
            )
        )
        raise

    relevant_console_errors = [
        message
        for message in console_errors
        if "static.cloudflareinsights.com" not in message
    ]
    assert not relevant_console_errors, relevant_console_errors
    assert not page_errors, page_errors
    assert not failed_responses, failed_responses
    print(
        json.dumps(
            {
                "result": "v5.2 HK2 public shield flow passed",
                "url": page.url,
                "viewport": f"{WIDTH}x{HEIGHT}",
                "screenshot": str(screenshot),
                "consoleErrors": relevant_console_errors,
                "pageErrors": page_errors,
                "failedResponses": failed_responses,
            },
            ensure_ascii=False,
        )
    )
    context.close()


with sync_playwright() as playwright:
    edge_path = os.environ.get(
        "PLAYWRIGHT_BROWSER_PATH",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    )
    launch_options: dict = {"headless": True, "args": ["--disable-quic"]}
    if Path(edge_path).exists():
        launch_options["executable_path"] = edge_path
    browser_proxy = os.environ.get("OXY_BROWSER_PROXY")
    if browser_proxy:
        launch_options["proxy"] = {"server": browser_proxy}
    browser = playwright.chromium.launch(**launch_options)
    run(browser)
    browser.close()
