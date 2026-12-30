import { MINUTE } from './time.js';

export const defaults = { interval: 5, zone: 'local', notify: true, remind: false, webHandle: '' };

export function cleanHandle(value) {
  const name = typeof value === 'string' ? value.trim().replace(/^@/, '') : '';
  return /^[a-z0-9_]{1,15}$/i.test(name) ? name : '';
}

export function validate(settings) {
  const s = { ...defaults, ...settings };
  return {
    interval: [0, 2, 5, 15, 30, 60].includes(s.interval) ? s.interval : defaults.interval,
    zone: ['local', 'Asia/Shanghai', 'America/Los_Angeles', 'UTC'].includes(s.zone) ? s.zone : defaults.zone,
    notify: s.notify === true, remind: s.remind === true, webHandle: cleanHandle(s.webHandle)
  };
}

export async function getState() {
  const { settings, cache } = await chrome.storage.local.get(['settings', 'cache']);
  return { settings: validate(settings), cache: { posts: [], ...cache } };
}

export function isStale({ cache, settings }, now) {
  return !!cache.stale || !cache.okAt || !!cache.error ||
    now - cache.okAt > (settings.interval + 15) * MINUTE;
}

export function nextFetch({ cache, settings }, manual) {
  if (!manual && !settings.interval) return Infinity;
  return Math.max(cache.retryAt || 0, (cache.attempt || 0) + (manual ? 1 : settings.interval) * MINUTE);
}

export function reminderFor(state, active, now) {
  const { cache, settings } = state;
  if (!settings.interval || !settings.notify || !settings.remind || isStale(state, now) ||
      !active?.window || active.rollout || !['by', 'at', 'around'].includes(active.window.mode)) return null;
  const end = active.window.end;
  if (end <= now || cache.reminded === active.post.id) return null;
  return end - 10 * MINUTE;
}
