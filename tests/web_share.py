"""Exercise the real MV3 content script on intercepted, offline X-shaped pages."""
from pathlib import Path

from playwright.sync_api import expect

FIXTURE = """<!doctype html><meta charset="utf-8"><style>
  body { font: 16px system-ui; padding: 12px; color: #1b2636; }
  [contenteditable] { padding: 12px; min-height: 35px }
  [data-testid="attachments"] img { width: 220px }
</style>
<nav><a href="/test_writer" data-testid="AppTabBar_Profile_Link">Profile</a>
  <div data-testid="SideNav_AccountSwitcher_Button"><span>@Test_Writer</span></div>
  <a href="/compose/post" data-testid="SideNav_NewTweet_Button">Post</a>
</nav>
<main data-testid="primaryColumn"></main>
<template>
  <section>
    <div contenteditable="true" role="textbox" data-testid="tweetTextarea_0"></div>
    <div data-testid="attachments"></div>
    <div data-testid="toolBar">
      <input type="file" data-testid="fileInput" accept="image/jpeg,image/png,video/mp4" hidden>
      <button data-testid="tweetButtonInline" disabled>Post</button>
    </div>
  </section>
</template>
<script>
  const column = document.querySelector('main');
  if (location.pathname === '/explore') {
    document.querySelector('[data-testid="SideNav_NewTweet_Button"]').style = 'display:block;width:206px';
  }
  window.files = [];
  window.posts = 0;
  function mount(dialog=false) {
    const box = document.querySelector('template').content.firstElementChild.cloneNode(true);
    const button = box.querySelector('button');
    if (dialog) {
      box.setAttribute('role', 'dialog');
      button.dataset.testid = 'tweetButton';
    }
    column.replaceChildren(box);
    const label = document.createElement('span');
    label.dataset.testid = 'tweetTextarea_0_label';
    box.prepend(label);
    button.onclick = () => ++window.posts;
    box.querySelector('input').onchange = e => {
      const file = e.target.files[0];
      window.files.push([file.type, file.name, file.size]);
      const img = new Image();
      img.src = URL.createObjectURL(file);
      box.querySelector('[data-testid="attachments"]').append(img);
      button.disabled = false;
    };
  }
  document.querySelector('[data-testid="SideNav_NewTweet_Button"]').onclick = e => {
    e.preventDefault();
    history.pushState({}, '', '/compose/post');
    setTimeout(() => mount(true), 60);
  };
  if (location.pathname === '/home') mount();
  if (location.pathname.startsWith('/compose/')) mount(true);
</script>"""


