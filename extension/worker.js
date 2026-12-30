import { HOUR, MINUTE, stamp, zoneName } from './time.js';
import { ENDPOINT, mergePosts, mergeRecent, normalizePost, postURL, readFeed, retryAfter } from './feed.js';
import { explanation, labels, summary, updateNotice } from './analysis.js';
import { getState, isStale, nextFetch, reminderFor, validate } from './state.js';
import { publishNew } from './autopost.js';
import { isXPage, makeImage } from './web-share.js';
import { abortModel, enrich, manualAnalysis } from './semantic.js';

chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.modelProfile) abortModel();
});

const POLL = 'poll';
const EDGE = 'update-badge';
const REMINDER = 'reminder';
const SOURCE = 'https://codex-reset.com/';

// Service worker events may overlap (installation, startup, alarm and popup).
// Keep a single writer for saved state and enforce the source's cooldown.
let work = Promise.resolve();
function enqueue(task) {
  const result = work.then(task);
  work = result.catch(error => console.error('ChatGPT Reset', error));
  return result;
}

async function setAlarm(name, when) {
  const alarm = await chrome.alarms.get(name);
  if (!when) {
    if (alarm) await chrome.alarms.clear(name);
  } else if (!alarm || Math.abs(alarm.scheduledTime - when) > 1000) {
    await chrome.alarms.create(name, { when });
  }
}

async function ensurePoll(interval) {
  const alarm = await chrome.alarms.get(POLL);
  if (!interval) {
    if (alarm) await chrome.alarms.clear(POLL);
  } else if (alarm?.periodInMinutes !== interval) {
    await chrome.alarms.create(POLL, { periodInMinutes: interval });
  }
}

async function notify(item, settings, reminder = false) {
  const { post, kind, window } = item;
  const heading = reminder ? (window.mode === 'by' ? '临近预告截止时间' : '临近预计重置时间') : labels[kind];
  let message = explanation(item, settings.zone);
  if (kind === 'observed') {
    message = stamp(post.observedAt, settings.zone) + ' ' + zoneName(post.observedAt, settings.zone) +
      ' 已观测到重置，个人到账请查用量页。';
  }
  try {
    await chrome.notifications.create((reminder ? 'remind-' : kind + '-') + post.id, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/128.png'),
      title: 'ChatGPT Reset · ' + (item.inferred ? 'AI 推测 · ' : '') + heading,
      message: (item.scope ? item.scope + ' · ' : '') + message,
      contextMessage: 'Data: codex-reset.com',
      buttons: [{ title: '查看 X 原文' }, { title: '数据来源 · codex-reset.com' }]
    });
  } catch (error) {
    console.warn('无法发送通知', error);
  }
}

async function syncDisplay(state, now, isReminder = false) {
  const { settings, cache } = state;
  const { active, main, observation } = summary(cache.posts, now);
  const stale = isStale(state, now);
  const reminder = reminderFor(state, active, now);
  if (reminder && reminder <= now && isReminder) {
    cache.reminded = active.post.id;
    await chrome.storage.local.set({ cache });
    await notify(active, settings, true);
  }
  await setAlarm(REMINDER, reminder && reminder > now ? reminder : null);

  let badge = '', color = '#1656c1', headline = '暂无新预告', edge;
  if (!settings.interval) {
    headline = '自动监测已暂停';
  } else if (stale) {
    badge = '!'; color = '#b35a11'; headline = '数据待更新';
  } else if (observation && now - observation.post.observedAt < 6 * HOUR) {
    edge = observation.post.observedAt + 6 * HOUR;
    badge = '✓'; color = '#087865'; headline = '第三方已观测到重置，请核对个人用量';
  } else if (active) {
    badge = active.kind === 'rolling' ? '…' : '预';
    headline = explanation(active, settings.zone);
    edge = active.window?.end ?? active.post.at + 24 * HOUR;
  } else if (main && ['done', 'observed'].includes(main.kind)) {
    const expiry = (main.post.observedAt || main.post.at) + 6 * HOUR;
    if (now < expiry) {
      edge = expiry;
      badge = '✓'; color = '#087865'; headline = labels[main.kind] + '，请核对个人用量';
    }
  }
  await Promise.all([
    setAlarm(EDGE, edge),
    chrome.action.setBadgeText({ text: badge }),
    chrome.action.setBadgeBackgroundColor({ color }),
    chrome.action.setTitle({ title: 'ChatGPT Reset · ' + (!observation && main?.inferred ? 'AI 推测 · ' : '') + headline })
  ]);
}

