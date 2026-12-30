import { MINUTE, HOUR, countdown, describeWindow, stamp, zoneName } from './time.js';
import { evaluate, summary, labels, explanation, observedHistory } from './analysis.js';
import { cleanHandle, getState, isStale, nextFetch } from './state.js';
import { PROFILE, postURL, readVisiblePosts } from './feed.js';
import { currentDraft } from './share.js';
import { listenForSnapshot } from './snapshot.js';

const $ = id => document.getElementById(id);
const send = message => chrome.runtime.sendMessage(message);
let state, report, view = 'home', loading = false, toastTimer, expires;
let xTab, webAccount = '', sharing = false, requestNumber = 0;
const newText = (tag, text) => {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
};

function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2300);
}

function drawHero(now) {
  const { cache, settings: { zone } } = state;
  const { active, last, main, observation } = report;
  const head = $('headline');
  const detail = $('detail');
  const progress = main?.rollout && now - main.post.at < 24 * HOUR;
  const scope = (active || main)?.scope;
  $('topic').textContent = (scope === '仅提及 Codex' ? 'Codex' : 'ChatGPT') +
    (progress ? ' 额度 · 本轮重置' : ' 额度 · 下次重置') +
    (main?.inferred && !observation ? ' · AI 推测' : '');
  head.classList.remove('numeric');
  if (progress && observation) {
    const time = observation.post.observedAt;
    head.textContent = '已观测到重置';
    detail.textContent = '第三方观测 ' + stamp(time, zone) + ' ' + zoneName(time, zone) + ' · 下次时间未定';
  } else if (progress && main.kind === 'expired') {
    head.textContent = '预计时间已过';
    detail.textContent = '尚无完成确认，个人到账请查看用量页';
  } else if (active?.window) {
    const w = active.window;
    const end = stamp(w.end, zone);
    const tz = zoneName(w.end, zone);
    if (['range', 'day'].includes(w.mode)) {
      head.textContent = w.mode === 'day' ? '仅公布了日期' : '已预告时间段';
      detail.textContent = describeWindow(w, zone) + '  ' + tz;
    } else {
      head.classList.add('numeric');
      const prefix = { by: '最晚', eod: '日末约', at: '预计', around: '约' }[w.mode];
      head.replaceChildren(newText('small', prefix), end);
      const label = active.rollout ? '陆续生效中 · 距截止' :
        ['by', 'eod'].includes(w.mode) ? '距截止' : '距预计时间';
      detail.textContent = label + '  ' + countdown(w.end - now) + '   ·   ' + tz;
    }
  } else if (active) {
    head.textContent = active.kind === 'rolling' ? '等待完成确认' : '具体时间待定';
    detail.textContent = '消息发布于  ' + stamp(active.post.at, zone) + '  ' + zoneName(active.post.at, zone);
  } else if (main?.kind === 'expired' && now - (main.window?.end ?? main.post.at) < 12 * HOUR) {
    head.textContent = '等待完成确认';
    detail.textContent = '预告时间已过，暂未收到完成消息';
  } else if (!cache.okAt && !report.items.length) {
    head.textContent = cache.error ? '暂时无法同步' : state.settings.interval ? '正在同步' : '监测已暂停';
    detail.textContent = cache.error ? '可粘贴原文或在 X 主页打开插件' : '等待获取 Tibo 的公开推文';
  } else {
    head.textContent = '暂无新预告';
    if (last) {
      const t = last.post.observedAt || last.post.at;
      detail.textContent = (last.kind === 'observed' ? '上次观测' : '上次宣布完成') + '  ' + stamp(t, zone) + '  ' + zoneName(t, zone);
    } else {
      detail.textContent = '尚未发现明确的下次重置时间';
    }
  }
}

