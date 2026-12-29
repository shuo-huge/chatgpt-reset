// Isolated content script. Only user gestures can request a screenshot.
// No polling, credential access, X network calls or automatic submission.
(() => {
  if (window !== top || location.origin !== 'https://x.com' || globalThis.resetShareLoaded) return;
  globalThis.resetShareLoaded = true;

  const photo = '[data-testid="attachments"] img, [data-testid="removeMedia"], [data-testid="mediaPreview"]';
  const unsafe = 'article, [data-testid="tweet"], [data-testid="card.wrapper"], [data-testid="pollCreator"], ' +
    '[data-testid="replyingTo"], [data-testid="scheduledIndicator"], [data-testid="quoteTweet"]';
  const fileField = 'input[type="file"][data-testid="fileInput"]';
  const textBox = '[data-testid="tweetTextarea_0"][contenteditable="true"], ' +
    '[data-testid="tweetTextarea_0"] [contenteditable="true"]';
  const same = (left, right) => !!left && left.toLowerCase() === right?.toLowerCase();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const visible = node => node.getClientRects().length && !node.closest('[aria-hidden="true"], [inert]');
  let busy = false, lastField, toastTimeout;

  function account() {
    // A profile being viewed or mentioned in the timeline is not the sender.
    const link = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]') ||
      document.querySelector('header nav a:is([aria-label="Profile"],[aria-label="个人资料"])');
    const profile = link?.origin === location.origin && link.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/)?.[1];
    const menu = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    const names = new Set();
    for (const node of menu?.querySelectorAll('span, img, [aria-label]') || []) {
      const value = (node.getAttribute('aria-label') || node.alt || node.textContent).trim();
      const handle = value.match(/^@([A-Za-z0-9_]{1,15})$/)?.[1];
      if (handle) names.add(handle.toLowerCase());
    }
    if (names.size > 1 || (profile && names.size && !names.has(profile.toLowerCase()))) return '';
    return profile || [...names][0] || '';
  }

  function composer() {
    const modal = /^\/compose\/(post|tweet)\/?$/.test(location.pathname);
    if (!modal && location.pathname !== '/home') return null;
    if (modal && location.search) return null;
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
    if (dialogs.length > 1 || (dialogs.length && !modal)) return null;
    const scope = dialogs[0] || document.querySelector('[data-testid="primaryColumn"]') || document;
    const editors = [...scope.querySelectorAll(textBox)].filter(visible);
    if (editors.length !== 1 || editors[0].closest('article')) return null;
    const editor = editors[0];
    let root = editor.parentElement;
    while (root && !root.querySelector(fileField)) {
      if (root === scope || root === document.body || root.matches('[data-testid="primaryColumn"]')) return null;
      root = root.parentElement;
    }
    if (!root || root === document.body || root.querySelectorAll(fileField).length !== 1) return null;
    const form = dialogs[0] || root;
    const thread = [...form.querySelectorAll('[data-testid^="tweetTextarea_"]')]
      .some(el => /^tweetTextarea_[1-9]\d*$/.test(el.dataset.testid));
    if (form.querySelector(unsafe) || thread) return null;
    const submit = form.querySelector('[data-testid="tweetButton"], [data-testid="tweetButtonInline"]');
    if (!submit) return null;
    return { root, form, editor, field: root.querySelector(fileField), submit };
  }

  function checkEmpty(c) {
    if (!c) throw new Error('请在 X 首页或独立的新帖窗口打开空白发帖框');
    const { editor, form, field, submit } = c;
    if (field.disabled || (field.accept && !/image\/(png|\*)/i.test(field.accept))) {
      throw new Error('当前发帖框无法添加 PNG 图片');
    }
    if (editor.textContent.replace(/[\s\u200b\uFEFF]/gu, '') || editor.querySelector('img') ||
        form.querySelector(photo) || field.files.length ||
        (!submit.disabled && submit.getAttribute('aria-disabled') !== 'true')) {
      throw new Error('发帖框已有内容，已保留原草稿');
    }
  }

  function assertAccount(handle) {
    if (document.visibilityState !== 'visible' || !same(handle, account())) {
      throw new Error('页面或账号已切换，请核对 X 账号后重试');
    }
  }

  function newPostLink() {
    if (/^\/(messages|i\/chat|settings|compose|i\/flow)(\/|$)/.test(location.pathname) ||
        [...document.querySelectorAll('[role="dialog"]')].some(visible)) return null;
    const link = document.querySelector('a[data-testid="SideNav_NewTweet_Button"], a#sidebar-compose-post');
    // Never reuse "Post @handle" or a prefilled reply/quote link.
    if (link?.origin !== location.origin || !/^\/compose\/(post|tweet)$/.test(link.pathname) ||
        link.search || link.hash || (link.target && link.target !== '_self') || !visible(link)) return null;
    return link;
  }

  async function openComposer(handle) {
    const current = composer();
    if (current) return current;
    const link = newPostLink();
    if (!link) return null;
    assertAccount(handle);
    link.click();
    for (let n = 0; n < 40; n++) {
      await wait(100);
      const next = composer();
      if (next && location.pathname.startsWith('/compose/')) return next;
    }
    return null;
  }

  function notice(message) {
    const box = toastBox;
    if (!box.isConnected) document.body.append(box);
    box.textContent = message;
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => box.remove(), 5000);
  }

  function toFile(png, id) {
    const bytes = Uint8Array.from(atob(png.split(',')[1]), c => c.charCodeAt(0));
    return new File([bytes], 'ChatGPT-Reset-' + id + '.png', { type: 'image/png' });
  }

  async function attach(handle, expected) {
    if (busy) return { error: '正在准备截图' };
    busy = true;
    button.disabled = true;
    try {
      assertAccount(handle);
      const target = await openComposer(handle);
      checkEmpty(target);
      const image = await chrome.runtime.sendMessage({
        type: 'web-image', handle, id: expected?.id, end: expected?.end
      });
      if (image?.error) throw new Error(image.error);
      if (!image?.png || image.end <= Date.now()) throw new Error('预告已失效，请刷新插件');
      const transfer = new DataTransfer();
      transfer.items.add(toFile(image.png, image.id));
      // Rendering is async. Revalidate every target immediately before X
      // receives the file, even if the original form is still in the DOM.
      assertAccount(handle);
      const current = composer();
      checkEmpty(current);
      if (target.field !== current.field || target.editor !== current.editor) {
        throw new Error('发帖窗口已更换，请重试');
      }
      const { field, form } = current;
      if (lastField === field) throw new Error('已添加过截图，请检查图片预览');
      lastField = field;
      field.files = transfer.files;
      field.dispatchEvent(new Event('change', { bubbles: true }));
      for (let n = 0; n < 50; n++) {
        if (form.querySelector(photo)) {
          notice('已附上截图，请核对 @' + handle + ' 后在 X 点击发布');
          return { ready: true };
        }
        if (!form.isConnected) break;
        await wait(100);
      }
      throw new Error('未确认图片预览，请检查 X；可在插件中下载截图后手动添加');
    } catch (error) {
      const message = error.message?.includes('context invalidated') ?
        '插件已更新，请刷新 X 页面' : error.message || '添加失败，请重新打开 X';
      notice(message);
      return { error: message };
    } finally {
      busy = false;
      button.disabled = false;
      sync();
    }
  }

  const toastBox = document.createElement('div');
  toastBox.setAttribute('role', 'status');
  toastBox.style.cssText = 'position:fixed;bottom:74px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
    'background:#102144;color:white;padding:12px 18px;border-radius:14px;font:14px/1.5 system-ui;' +
    'max-width:85vw;pointer-events:none;box-shadow:0 5px 22px #0002';
  const host = document.createElement('div');
  host.id = 'chatgpt-reset-web';
  const shadow = host.attachShadow({ mode: 'closed' });
  const button = document.createElement('button');
  button.type = 'button';
  const style = document.createElement('style');
  style.textContent = ':host{display:block;margin:5px 0 9px;width:fit-content}button{display:flex;gap:7px;' +
    'align-items:center;cursor:pointer;font:600 13px/20px system-ui,sans-serif;white-space:nowrap;' +
    'color:#1754c4;background:#ecf4ff;border:1px solid #c9deff;border-radius:24px;padding:5px 12px}' +
    'button::before{content:"";border:2px solid #2466df;border-radius:50%;width:10px;height:10px;' +
    'background:radial-gradient(#007f97 2px,transparent 3px)}button:hover{background:#ddecff}' +
    'button:disabled{cursor:wait;opacity:.65}span{font-weight:400;color:#455e83}' +
    ':host([data-compact]) button{flex-wrap:wrap;justify-content:center;gap:4px 7px}' +
    ':host([data-compact]) span{font-size:12px;width:100%}';
  const who = document.createElement('span');
  button.append('附上重置截图', who);
  button.title = 'ChatGPT Reset · 仅添加预告图，发布前请核对账号';
  shadow.append(style, button);
  let shownAccount;
  button.addEventListener('click', event => {
    if (event.isTrusted && !busy) attach(shownAccount);
  });

  function sync() {
    if (!chrome.runtime?.id) {
      observer.disconnect();
      host.remove();
      return;
    }
    const c = composer();
    const side = !c && location.pathname !== '/home' && newPostLink();
    const width = side ? side.getBoundingClientRect().width : 0;
    const handle = (c || width >= 164) && account();
    if (!handle) {
      host.remove();
      return;
    }
    if (shownAccount !== handle) {
      shownAccount = handle;
      who.textContent = '@' + handle;
    }
    host.toggleAttribute('data-compact', !!side);
    if (side) {
      host.style.width = Math.floor(width) + 'px';
      button.style.width = '100%';
      if (side.nextElementSibling !== host) side.after(host);
      return;
    }
    host.style.width = '';
    button.style.width = '';
    if (c.form.querySelector(photo)) {
      host.remove();
      lastField = undefined;
      return;
    }
    const toolbar = c.root.querySelector('[data-testid="toolBar"]');
    const anchor = toolbar?.contains(c.editor) ? null : toolbar;
    if (anchor && anchor !== c.root) {
      if (host.nextElementSibling !== anchor) anchor.before(host);
    } else if (host.parentNode !== c.root) {
      c.root.append(host);
    }
  }

  // X is a single page app. Coalesce feed mutations, and do not inspect the
  // timeline or transmit anything when a user is simply browsing X.
  let timer;
  const observer = new MutationObserver(() => {
    if (!timer) timer = setTimeout(() => { timer = 0; sync(); }, 180);
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['href', 'contenteditable'] });
  document.addEventListener('visibilitychange', sync);
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
    if (message.type === 'web-status') respond({ handle: account() });
    if (message.type === 'web-attach') {
      attach(message.handle, message).then(respond);
      return true;
    }
  });
  sync();
})();
