"""Offline integration test. Runs the unpacked extension in a throwaway Chromium profile."""
import json
import shutil
import tempfile
from urllib.parse import parse_qs, urlsplit
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright, expect
from web_share import check_web

ROOT = Path(__file__).resolve().parent.parent
START = datetime.now(timezone.utc).replace(microsecond=0)
SOURCE = "https://x.com/thsottiaux"
POST_ID = "2130000000000000001"
POST_URL = f"{SOURCE}/status/{POST_ID}"
sample = {"fetched_at": START.isoformat(), "tweets": [], "events": []}


class Feed(BaseHTTPRequestHandler):
    status = 200
    count = 0
    published = []
    model_calls = []

    def log_message(self, *args):
        pass

    def respond(self, data, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def do_POST(self):
        data = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/v1/chat/completions":
            assert self.headers.get('Authorization') == 'Bearer relay-browser-fixture'
            assert not self.headers.get("Cookie")
            request = json.loads(data)
            assert request["model"] == "demo-chat" and not request["stream"]
            payload = json.loads(request["messages"][1]["content"])
            Feed.model_calls.append(payload)
            results = []
            for target in payload["targets"]:
                assert set(target) == {"at", "text", "index"}
                text = target["text"]
                when = next((x for x in ("by 6pm PST", "in 2 hours", "within 20 minutes") if x in text), "")
                kind = "rolling" if "propagated" in text else "scheduled" if when else "other"
                results.append({"index": target["index"], "kind": kind, "confidence": "high",
                                "evidence": text[:40], "time": when, "reason": "模拟语义解读"})
            content = json.dumps({"results": results})
            self.respond({"choices": [{"message": {"content": content}}]})
        elif self.path == "/2/oauth2/token":
            assert parse_qs(data.decode())["code"] == ["browser-fixture"]
            self.respond({"access_token": "fixture", "refresh_token": "fixture-rt", "expires_in": 7200})
        elif self.path == "/2/oauth2/revoke":
            self.respond({"revoked": True})
        else:
            assert self.path == "/2/tweets"
            assert self.headers.get("Authorization") == "Bearer fixture"
            assert self.headers.get("Idempotency-Key")
            Feed.published.append(json.loads(data))
            self.respond({"data": {"id": "2130000000000000090"}}, 201)

    def do_GET(self):
        if self.path == "/v1/models":
            assert self.headers.get('Authorization') == 'Bearer relay-browser-fixture'
            return self.respond({"data": [{"id": "demo-chat"}]})
        if self.path == "/2/users/me":
            return self.respond({"data": {"id": "42", "username": "test_writer"}})
        if self.path.startswith("/2/tweets/"):
            post = sample["tweets"][0]
            assert urlsplit(self.path).path.endswith(post["id"])
            return self.respond({
                "data": {"id": post["id"], "text": post["text"], "created_at": post["at"], "author_id": "7"},
                "includes": {"users": [{"username": "thsottiaux", "id": "7"}]}
            })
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


def setup(directory, endpoint, *, grant_active_tab):
    # Redirect the production client to a loopback feed. A synthetic host grant
    # simulates clicking the toolbar on an X page in the headless test browser.
    path = directory / "extension"
    shutil.copytree(ROOT / "extension", path)
    js = path / "feed.js"
    js.write_text(js.read_text(encoding="utf8").replace("https://codex-reset.com/api/feed", endpoint), encoding="utf8")
    api = path / "x-api.js"
    code = api.read_text(encoding="utf8").replace("https://api.x.com/2", endpoint.replace("/api/feed", "/2"))
    api.write_text(code.replace("https://api.x.com/*", "http://127.0.0.1/*"), encoding="utf8")
    manifest = path / "manifest.json"
    config = json.loads(manifest.read_text(encoding="utf8"))
    config["host_permissions"] = ["http://127.0.0.1/*"]
    if grant_active_tab:
        config["host_permissions"].append("https://x.com/*")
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
    delayed = article("thsottiaux", "2130000000000000007", "When is a good time?")
    fake.evaluate("html => document.body.insertAdjacentHTML('afterbegin', html)", delayed)
    page.click("#reload")
    page.click('[data-view="recent"]')
    expect(page.locator('#timeline .quote')).to_have_count(3)
    expect(page.locator('#timeline')).to_contain_text("When is a good time?")
    expect(page.locator('#timeline')).not_to_contain_text("No reset today.")
    page.click('#recent [data-view="home"]')
    page.click('[data-view="history"]')
    expect(page.locator("#log .quote")).to_have_count(2)
    fake.close()
    page.click('#history [data-view="home"]')
    with ctx.expect_page() as opened:
        page.click('#open-x')
    publish = opened.value
    publish.on("pageerror", lambda err: errors.append(err))
    expect(publish.locator('#draft')).to_contain_text("Tibo")
    intent = urlsplit(publish.locator('#intent').get_attribute("href"))
    assert intent.hostname == "x.com" and intent.path == "/intent/tweet"
    assert parse_qs(intent.query)["text"][0] == publish.locator('#draft').text_content()
    assert not Feed.published
    publish.evaluate("""() => {
        chrome.identity.launchWebAuthFlow = async ({url}) => {
          const params = new URL(url).searchParams;
          return params.get('redirect_uri') + '?code=browser-fixture&state=' + params.get('state');
        };
    }""")
    publish.fill('#client-id', 'test-public-client')
    publish.click('#connect')
    expect(publish.locator('#account')).to_have_text('@test_writer')
    expect(publish.locator('#toggle')).to_be_enabled()
    assert not Feed.published
    publish.click('#toggle')
    expect(publish.locator('#status')).to_have_text('将发布下一条')
    refresh()
    assert not Feed.published
    next_id = '2130000000000000006'
    sample["fetched_at"] = datetime.now(timezone.utc).isoformat()
    sample["tweets"].insert(0, {
        "id": next_id, "url": f"{SOURCE}/status/{next_id}", "at": sample["fetched_at"],
        "kind": "signal", "text": "We will reset ChatGPT usage within the next hour."
    })
    refresh()
    expect(publish.locator('#outcome')).to_contain_text('发布成功')
    expect(publish.locator('#status')).to_have_text('自动发布已关闭')
    assert len(Feed.published) == 1 and next_id in Feed.published[0]['text']
    refresh()
    assert len(Feed.published) == 1
    publish.click('#disconnect')
    expect(publish.locator('#connect')).to_be_enabled()
    expect(publish.locator('#feedback')).to_contain_text('已解除')
    assert not publish.evaluate("async () => (await chrome.storage.local.get('xAccount')).xAccount")
    publish.close()
    assert not errors, errors
    print("PASS: MV3, feed, notices, cache, manual analysis, X scan, draft, OAuth fixture, auto-post once, logout")


def check_no_extra_permissions(ctx):
    # The X-only content script must also work without a synthetic host grant.
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    page = ctx.new_page()
    page.set_default_timeout(6500)
    page.goto(worker.url.replace("worker.js", "popup.html"))
    expect(page.locator('#web-share')).to_be_visible()
    check_web(ctx, page, worker)

    # The observation belongs to an older post than the rollout deadline.
    preview = datetime.now(timezone.utc) - timedelta(hours=3)
    ongoing = preview + timedelta(minutes=80)
    sample["fetched_at"] = datetime.now(timezone.utc).isoformat()

    def row(number, when, text, kind):
        return {"id": number, "at": when.isoformat(), "url": f"{SOURCE}/status/{number}",
                "text": text, "kind": kind}

    old = row("2137714741552595054", preview, "We will reset again tomorrow", "signal")
    progress = row("2138086935554113935", ongoing,
                   "OK. We're going, will be propagated within 20 minutes. Last one for a bit.", "candidate")
    sample["tweets"] = [progress, old]
    sample["events"] = [{**old, "group": "reset", "announcement_state": "announced",
                         "observation_result": "reset_observed",
                         "observed_at": (ongoing + timedelta(minutes=11)).isoformat()}]
    sample["radar_context"] = [
        row("2138087855608275015", ongoing + timedelta(minutes=3), "Just saying hi", "other")]
    worker.evaluate("chrome.storage.local.set({cache: {posts: []}})")
    page = ctx.new_page()
    page.goto(worker.url.replace("worker.js", "popup.html"))
    expect(page.locator('#featured .permalink')).to_have_attribute('href', progress["url"])
    expect(page.locator('#featured .tag')).to_have_text('重置进展')
    expect(page.locator('#headline')).to_have_text('已观测到重置')
    expect(page.locator('#detail')).to_contain_text('下次时间未定')
    expect(page.locator('#web-share')).to_be_hidden()
    page.click('[data-view="recent"]')
    expect(page.locator('#timeline .quote').first).to_have_text('Just saying hi')
    expect(page.locator('#timeline .quote')).to_have_count(3)
    print('PASS: latest post, context-only timeline, observation remains separate from propagation deadline')
    page.click('#recent [data-view="home"]')
    check_model(ctx, page, worker)


def check_model(ctx, page, worker):
    assert not Feed.model_calls
    before = len(Feed.published)
    errors = []
    page.on('pageerror', lambda err: errors.append(err))
    with ctx.expect_page() as opened:
        page.click('#open-model')
    model = opened.value
    model.on('pageerror', lambda err: errors.append(err))
    model.set_viewport_size({"width": 1120, "height": 820})
    expect(model.locator('#status')).to_have_text("仅本地规则")
    model.fill('#base', f'http://127.0.0.1:{server.server_port}/v1')
    model.fill('#key', 'relay-browser-fixture')
    model.click('#list')
    expect(model.locator('#feedback')).to_contain_text('已读取')
    expect(model.locator('#model')).to_have_value("demo-chat")
    model.click('#test')
    expect(model.locator('#result')).to_have_text('模拟语义解读')
    expect(model.locator('#result-time')).to_contain_text('10:00')
    assert len(Feed.model_calls) == 1
    assert '6pm PST' in Feed.model_calls[0]['targets'][0]['text']
    assert not worker.evaluate("async () => (await chrome.storage.local.get('modelProfile')).modelProfile")
    model.click('#save')
    expect(model.locator('#activity')).to_contain_text('上次分析')
    expect(model.locator('#key')).to_have_value('')
    assert len(Feed.model_calls) == 2
    assert len(Feed.model_calls[-1]["targets"]) == 1
    assert 'reset again' in Feed.model_calls[-1]["context"][0]["text"]
    assert 'relay-browser-fixture' not in worker.evaluate("async () => JSON.stringify(await chrome.storage.local.get())")
    expect(page.locator('#featured .ai-note')).to_contain_text('模拟语义解读')
    model.reload()
    expect(model.locator('#key')).to_have_value('')
    expect(model.locator('#model')).to_have_value("demo-chat")
    model.click('#list')
    expect(model.locator('#feedback')).to_contain_text("已读取")
    page.bring_to_front()
    next_id = "2138087855608275016"
    post = {"id": next_id, "url": f"{SOURCE}/status/{next_id}", "at": datetime.now(timezone.utc).isoformat(),
            "text": "A little extra room for everyone in 2 hours."}
    sample["tweets"].insert(0, post)
    page.evaluate("""async () => {
        const {cache}=await chrome.storage.local.get('cache');
        await chrome.storage.local.set({cache:{...cache,attempt:0,retryAt:0}});
        return chrome.runtime.sendMessage({type:'refresh',manual:true});
    }""")
    expect(page.locator('#featured .tag')).to_have_text('AI · 重置预告')
    expect(page.locator('#topic')).to_contain_text('AI 推测')
    expect(page.locator('#featured mark')).to_have_text('in 2 hours')
    assert len(Feed.model_calls) == 3
    page.evaluate("posts => chrome.runtime.sendMessage({type:'page', posts})", [post])
    assert len(Feed.model_calls) == 3
    page.click('[data-view="manual"]')
    page.fill('#input', 'Extra quota in 2 hours.')
    page.click('#analyzer button[type=submit]')
    expect(page.locator('#manual-result .tag')).to_have_text('无重置信息')
    assert len(Feed.model_calls) == 3
    page.click('#ask-model')
    expect(page.locator('#manual-result .tag')).to_have_text('AI · 重置预告')
    assert len(Feed.model_calls) == 4
    assert 'Extra quota' not in worker.evaluate("async () => JSON.stringify(await chrome.storage.local.get())")
    page.keyboard.press("Escape")
    model.bring_to_front()
    model.click('#disable')
    expect(model.locator('#feedback')).to_contain_text("已恢复本地判断")
    expect(page.locator('#featured .tag')).to_have_text('重置进展')
    expect(page.locator('#featured .ai-note')).to_have_count(0)
    model.click('#clear')
    expect(model.locator('#feedback')).to_contain_text("已清除")
    assert not worker.evaluate("async () => (await chrome.storage.session.get('modelCredential')).modelCredential")
    assert not worker.evaluate("async () => (await chrome.storage.local.get('modelProfile')).modelProfile")
    assert before == len(Feed.published)
    assert not errors, errors
    print('PASS: model setup, sample, inference, implicit post, caching, manual opt-in, disable and clear')


with ThreadingHTTPServer(("127.0.0.1", 0), Feed) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    for run in (check, check_no_extra_permissions):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, sync_playwright() as pw:
            ext = setup(Path(tmp), f"http://127.0.0.1:{server.server_port}/api/feed",
                        grant_active_tab=run is check)
            ctx = pw.chromium.launch_persistent_context(
                Path(tmp) / "profile", channel="chromium", headless=True,
                args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"],
                viewport={"width": 404, "height": 600})
            try:
                run(ctx)
            finally:
                ctx.close()
    server.shutdown()