function drawStatus(now) {
  const { cache, settings: { interval, zone } } = state;
  const stale = isStale(state, now);
  const status = $('status');
  status.textContent = !interval ? '已暂停' : !cache.okAt && !cache.error ? '同步中' : stale ? '待更新' : '监测中';
  status.dataset.tone = !interval ? 'off' : stale ? 'warn' : 'ok';
  const warning = cache.error || (cache.okAt && stale && interval ? '数据源更新延迟' : '');
  $('warning').hidden = !warning;
  $('warning').textContent = warning + (cache.posts.length ? '，以下为本地记录。' : '，可稍后重试。');
  const updated = cache.okAt;
  const synced = $('synced');
  synced.textContent = updated ?
    '上次检查 ' + stamp(updated, zone, stamp(updated, zone, 'date') === stamp(now, zone, 'date') ? 'time' : 'both') + ' · ' + zoneName(updated, zone)
    : '尚未同步 · ' + zoneName(now, zone);
  synced.title = cache.fetchedAt ? '数据源更新于 ' + stamp(cache.fetchedAt, zone) : '';
}

function drawAnalysis(node, item) {
  const zone = state.settings.zone;
  const tag = node.querySelector('.tag');
  const rollout = item.rollout && item.kind !== 'observed';
  tag.textContent = (item.inferred ? 'AI · ' : '') + (rollout ? '重置进展' : labels[item.kind]);
  tag.dataset.kind = rollout ? 'rolling' : item.kind;
  const line = node.querySelector('.interpretation');
  const context = node.querySelector('.context');
  const { window: w, kind, post } = item;
  const notes = [];
  if (kind === 'observed') {
    const tz = zoneName(post.observedAt, zone);
    line.textContent = w ? '原预告' + describeWindow(w, zone) + '（' + zoneName(w.end, zone) + '）' :
      '第三方观测时间 ' + stamp(post.observedAt, zone) + '（' + tz + '）';
    if (w) notes.push('第三方于 ' + stamp(post.observedAt, zone) + ' 观测到重置，个人到账请查用量页。');
    else notes.push('个人到账请查用量页。');
  } else {
    line.textContent = explanation(item, zone);
    if (rollout && /\blast one for a (?:bit|while)\b/i.test(post.text)) {
      notes.push('Tibo 表示这是近期最后一次，个人到账请查用量页。');
    }
  }
  const specifics = [];
  if (item.scope) specifics.push('原文提及 ' + item.scope.replace('仅提及 ', ''));
  if (w?.sourceZone === '默认美西时间') specifics.push('未注明时区，按美西时间换算');
  if (post.fromPage) specifics.push('来自当前 X 页面');
  if (specifics.length) notes.push(specifics.join(' · '));
  context.hidden = !notes.length;
  context.textContent = notes.join(' ');
  if (post.ai && location.search !== '?image') {
    const { ai } = post;
    const confidence = { high: '高', medium: '中', low: '低' }[ai.confidence];
    const note = newText('p', 'AI 判断 · ' + labels[ai.kind] + '（置信度' + confidence + '）' + ai.reason);
    note.className = 'ai-note';
    note.title = '原文依据 · ' + ai.evidence;
    node.append(note);
  }
}

function showPost(item) {
  const card = $('post').content.firstElementChild.cloneNode(true);
  const { post, window: w } = item;
  card.querySelector('.permalink').href = postURL(post.id);
  const time = card.querySelector('time');
  time.dateTime = new Date(post.at).toISOString();
  time.textContent = stamp(post.at, state.settings.zone);
  time.title = '发推时间 · ' + zoneName(post.at, state.settings.zone);
  const quote = card.querySelector('.quote');
  const text = post.text.replace(/(?:\s*https:\/\/t\.co\/[a-zA-Z0-9]+)+\s*$/g, '').trim() || post.text;
  const i = w ? text.indexOf(w.token) : -1;
  if (i >= 0) {
    const suffix = text.slice(i + w.token.length).match(/^\s*(?:PST|PDT|PT|ET|EST|EDT|UTC|GMT)\b/i)?.[0] ?? '';
    const end = i + w.token.length + suffix.length;
    quote.append(text.slice(0, i), newText('mark', text.slice(i, end)), text.slice(end));
  } else quote.textContent = text;
  if (item.kind) drawAnalysis(card, item);
  else {
    card.querySelector('.analysis').remove();
    card.querySelector('.context').remove();
  }
  const expand = card.querySelector('.expand');
  expand.addEventListener('click', () => {
    const open = quote.classList.toggle('open');
    expand.textContent = open ? '收起' : '展开全文';
    expand.setAttribute('aria-expanded', String(open));
  });
  return card;
}

