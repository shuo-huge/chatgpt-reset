"""Offline integration test. Runs the unpacked extension in a throwaway Chromium profile."""
import json
import shutil
import tempfile
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parent.parent
START = datetime.now(timezone.utc).replace(microsecond=0)
SOURCE = "https://x.com/thsottiaux"
POST_ID = "2130000000000000001"
POST_URL = f"{SOURCE}/status/{POST_ID}"
sample = {"fetched_at": START.isoformat(), "tweets": [], "events": []}


class Feed(BaseHTTPRequestHandler):
    status = 200
    count = 0

    def log_message(self, *args):
        pass

    def do_GET(self):
        assert self.path == "/api/feed"
        assert not self.headers.get("Cookie")
        Feed.count += 1
        self.send_response(Feed.status)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json")
        if Feed.status == 429:
            self.send_header("Retry-After", "600")
        self.end_headers()
        self.wfile.write(json.dumps(sample).encode())


def setup(directory, endpoint):
    # Redirect the production client to a loopback feed. A synthetic host grant
    # simulates clicking the toolbar on an X page in the headless test browser.
    path = directory / "extension"
    shutil.copytree(ROOT / "extension", path)
    js = path / "feed.js"
    js.write_text(js.read_text(encoding="utf8").replace("https://codex-reset.com/api/feed", endpoint), encoding="utf8")
    manifest = path / "manifest.json"
    config = json.loads(manifest.read_text(encoding="utf8"))
    config["host_permissions"] = ["http://127.0.0.1/*", "https://x.com/*"]
    manifest.write_text(json.dumps(config), encoding="utf8")
    return str(path)


