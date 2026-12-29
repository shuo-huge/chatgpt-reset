import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFeed, mergePosts, normalizePost, retryAfter, postURL } from '../extension/feed.js';
import { defaults, isStale, nextFetch, reminderFor, validate } from '../extension/state.js';
import { DAY, MINUTE } from '../extension/time.js';
import { summary } from '../extension/analysis.js';

const now = Date.parse('2026-11-05T11:45Z');
const iso = t => new Date(t).toISOString();
const id = '2130000000000000001';
const tweet = { id, url: postURL(id), at: iso(now - MINUTE), text: 'We will reset in one hour.' };
const feed = { tweets: [tweet], fetched_at: iso(now), profile: { handle: 'thsottiaux' } };
const observation = {
  id, url: tweet.url, group: 'reset', announcement_state: 'announced',
  observation_result: 'reset_observed', observed_at: iso(now)
};
const posts = readFeed(feed, now).posts;

test('a matching post plus an observed reset is required to retire an active countdown', () => {
  const verified = readFeed({ ...feed, events: [observation] }, now).posts;
  assert.equal(summary(posts, now).active.kind, 'scheduled');
  assert.equal(summary(verified, now).main.kind, 'observed');
  for (const edit of [
    { observation_result: 'unknown' }, { observed_at: iso(now - DAY) }, { observed_at: iso(now + DAY) },
    { announcement_state: 'none' }, { group: 'credits' }, { url: 'https://x.com/other/status/' + id }
  ]) {
    const pending = readFeed({ ...feed, events: [{ ...observation, ...edit }] }, now);
    assert.equal(summary(pending.posts, now).active.kind, 'scheduled');
  }
});

test('only keep canonical status URLs from Tibo and valid timestamps', () => {
  for (const edit of [
    { url: 'https://x.com.evil.test/thsottiaux/status/' + id },
    { url: 'https://x.com/another/status/' + id }, { url: 'https://x.com/thsottiaux/status/' + id + '0' },
    { id: 123 }, { at: iso(now + DAY) }, { at: iso(now - 100 * DAY) },
    { is_retweet: true }, { text: '' }, { text: null }, { at: 'bad' },
  ]) assert.equal(normalizePost({ ...tweet, ...edit }, now), null);
  assert.equal(normalizePost({ ...tweet, url: tweet.url + '?s=20' }, now).id, id);
  assert.equal(normalizePost({ ...tweet, text: '1'.repeat(6000) }, now).text.length, 5000);
});

test('invalid payloads and stale data are distinguishable from empty feeds', () => {
  for (const bad of [undefined, {}, { ...feed, profile: { handle: 'other' } },
    { ...feed, fetched_at: 'bad' }, { ...feed, tweets: [null] }]) {
    assert.throws(() => readFeed(bad, now));
  }
  assert.equal(readFeed({ ...feed, tweets: [] }, now).posts.length, 0);
  assert.equal(readFeed({ ...feed, stale: true }, now).stale, true);
  assert.equal(readFeed(feed, now + 21 * MINUTE).stale, true);
});

test('merges are idempotent and page imports cannot overwrite full posts or reverse a confirmation', () => {
  const verified = readFeed({ ...feed, events: [observation] }, now).posts;
  const page = normalizePost({ ...tweet, text: 'Abbreviated reset' }, now, true);
  assert.deepEqual(mergePosts(verified, [page], now), verified);
  assert.deepEqual(mergePosts(verified, posts, now), verified);
  assert.deepEqual(mergePosts(posts, verified, now), verified);
  assert.deepEqual(mergePosts(verified, [], now + 91 * DAY), []);
  assert.equal(mergePosts([], [{ ...page, text: 'Just coffee' }], now).length, 0);
  const many = Array.from({ length: 65 }, (_, i) => ({ ...page, id: String(i), at: now - i * MINUTE }));
  const merged = mergePosts([], many.reverse(), now);
  assert.equal(merged.length, 60);
  assert.equal(merged[0].id, '0');
});

test('backoff, manual rate limit and pause', () => {
  const cache = { attempt: now, okAt: now };
  const state = { settings: defaults, cache };
  assert.equal(nextFetch(state, false), now + 5 * MINUTE);
  assert.equal(nextFetch(state, true), now + MINUTE);
  cache.retryAt = retryAfter('600', now);
  assert.equal(nextFetch(state, true), now + 10 * MINUTE);
  assert.equal(retryAfter(new Date(now + DAY).toUTCString(), now), now + DAY);
  assert.equal(retryAfter(null, now), now + 5 * MINUTE);
  assert.equal(retryAfter('20', now), now + MINUTE);
  assert.equal(nextFetch({ ...state, settings: { ...defaults, interval: 0 } }, false), Infinity);
  assert.equal(isStale(state, now), false);
  assert.equal(isStale(state, now + DAY), true);
  assert.equal(isStale({ ...state, cache: { ...cache, error: 'offline' } }, now), true);
  assert.deepEqual(validate({ zone: 'bad', interval: -1 }), defaults);
});

test('only remind once about a fresh, upcoming time and respect settings', () => {
  const { active } = summary(posts, now);
  const state = { settings: { ...defaults, remind: true }, cache: { okAt: now } };
  assert.equal(reminderFor(state, active, now), now + 49 * MINUTE);
  assert.equal(reminderFor(state, null, now), null);
  assert.equal(reminderFor(state, active, now + DAY), null);
  for (const settings of [{ remind: false }, { notify: false }, { interval: 0 }]) {
    assert.equal(reminderFor({ ...state, settings: { ...state.settings, ...settings } }, active, now), null);
  }
  for (const cache of [{ reminded: id }, { stale: true }, { error: 'offline' }]) {
    assert.equal(reminderFor({ ...state, cache: { ...state.cache, ...cache } }, active, now), null);
  }
  assert.equal(reminderFor(state, { ...active, window: { ...active.window, mode: 'day' } }, now), null);
});