function empty() {
  const box = document.createElement('div');
  box.className = 'panel empty';
  const link = newText('a', 'Tibo 的 X 主页 ↗');
  link.href = PROFILE;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const title = state.cache.error ? '暂无本地记录' : state.cache.okAt ? '近期未发现相关推文' : '等待同步推文';
  const tip = newText('p', '在 ');
  tip.append(link, ' 点击插件，可从当前页面检测。');
  box.append(newText('b', title), tip);
  return box;
}

function drawChart() {
  const { counts, total } = observedHistory(report.items, state.settings.zone, Date.now());
  if (total < 3) return;
  const chart = $('chart-template').content.firstElementChild.cloneNode(true);
  chart.querySelector('small').textContent = total + ' 次 · ' + zoneName(Date.now(), state.settings.zone);
  const peak = Math.max(...counts);
  const hour = n => String(n * 3).padStart(2, '0');
  counts.forEach((count, i) => {
    const column = document.createElement('div');
    const description = hour(i) + ':00 – ' + hour(i + 1) + ':00，' + count + ' 次';
    column.title = description;
    column.setAttribute('aria-label', description);
    const bar = document.createElement('div');
    bar.style.height = (count / peak * 36 + 2) + 'px';
    if (count === peak) bar.className = 'peak';
    column.append(newText('b', count || ''), bar, newText('span', hour(i)));
    chart.querySelector('.chart').append(column);
  });
  $('log').prepend(chart);
}

function drawList() {
  if (view === 'recent') {
    const byId = new Map(report.items.map(item => [item.post.id, item]));
    const recent = state.cache.recent || state.cache.posts;
    const cards = recent.map(post => showPost(byId.get(post.id) ||
      (post.ai && !post.contextOnly ? evaluate(post) : { post })));
    $('timeline').replaceChildren(...(cards.length ? cards : [empty()]));
  } else if (view === 'history') {
    $('log').replaceChildren(...(report.items.length ? report.items.map(showPost) : [empty()]));
    drawChart();
  } else if (view === 'home') {
    $('featured').replaceChildren(report.featured ? showPost(report.featured) : empty());
  }
  for (const quote of $(view).querySelectorAll('.quote')) {
    quote.nextElementSibling.hidden = quote.scrollHeight <= quote.clientHeight + 1;
  }
}

function drawSettings() {
  const s = state.settings;
  const ai = state.cache.modelStatus;
  const waiting = ai?.startedAt > Date.now() - 20000;
  $('open-model').textContent = waiting ? 'AI…' : ai?.error ? 'AI !' : 'AI';
  $('open-model').dataset.mode = !ai ? 'off' : ai.error ? 'error' : 'on';
  $('open-model').title = ai?.error || (waiting ? '正在分析新推文' : ai ? 'AI 语义判断已开启' : '配置 AI 语义判断');
  $('ask-model').hidden = !ai;
  $('interval').value = s.interval;
  $('zone').value = s.zone;
  $('notify').checked = s.notify;
  $('remind').checked = s.remind;
  $('notify').disabled = !s.interval;
  $('remind').disabled = !s.interval || !s.notify;
  if (document.activeElement !== $('webHandle')) $('webHandle').value = s.webHandle ? '@' + s.webHandle : '';
}