async function refresh(manual = false, alarmTick = false) {
  const state = await getState();
  const { cache, settings } = state;
  const now = Date.now();
  await ensurePoll(settings.interval);
  // A periodic alarm can arrive a few milliseconds before the previous
  // dispatch time. Enforce the server cooldown, not a second full interval.
  const allowed = nextFetch(state, manual || (alarmTick && settings.interval > 0));
  if (now < allowed) {
    await syncDisplay(state, now);
    return { skipped: true, allowed };
  }

  cache.attempt = now;
  let feed, retryAt = 0;
  try {
    const response = await fetch(ENDPOINT, {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(12_000)
    });
    if (!response.ok) {
      if (response.status === 429 || response.headers.has('Retry-After')) {
        retryAt = retryAfter(response.headers.get('Retry-After'), now);
      }
      throw new Error('数据源返回 HTTP ' + response.status);
    }
    feed = readFeed(await response.json(), Date.now());
  } catch (err) {
    const failures = (cache.failures || 0) + 1;
    const error = err.name === 'TimeoutError' ? '连接数据源超时' :
      err instanceof TypeError ? '暂时无法连接数据源' :
      err instanceof SyntaxError ? '数据源响应异常' : err.message;
    Object.assign(cache, {
      error, failures, retryAt: retryAt || now + Math.min(2 ** (failures - 1), 30) * MINUTE
    });
    await chrome.storage.local.set({ cache });
    await syncDisplay(state, Date.now());
    return { error };
  }

  const received = Date.now();
  const previous = cache.posts;
  const hasBaseline = !!cache.okAt;
  const stale = feed.stale || feed.fetchedAt < (cache.fetchedAt || 0);
  const posts = mergePosts(previous, stale && cache.okAt ? [] : feed.posts, received);
  Object.assign(cache, {
    posts, recent: mergeRecent(cache.recent || previous, stale && cache.okAt ? [] : feed.recent, received),
    okAt: received, fetchedAt: Math.max(cache.fetchedAt || 0, feed.fetchedAt), stale,
    error: '', retryAt: 0, failures: 0
  });
  if (!stale) await enrich(cache);
  const notice = hasBaseline && !stale && settings.interval && settings.notify &&
    updateNotice(previous, cache.posts, Date.now());
  await chrome.storage.local.set({ cache });
  await syncDisplay(state, Date.now());
  if (notice) await notify(notice, settings);
  if (hasBaseline && settings.interval && !stale) {
    const result = await publishNew(state, previous, feed.posts);
    if (result && settings.notify) {
      const sent = result.status === 'sent';
      await chrome.notifications.create('publish-' + result.id, {
        type: 'basic', iconUrl: chrome.runtime.getURL('icons/128.png'),
        title: sent ? 'ChatGPT Reset · 已发到 X' : 'ChatGPT Reset · 自动发帖已暂停',
        message: sent ? '点击查看发布记录和推文链接。' : result.reason
      }).catch(() => console.warn('无法显示发帖结果通知'));
    }
  }
  return { ok: true };
}

async function handle(message) {
  if (message.type === 'refresh') return refresh(message.manual === true);
  if (message.type === 'model-manual') return manualAnalysis(message);
  const state = await getState();
  if (message.type === 'model-sync') {
    await enrich(state.cache, true);
    await chrome.storage.local.set({ cache: state.cache });
  } else if (message.type === 'settings') {
    state.settings = validate({ ...state.settings, ...message.settings });
    await chrome.storage.local.set({ settings: state.settings });
    await ensurePoll(state.settings.interval);
    if (message.settings.interval) return refresh();
  } else if (message.type === 'page' && Array.isArray(message.posts)) {
    const now = Date.now();
    const posts = message.posts.slice(0, 40).map(row => normalizePost(row, now, true)).filter(Boolean);
    if (!posts.length) return { count: 0 };
    state.cache.recent = mergeRecent(state.cache.recent || state.cache.posts, posts, now);
    state.cache.posts = mergePosts(state.cache.posts, posts, now);
    state.cache.pageAt = now;
    await enrich(state.cache);
    await chrome.storage.local.set({ cache: state.cache });
  }
  await syncDisplay(state, Date.now());
  return { ok: true };
}

chrome.runtime.onInstalled.addListener(({ reason }) => enqueue(async () => {
  const update = reason === 'update' && (await getState()).settings.interval > 0;
  return refresh(update);
}));
chrome.runtime.onStartup.addListener(() => enqueue(() => refresh()));
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === POLL) enqueue(() => refresh(false, true));
  else if (name === EDGE || name === REMINDER) {
    enqueue(async () => syncDisplay(await getState(), Date.now(), name === REMINDER));
  }
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  const popup = sender.url === chrome.runtime.getURL('popup.html');
  const model = sender.url === chrome.runtime.getURL('model.html');
  const website = isXPage(sender);
  const allowed = (model && message.type === 'model-sync') ||
    (popup && message.type !== 'model-sync') || (website && message.type === 'web-image');
  if (!allowed) return;
  enqueue(() => message.type === 'web-image' ? makeImage(message, website) : handle(message))
    .then(respond, () => respond({ error: '操作失败，请重新打开插件或刷新 X 页面' }));
  return true;
});

function openSource(id, index) {
  if (id.startsWith('publish-')) {
    chrome.runtime.openOptionsPage();
    chrome.notifications.clear(id);
    return;
  }
  const status = id.match(/^[a-z]+-(\d{15,20})$/)?.[1];
  if (!status) return;
  chrome.tabs.create({ url: index === 1 ? SOURCE : postURL(status) });
  chrome.notifications.clear(id);
}
chrome.notifications.onClicked.addListener(id => openSource(id, 0));
chrome.notifications.onButtonClicked.addListener(openSource);
enqueue(async () => ensurePoll((await getState()).settings.interval));
