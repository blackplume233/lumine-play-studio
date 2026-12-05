"""Verify the built workbench in Microsoft Edge against a real Control service."""
import argparse
import json
from pathlib import Path
from urllib.parse import urlencode

from playwright.sync_api import expect, sync_playwright


def assert_layout(page, width):
    scroll_width = page.evaluate("Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)")
    assert scroll_width == width, f"横向溢出 {scroll_width - width}px"


def verify_viewport(browser, address, width, height, session_id, evidence):
    page = browser.new_page(viewport={"width": width, "height": height})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
    try:
        page.goto(address, wait_until="networkidle")
        expect(page.get_by_label("控制内核已连接")).to_be_visible()
        assert_layout(page, width)
        page.screenshot(path=evidence / f"studio-{width}.png", full_page=True)

        page.locator('[data-layout-btn="overlay"]').click()
        stream = page.get_by_label("Lumine 2 实时输出流与 30Hz 遥测")
        expect(stream).to_be_visible()
        page.get_by_test_id("overlay-dock-side").click()
        expect(page.locator("body")).to_have_attribute("data-dock", "right")
        assert_layout(page, width)
        page.locator("#overlay-kill").click()
        expect(stream.get_by_text("STOP", exact=True).first).to_be_visible()
        page.get_by_test_id("overlay-collapse-pill").click()
        expect(page.get_by_test_id("edge-pill")).to_be_visible()
        assert_layout(page, width)
        page.get_by_test_id("edge-expand-overlay").click()
        expect(stream).to_be_visible()
        page.get_by_test_id("overlay-to-studio").click()
        expect(page.get_by_role("heading", name="任务与取证时间轴")).to_be_visible()
        assert_layout(page, width)

        if session_id:
            page.get_by_role("tab", name="游戏库", exact=True).click()
            page.locator(".session-row", has_text=session_id[:8]).get_by_role("button", name="回放", exact=True).click()
            video = page.get_by_label("历史会话录像")
            expect(video).to_be_visible()
            page.wait_for_function("document.querySelector('video')?.readyState >= 2")
            page.get_by_role("button", name="播放回放", exact=True).click()
            page.wait_for_function("document.querySelector('video')?.currentTime > 0.15")
            page.locator(".tl-head").get_by_role("button", name="暂停", exact=True).click()
            page.locator("#lane-model button").first.click()
            page.get_by_role("button", name="取证详情", exact=False).click()
            sheet = page.get_by_role("dialog")
            expect(sheet).to_be_visible()
            expect(sheet.locator("tbody tr")).to_have_count(6)
            assert_layout(page, width)
            page.screenshot(path=evidence / f"inspector-{width}.png", full_page=True)
            sheet.get_by_role("button", name="完成").click()
            expect(sheet).not_to_be_visible()
        assert not errors, errors
        print(json.dumps({"width": width, "height": height, "horizontal_overflow": 0, "console_errors": errors,
                          "modes": ["studio", "overlay", "pill"], "replay_and_inspector": bool(session_id)}, ensure_ascii=False), flush=True)
    finally:
        page.close()


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--url", default="http://127.0.0.1:4173/")
    args.add_argument("--control-lock", type=Path, required=True)
    args.add_argument("--replay-session")
    args.add_argument("--evidence", type=Path, required=True)
    options = args.parse_args()
    options.evidence.mkdir(parents=True, exist_ok=True)
    lock = json.loads(options.control_lock.read_text(encoding="utf-8"))
    address = options.url + "#" + urlencode({"control": lock["url"], "token": lock["token"]})
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="msedge", headless=True)
        try:
            for width, height in ((1440, 900), (1024, 768), (390, 844)):
                verify_viewport(browser, address, width, height, options.replay_session, options.evidence)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