def check_web(ctx, page, worker):
    errors = []
    with page.expect_download(timeout=6000) as event:
        page.click('#save-image')
    download = event.value
    png = Path(download.path()).read_bytes()
    assert png[:8] == b'\x89PNG\r\n\x1a\n'
    assert int.from_bytes(png[16:20], 'big') == 1212
    assert len(png) > 20000
    assert not worker.evaluate("chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})")

    x = ctx.new_page()
    x.set_default_timeout(6500)
    x.on('pageerror', lambda err: errors.append(err))
    # Never connect to X. Intercept even unexpected subresources.
    x.route("**/*", lambda r: r.fulfill(body=FIXTURE, content_type="text/html; charset=utf-8"))
    home = 'https://x.com/home'
    x.goto(home)
    x.bring_to_front()
    entry = x.locator('#chatgpt-reset-web')
    expect(entry).to_be_visible()
    page.reload()
    expect(page.locator('#web-account')).to_have_text('@test_writer')
    expect(page.locator('#attach')).to_be_enabled()

    # Neither a mismatched account lock nor a site-triggered event can send an image.
    page.click('[data-view="settings"]')
    page.fill('#webHandle', '@different')
    page.locator('#webHandle').press('Tab')
    expect(page.locator('#save-state')).to_have_text('已保存')
    expect(page.locator('#attach')).to_be_disabled()
    x.bring_to_front()
    entry.click()
    expect(x.get_by_role('status')).to_contain_text('账号不符')
    assert not x.evaluate('window.files.length')
    page.fill('#webHandle', '@TEST_writer')
    page.locator('#webHandle').press('Tab')
    expect(page.locator('#attach')).to_be_enabled()
    page.locator('#settings [data-view="home"]').click()
    x.bring_to_front()
    entry.evaluate('el => el.click()')
    x.locator('[contenteditable]').fill('unfinished post')
    entry.click()
    expect(x.get_by_role('status')).to_contain_text('保留原草稿')
    expect(x.locator('[contenteditable]')).to_have_text('unfinished post')
    assert not x.evaluate('window.files.length')
    x.locator('[contenteditable]').fill('')
    entry.click()
    preview = x.locator('[data-testid="attachments"] img')
    expect(preview).to_be_visible()
    expect(entry).to_have_count(0)
    expect(x.get_by_role('status')).to_contain_text('已附上截图')
    assert preview.evaluate('img => img.naturalWidth') == 1212
    files = x.evaluate('window.files')
    assert len(files) == 1 and files[0][0] == 'image/png' and files[0][2] > 20000
    assert x.evaluate('window.posts') == 0

    def attach(handle='test_writer'):
        return page.evaluate("""async handle => {
            const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
            return chrome.tabs.sendMessage(tab.id,{type:'web-attach', handle}, {frameId:0});
        }""", handle)

    assert 'error' in attach()
    assert x.evaluate('window.files.length') == 1
    for suffix in ['compose/post?text=reply', 'messages', 'someone/status/123']:
        x.goto('https://x.com/' + suffix)
        expect(entry).to_have_count(0)
    x.goto(home)
    expect(entry).to_be_visible()
    x.evaluate("""() => {
        const quote = document.createElement('article');
        document.querySelector('section').append(quote);
    }""")
    expect(entry).to_have_count(0)
    x.goto(home)
    expect(entry).to_be_visible()
    # Switch after the popup's account preview, then try its old command.
    x.evaluate("""() => {
        document.querySelector('nav a').href = '/other';
        document.querySelector('nav span').textContent = '@other';
    }""")
    assert '切换' in attach()['error']
    assert x.evaluate('window.files.length') == 0
    x.goto('https://x.com/explore')
    expect(entry).to_be_visible()
    entry.click()
    expect(preview).to_be_visible()
    assert x.url == 'https://x.com/compose/post'
    assert x.evaluate('window.files.length') == 1
    assert x.evaluate('window.posts') == 0
    x.goto('https://x.com/explore')
    x.locator('[data-testid="SideNav_NewTweet_Button"]').evaluate("a => a.href += '?text=%40someone'")
    expect(entry).to_have_count(0)
    assert 'error' in attach()
    assert x.evaluate('window.files.length') == 0
    x.goto(home)
    expect(entry).to_be_visible()
    x.locator('nav').evaluate('nav => nav.remove()')
    expect(entry).to_have_count(0)
    x.goto(home)
    expect(entry).to_be_visible()
    result = page.evaluate("""async () => {
        const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
        const click = () => chrome.tabs.sendMessage(tab.id,{ type:'web-attach', handle:'test_writer' });
        return Promise.all([click(), click()]);
    }""")
    assert sum(bool(r.get('ready')) for r in result) == 1
    assert x.evaluate('window.files.length') == 1
    assert x.evaluate('window.posts') == 0
    x.goto('https://x.com/compose/post')
    expect(entry).to_be_visible()
    page.reload()
    expect(page.locator('#web-account')).to_have_text('@test_writer')
    page.click('#attach')
    expect(preview).to_be_visible()
    assert x.evaluate('window.files.length') == 1 and x.evaluate('window.posts') == 0
    assert not errors, errors
    x.close()
    print('PASS: offscreen PNG, download, X account lock, blank composer, modal, draft and duplicate guards')