function showWebShare() {
  const allowed = state.settings.webHandle;
  const mismatch = allowed && webAccount && allowed.toLowerCase() !== webAccount.toLowerCase();
  $('web-share').hidden = !currentDraft(state);
  $('attach-label').textContent = sharing ? '正在准备截图…' :
    mismatch ? '请切换到' : !xTab ? '打开 X 发图 ↗' :
    webAccount ? '附上重置截图' : '请在 X 登录后重开插件';
  $('web-account').textContent = mismatch ? '@' + allowed : webAccount ? '@' + webAccount : '';
  $('attach').disabled = sharing || !!mismatch || (!!xTab && !webAccount);
  $('save-image').disabled = sharing;
  $('attach').title = mismatch ? '当前是 @' + webAccount : '仅添加图片，最后在 X 确认发布';
}

async function shareImage(save) {
  if (sharing) return;
  const draft = currentDraft(state);
  if (!draft) return toast('请先刷新预告');
  if (!save && !xTab) return chrome.tabs.create({ url: 'https://x.com/compose/post' });
  sharing = true;
  showWebShare();
  try {
    const { id, end } = draft;
    if (save) {
      const image = await send({ type: 'web-image', id, end });
      if (image?.error) return toast(image.error);
      const link = document.createElement('a');
      link.download = 'ChatGPT-Reset-' + id + '.png';
      link.href = image.png;
      link.click();
    } else {
      const result = await chrome.tabs.sendMessage(xTab, {
        type: 'web-attach', handle: webAccount, id, end
      }, { frameId: 0 });
      if (result?.ready) window.close();
      else toast(result?.error || '请检查 X 发帖框');
    }
  } catch {
    toast('网页已变更，请刷新 X 并重新打开插件');
  } finally {
    sharing = false;
    showWebShare();
  }
}

async function redraw() {
  state = await getState();
  const now = Date.now();
  report = summary(state.cache.posts, now);
  $('x-label').textContent = currentDraft(state, now) ? '预览发帖' : '发帖设置';
  expires = report.active?.window?.end ?? (report.active ? report.active.post.at + 24 * HOUR : Infinity);
  drawHero(now);
  drawStatus(now);
  drawList();
  drawSettings();
  showWebShare();
}

function navigate(target) {
  $(view).hidden = true;
  view = target;
  $(view).hidden = false;
  if (target === 'manual') {
    if (!$('posted').value) $('posted').value = stamp(Date.now(), 'local', 'input');
    $('posted').max = stamp(Date.now(), 'local', 'input');
    $('input').focus();
  }
  drawList();
  window.scrollTo(0, 0);
}

async function check(manual) {
  if (loading) return;
  if (!manual && Date.now() < nextFetch(state, false)) return;
  loading = true;
  $('reload').classList.add('busy');
  try {
    const scanned = manual && await checkCurrentPage();
    const result = await send({ type: 'refresh', manual });
    if (manual) {
      if (scanned) {
        toast('已从 X 页面读取 ' + scanned + ' 条推文' + (result.error ? '，数据源未更新' : ''));
      } else if (result.skipped) {
        const seconds = Math.ceil((result.allowed - Date.now()) / 1000);
        toast(seconds > 60 ? '数据源冷却中，请稍后再试' : '已使用缓存，可在 ' + Math.max(1, seconds) + ' 秒后刷新');
      } else toast(result.error || '检查完成');
    }
    await redraw();
  } catch {
    toast('后台暂时不可用，请重新打开插件');
  } finally {
    loading = false;
    $('reload').classList.remove('busy');
  }
}