def check(ctx):
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    page = ctx.new_page()
    page.set_default_timeout(6000)
    errors = []
    page.on("pageerror", lambda err: errors.append(err))
    page.goto(worker.url.replace("worker.js", "popup.html"))
    expect(page.locator("#home h1")).to_have_text("ChatGPT Reset")
    expect(page.locator("#status")).to_have_text("监测中")
    expect(page.locator("#headline")).to_have_text("暂无新预告")
    assert Feed.count == 1
    assert worker.evaluate("async () => (await chrome.alarms.get('poll')).periodInMinutes") == 5
    worker.evaluate("""() => {
        globalThis.sent = [];
        chrome.notifications.create = async (id, message) => { sent.push({id,message}); return id };
    }""")

    def refresh():
        # Advance only the test cache's local cooldown, never touch a public API.
        page.evaluate("""async () => {
            const {cache}=await chrome.storage.local.get('cache');
            await chrome.storage.local.set({cache:{...cache,attempt:0,retryAt:0}});
            return chrome.runtime.sendMessage({type:'refresh',manual:true});
        }""")

    def alarm(name):
        return worker.evaluate("name => chrome.alarms.get(name)", name)

    page.click("#reload")
    expect(page.locator("#toast")).to_contain_text("缓存")
    assert Feed.count == 1
    sample["tweets"] = [{
        "id": POST_ID, "url": POST_URL, "at": (START - timedelta(minutes=1)).isoformat(),
        "text": "We will reset usage within the next hour. <img src=x>"}]
    refresh()
    expect(page.locator("#headline")).to_contain_text("最晚")
    expect(page.locator("#detail")).to_contain_text("距截止")
    expect(page.locator(".quote img")).to_have_count(0)
    expect(page.locator("#featured .permalink")).to_have_attribute("href", POST_URL)
    assert worker.evaluate("sent.length") == 1
    refresh()
    assert worker.evaluate("sent.length") == 1
    page.click('[data-view="settings"]')
    page.select_option("#zone", "UTC")
    page.check("#remind")
    expect(page.locator("#save-state")).to_have_text("已保存")
    assert alarm("reminder")
    page.uncheck("#notify")
    expect(page.locator("#remind")).to_be_disabled()
    expect(page.locator("#save-state")).to_have_text("已保存")
    assert not alarm("reminder")
    page.check("#notify")
    expect(page.locator("#remind")).to_be_enabled()
    page.select_option("#interval", "0")
    expect(page.locator("#status")).to_have_text("已暂停")
    expect(page.locator("#save-state")).to_have_text("已保存")
    assert not alarm("poll")
    page.select_option("#interval", "15")
    expect(page.locator("#save-state")).to_have_text("已保存")
    assert alarm("poll")["periodInMinutes"] == 15
    page.reload()
    expect(page.locator("#detail")).to_contain_text("UTC")
    expect(page.locator("#zone")).to_have_value("UTC")

    sample["events"] = [{
        "id": POST_ID, "url": POST_URL, "group": "reset", "announcement_state": "announced",
        "observation_result": "reset_observed", "observed_at": START.isoformat()}]
    refresh()
    expect(page.locator("#headline")).to_have_text("暂无新预告")
    expect(page.locator("#featured .tag")).to_have_text("已观测")
    assert not alarm("reminder")
    assert worker.evaluate("sent.length") == 2
    assert worker.evaluate("sent[1].message.contextMessage") == "Data: codex-reset.com"
    assert worker.evaluate("chrome.action.getBadgeText({})") == "✓"
    Feed.status = 429
    refresh()
    expect(page.locator("#warning")).to_contain_text("429")
    expect(page.locator("#featured .tag")).to_have_text("已观测")
    assert worker.evaluate("chrome.action.getBadgeText({})") == "!"
    before = Feed.count
    result = page.evaluate("chrome.runtime.sendMessage({type:'refresh',manual:true})")
    assert result["skipped"] and Feed.count == before
    Feed.status = 200
    refresh()
    expect(page.locator("#warning")).to_be_hidden()
    assert worker.evaluate("sent.length") == 2

    page.click('[data-view="manual"]')
    page.fill("#input", "We will reset usage in 90 minutes.")
    page.click("#analyzer button")
    expect(page.locator("#manual-result .tag")).to_have_text("重置预告")
    page.fill("#input", "We have added a banked reset.")
    page.click("#analyzer button")
    expect(page.locator("#manual-result .tag")).to_have_text("重置卡")
    page.keyboard.press("Escape")
    page.click('[data-view="history"]')
    expect(page.locator("#log .quote")).to_have_count(1)
    assert page.locator("body").bounding_box()["height"] <= 600

    def article(author, number, text, quote=False):
        role = 'role="link"' if quote else ""
        return f"""<article data-testid="tweet"><div data-testid="User-Name">
            <a href="/{author}">@{author}</a>
            <a href="/{author}/status/{number}"><time datetime="{START.isoformat()}">1m</time></a></div>
            <div {role}><div data-testid="tweetText">{text}</div></div></article>"""

    fake = ctx.new_page()
    fixture = (article("thsottiaux", "2130000000000000002", "Full reset tomorrow by 4pm PT.") +
               article("another", "2130000000000000003", "No reset today.") +
               article("thsottiaux", "2130000000000000004", "No reset tomorrow.", True))
    fake.route("**/*", lambda route: route.fulfill(body=fixture, content_type="text/html"))
    fake.goto(SOURCE)
    fake.bring_to_front()
    page.reload()
    expect(page.locator("#featured .context")).to_contain_text("当前 X 页面")
    expect(page.locator("#featured mark")).to_have_text("4pm PT")
    page.click('[data-view="history"]')
    expect(page.locator("#log .quote")).to_have_count(2)
    assert not errors, errors
    print("PASS: MV3 install, sync, throttle, notices, alarms, settings, cache, manual analysis, X fixture")


with ThreadingHTTPServer(("127.0.0.1", 0), Feed) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, sync_playwright() as pw:
        ext = setup(Path(tmp), f"http://127.0.0.1:{server.server_port}/api/feed")
        ctx = pw.chromium.launch_persistent_context(
            Path(tmp) / "profile", channel="chromium", headless=True,
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"],
            viewport={"width": 404, "height": 600})
        try:
            check(ctx)
        finally:
            ctx.close()
    server.shutdown()
