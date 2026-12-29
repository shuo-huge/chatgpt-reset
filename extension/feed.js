import { DAY, MINUTE } from './time.js';
import { classify } from './analysis.js';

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
    related: !fromPage && row.kind === 'signal', observedAt: null
  };
}

export function readFeed(data, now) {
  const fetchedAt = Date.parse(data?.fetched_at);
  if (!Array.isArray(data?.tweets) || !Number.isFinite(fetchedAt) || fetchedAt > now + 5 * MINUTE ||
      (data.profile?.handle && data.profile.handle !== 'thsottiaux')) {
    throw new Error('数据源格式异常');
  }
  const observed = new Map();
  for (const e of Array.isArray(data.events) ? data.events : []) {
    // Only count a matching, dated third-party observation. A scheduled
    // announcement alone is not proof that anyone has received a reset.
    if (authored(e) && e.group === 'reset' && e.announcement_state === 'announced' &&
        e.observation_result === 'reset_observed') {
      const time = Date.parse(e.observed_at);
      if (Number.isFinite(time) && time <= now + MINUTE) observed.set(e.id, time);
    }
  }
  const posts = [];
  for (const row of data.tweets.slice(0, 200)) {
    const post = normalizePost(row, now);
    if (!post) continue;
    const time = observed.get(post.id);
    if (time >= post.at) post.observedAt = time;
    posts.push(post);
  }
  if (data.tweets.length && !posts.length) throw new Error('未能验证推文来源或日期');
  return { posts, fetchedAt, stale: !!data.stale || now - fetchedAt > 20 * MINUTE };
}

export function mergePosts(existing, incoming, now) {
  const all = new Map(existing.map(p => [p.id, p]));
  for (const p of incoming) {
    const prior = all.get(p.id);
    if (prior && p.fromPage && !prior.fromPage) continue;
    all.set(p.id, { ...p, observedAt: p.observedAt || prior?.observedAt || null });
  }
  return [...all.values()]
    .filter(p => now - p.at <= 90 * DAY && (p.observedAt || classify(p, !!p.parent && all.has(p.parent)).kind !== 'other'))
    .sort((a, b) => b.at - a.at).slice(0, 60);
}

export function retryAfter(value, now) {
  const at = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(at) ? Math.max(now + MINUTE, at) : now + 5 * MINUTE;
}

// Injected only on a toolbar click on Tibo's X pages. No closure, cookies,
// hidden data, global timeline scanning or network access inside the page.
export function readVisiblePosts() {
  if (location.origin !== 'https://x.com' || !/^\/thsottiaux(?:\/|$)/i.test(location.pathname)) return [];
  const rows = [];
  for (const article of document.querySelectorAll('article[data-testid="tweet"]')) {
    const name = article.querySelector('[data-testid="User-Name"]');
    if (!name || ![...name.querySelectorAll('a[href]')].some(a => /^\/thsottiaux\/?$/i.test(a.pathname))) continue;
    const time = name.querySelector('time[datetime]') || article.querySelector('a[href*="/status/"] time[datetime]');
    const link = time?.closest('a');
    const id = link?.pathname.match(/^\/thsottiaux\/status\/(\d{15,20})$/i)?.[1];
    const body = article.querySelector('[data-testid="tweetText"]');
    if (!id || link.origin !== location.origin || !body || body.closest('article') !== article) continue;
    if (body.closest('[role="link"]') && article.contains(body.closest('[role="link"]'))) continue;
    rows.push({ id, url: link.href, at: time.dateTime, text: body.innerText.slice(0, 5000) });
    if (rows.length === 40) break;
  }
  return rows;
}