async function checkCurrentPage() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || (tab.url && !tab.url.startsWith('https://x.com/'))) return;
    // Opening the popup as its own page need not grant activeTab. Chrome
    // can still route a message to our top-level, X-only content script.
    const status = () => chrome.tabs.sendMessage(tab.id, { type: 'web-status' }, { frameId: 0 });
    const result = await status().catch(async () => {
      if (!tab.url) return null;
      // A tab opened before installation has no content script yet.
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['x-web.js'] });
      return status();
    }).catch(() => null);
    if (result) {
      xTab = tab.id;
      webAccount = cleanHandle(result?.handle);
      showWebShare();
    }
    if (!tab.url || !/^https:\/\/x\.com\/thsottiaux(?:[/?#]|$)/i.test(tab.url)) return;
    const [scan] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readVisiblePosts });
    if (!scan?.result?.length) {
      toast('未找到本人推文，请等待 X 页面加载后重试');
      return;
    }
    await send({ type: 'page', posts: scan.result });
    toast('已检查当前页的 ' + scan.result.length + ' 条 Tibo 推文');
    await redraw();
    return scan.result.length;
  } catch {
    showWebShare();
    toast('无法读取当前 X 页面，请刷新后重试');
  }
}

function bindControls() {
  for (const button of document.querySelectorAll('[data-view]')) {
    button.addEventListener('click', () => navigate(button.dataset.view));
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && view !== 'home') {
      e.preventDefault();
      navigate('home');
    }
  });
  $('reload').addEventListener('click', () => check(true));
  $('attach').addEventListener('click', () => shareImage(false));
  $('save-image').addEventListener('click', () => shareImage(true));
  $('settings').addEventListener('change', async e => {
    const input = e.target;
    const value = input.type === 'checkbox' ? input.checked : input.id === 'interval' ? Number(input.value) : input.value;
    if (input.id === 'webHandle' && value.trim() && !cleanHandle(value)) {
      $('save-state').textContent = '账号格式有误';
      return;
    }
    $('save-state').textContent = '保存中…';
    try {
      const result = await send({ type: 'settings', settings: { [input.id]: value } });
      $('save-state').textContent = result?.error ? '请检查连接' : '已保存';
    } catch {
      $('save-state').textContent = '保存失败';
    }
    await redraw();
  });

  $('analyzer').addEventListener('input', () => {
    requestNumber++;
    $('manual-result').hidden = true;
    $('posted').max = stamp(Date.now(), 'local', 'input');
    $('input').setCustomValidity('');
  });
  $('analyzer').addEventListener('submit', e => {
    e.preventDefault();
    analyzeText(false);
  });
  $('ask-model').addEventListener('click', () => analyzeText(true));
  async function analyzeText(useModel) {
    if (!$('analyzer').reportValidity()) return;
    const request = ++requestNumber;
    const text = $('input').value.trim();
    if (!text) {
      $('input').setCustomValidity('请粘贴推文原文');
      $('input').reportValidity();
      return;
    }
    const at = new Date($('posted').value).getTime();
    let result;
    if (useModel) {
      const button = $('ask-model');
      button.disabled = true;
      button.textContent = 'AI 分析中…';
      try { result = await send({ type: 'model-manual', text, at }); }
      catch { result = { error: '无法连接后台。' }; }
      finally {
        button.disabled = false;
        button.textContent = '发送给已配置的 AI 分析';
      }
      if (request !== requestNumber) return;
    }
    const item = evaluate({ text, at, ai: result?.ai });
    const card = $('post').content.firstElementChild.cloneNode(true);
    card.querySelector('.post-head').remove();
    card.querySelector('.quote').remove();
    drawAnalysis(card, item);
    if (result?.error) card.append(newText('p', result.error + ' 已使用本地规则。'));
    $('manual-result').replaceChildren(card);
    $('manual-result').hidden = false;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.cache || changes.settings)) redraw();
  });
  setInterval(() => {
    const now = Date.now();
    if (now >= expires) redraw();
    else if (view === 'home') {
      drawHero(now);
      if (now % MINUTE < 1000) {
        drawStatus(now);
        showWebShare();
      }
    }
  }, 1000);
}

if (location.search === '?image') {
  listenForSnapshot(data => {
    state = data;
    const now = Date.now();
    report = { active: data.active, featured: data.active, main: data.active };
    if (!(report.active?.window?.end > now)) throw new Error('预告已过期');
    drawHero(now);
    drawStatus(now);
    drawList();
  });
} else {
  bindControls();
  await redraw();
  checkCurrentPage();
  check(false);
}
