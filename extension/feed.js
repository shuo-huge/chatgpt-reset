import { DAY, MINUTE } from './time.js';
import { classify, ruleAnalysis } from './analysis.js';

export const ENDPOINT = 'https://codex-reset.com/api/feed';
export const PROFILE = 'https://x.com/thsottiaux';
export const postURL = id => PROFILE + '/status/' + id;
const validId = id => typeof id === 'string' && /^\d{15,20}$/.test(id);

function authored(row) {
  if (!validId(row?.id) || typeof row.url !== 'string') return false;
  const match = row.url.match(/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/thsottiaux\/status\/(\d+)\/?(?:[?#].*)?$/i);
  return match?.[1] === row.id && !row.is_retweet;
}

export function normalizePost(row, now, fromPage = false) {
  if (!authored(row) || typeof row.text !== 'string' || !row.text.trim()) return null;
  const at = Date.parse(row.at);
  if (!Number.isFinite(at) || at > now + MINUTE || at < now - 90 * DAY) return null;
  const parent = row.in_reply_to_tweet_id;
  return {
    id: row.id, at, text: row.text.trim().slice(0, 5000),
    parent: validId(parent) ? parent : null, fromPage,
    related: !fromPage && row.kind === 'signal',
    candidate: !fromPage && row.kind === 'candidate', observedAt: null
  };
}

export function readFeed(data, now) {
  const fetchedAt = Date.parse(data?.fetched_at);
  if (!Array.isArray(data?.tweets) || !Number.isFinite(fetchedAt) || fetchedAt > now + 5 * MINUTE ||
      (data.profile?.handle && data.profile.handle !== 'thsottiaux')) {
    throw new Error('数据源格式异常');
  }
  const observed = new Map();
  const announced = new Set();
  for (const e of Array.isArray(data.events) ? data.events : []) {
    // Only count a matching, dated third-party observation. A scheduled
    // announcement alone is not proof that anyone has received a reset.
    if (!authored(e) || e.group !== 'reset' || e.announcement_state !== 'announced') continue;
    announced.add(e.id);
    if (e.observation_result === 'reset_observed') {
      const time = Date.parse(e.observed_at);
      if (Number.isFinite(time) && time <= now + MINUTE) observed.set(e.id, time);
    }
  }
  const posts = [], recent = [];
  for (const row of data.tweets.slice(0, 200)) {
    const post = normalizePost(row, now);
    if (!post) continue;
    if (row.visibility_only) post.contextOnly = true;
    recent.push(post);
    if (row.visibility_only) continue;
    if (announced.has(post.id)) post.announced = true;
    const time = observed.get(post.id);
    if (time >= post.at) post.observedAt = time;
    posts.push(post);
  }
  if (data.tweets.length && !recent.length) throw new Error('未能验证推文来源或日期');
  // Supplemental entries can provide background for later posts. They must
  // never become signals, notifications, screenshots or automatic posts.
  if (Array.isArray(data.radar_context)) {
    for (const row of data.radar_context.slice(0, 50)) {
      const post = normalizePost(row, now);
      if (post) recent.push({ ...post, contextOnly: true });
    }
  }
  return { posts, recent: mergeRecent([], recent, now), fetchedAt, stale: !!data.stale || now - fetchedAt > 20 * MINUTE };
}

export function mergeRecent(existing, incoming, now) {
  const all = new Map();
  const priority = p => !p.fromPage && !('related' in p) ? -1 :
    (p.contextOnly ? 0 : 2) + (p.fromPage ? 0 : 1);
  for (const post of [...incoming, ...existing]) {
    if (now - post.at > 7 * DAY) continue;
    const prior = all.get(post.id);
    const preferred = !prior || priority(post) > priority(prior) ? post : prior;
    all.set(post.id, withVerdict(preferred, preferred === post ? prior : post));
  }
  return [...all.values()].sort((a, b) => b.at - a.at).slice(0, 20);
}

function withVerdict(post, previous) {
  if (!post.ai && previous?.ai && post.text === previous.text && post.at === previous.at &&
      !!post.contextOnly === !!previous.contextOnly) return { ...post, ai: previous.ai };
  return post;
}

export function mergePosts(existing, incoming, now) {
  const all = new Map(existing.map(p => [p.id, p]));
  for (const p of incoming) {
    const prior = all.get(p.id);
    if (prior && p.fromPage && !prior.fromPage) continue;
    const merged = { ...p, observedAt: p.observedAt || prior?.observedAt || null };
    if (merged.observedAt && prior?.announced) merged.announced = true;
    all.set(p.id, withVerdict(merged, prior));
  }
  return [...all.values()]
    .filter(p => {
      if (p.contextOnly || now - p.at > 90 * DAY) return false;
      const thread = !!p.parent && all.has(p.parent);
      return p.observedAt || classify(p, thread).kind !== 'other' ||
        (p.ai && ruleAnalysis(p, thread).kind !== 'other');
    })
    .sort((a, b) => b.at - a.at).slice(0, 60);
}

export function retryAfter(value, now) {
  const at = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(at) ? Math.max(now + MINUTE, at) : now + 5 * MINUTE;
}

// Injected only on a toolbar click on Tibo's X pages. No closure, cookies,
// hidden data, global timeline scanning or network access inside the page.
export async function readVisiblePosts() {
  if (location.origin !== 'https://x.com' || !/^\/thsottiaux(?:\/|$)/i.test(location.pathname)) return [];
  const path = location.pathname;
  for (let i = 0; i < 10 && !document.querySelector('article[data-testid="tweet"] [data-testid="tweetText"]'); i++) {
    await new Promise(resolve => setTimeout(resolve, 150));
    if (location.pathname !== path) return [];
  }
  const rows = [];
  for (const article of document.querySelectorAll('article[data-testid="tweet"]')) {
    if (article.parentElement.closest('article')) continue;
    const own = selector => [...article.querySelectorAll(selector)].find(node => {
      const wrapper = node.closest('[role="link"]:not(a)');
      return node.closest('article') === article && (!wrapper || wrapper === article || !article.contains(wrapper));
    });
    const name = own('[data-testid="User-Name"]');
    if (!name || ![...name.querySelectorAll('a[href]')].some(a =>
      a.origin === location.origin && /^\/thsottiaux\/?$/i.test(a.pathname))) continue;
    const time = name.querySelector('time[datetime]') || own('a[href*="/status/"] time[datetime]');
    const link = time?.closest('a');
    const id = link?.pathname.match(/^\/thsottiaux\/status\/(\d{15,20})$/i)?.[1];
    const body = own('[data-testid="tweetText"]');
    if (!id || link.origin !== location.origin || !body) continue;
    rows.push({ id, url: link.href, at: time.dateTime, text: body.innerText.slice(0, 5000) });
    if (rows.length === 40) break;
  }
  return rows;
}
