import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, explanation, summary, updateNotice } from '../extension/analysis.js';
import { mergePosts, mergeRecent, normalizePost, postURL, readFeed } from '../extension/feed.js';
import { defaults, reminderFor } from '../extension/state.js';
import { currentDraft } from '../extension/share.js';
import { candidate } from '../extension/autopost.js';
import { DAY, MINUTE } from '../extension/time.js';

const time = clock => Date.parse('2026-12-30T' + clock + 'Z');
const at = time('01:37:03');
const end = time('02:00');
const observed = time('01:48:51');
const now = time('03:35');
function tweet(id, date, text, kind = 'other') {
  return { id, at: new Date(date).toISOString(), url: postURL(id), text, kind };
}
const rollout = tweet('2138086935554113935', at,
  "OK. We're going, will be propagated by 6pm PST. Last one for a bit, make it count and happy holidays to you all.",
  'candidate');
const preview = tweet('2137714741552595054', Date.parse('2026-12-29T00:58:05Z'),
  'We will reset again tomorrow', 'signal');
const question = tweet('2138064766333804799', time('00:08:58'), 'When is a good time?');
const reply = tweet('2138087855608275015', time('01:40:43'), '@example ok');
const events = [
  { id: preview.id, url: preview.url, group: 'reset', announcement_state: 'announced',
    observation_result: 'reset_observed', observed_at: new Date(observed).toISOString() },
  { id: rollout.id, url: rollout.url, group: 'reset', announcement_state: 'announced',
    observation_result: 'unknown' }
];

function sample(clock) {
  const feed = readFeed({
    tweets: [rollout, preview], events, radar_context: [question, reply],
    fetched_at: new Date(clock).toISOString()
  }, clock);
  return { posts: mergePosts([], feed.posts, clock), recent: feed.recent, okAt: clock };
}

test('a candidate without "reset" survives feed ingestion, page scan and manual input', () => {
  for (const post of [normalizePost(rollout, now), normalizePost(rollout, now, true),
    { text: rollout.text.replace("We're", 'We’re'), at }]) {
    const item = evaluate(post, at);
    assert.equal(item.kind, 'rolling');
    assert.equal(item.rollout, true);
    assert.equal(item.window.mode, 'by');
    assert.equal(item.window.end, end);
    assert.equal(item.window.sourceZone, 'PST');
    assert.match(explanation(item, 'Asia/Shanghai'), /12\/30 10:00 前生效/);
    assert.equal(evaluate(post, end).kind, 'expired');
    assert.equal(mergePosts([], [post], now).length, 1);
  }
});

test('the Dec 30 update stays featured after its deadline and an observation on the older announcement', () => {
  const cache = sample(now);
  const report = summary(cache.posts, now);
  assert.equal(report.featured.post.id, rollout.id);
  assert.equal(report.featured.kind, 'expired');
  assert.equal(report.featured.post.observedAt, null);
  assert.equal(report.observation.post.id, preview.id);
  assert.equal(report.observation.post.observedAt, observed);
  assert.equal(report.active, null);
  assert.equal(currentDraft({ settings: defaults, cache }, now), null);
  assert.equal(updateNotice(cache.posts, cache.posts, now), null);
  assert.deepEqual(cache.recent.map(p => p.id), [reply.id, rollout.id, question.id, preview.id]);
});

test('an in-flight rollout supersedes the broad preview without a second forecast or post', () => {
  const clock = at + MINUTE;
  const cache = sample(clock);
  const previous = cache.posts.slice(1);
  const state = { settings: { ...defaults, remind: true }, cache };
  const report = summary(cache.posts, clock);
  assert.equal(report.active.post.id, rollout.id);
  assert.equal(report.observation, undefined);
  assert.equal(currentDraft(state, clock), null);
  assert.equal(reminderFor(state, report.active, clock), null);
  assert.equal(candidate(state, previous, cache.posts, { mode: 'once', since: at - MINUTE }, [], clock), null);
  assert.equal(updateNotice(previous, cache.posts, clock).kind, 'rolling');
  const next = sample(observed);
  assert.equal(updateNotice(cache.posts, next.posts, observed).kind, 'observed');
  assert.equal(updateNotice(next.posts, next.posts, observed), null);
  assert.equal(updateNotice(next.posts, next.posts, end), null);
});

test('a genuine later forecast takes priority, past observations are never moved between posts', () => {
  const cache = sample(now);
  const late = normalizePost(tweet('2138087855608275060', now, 'We will reset tomorrow at 3pm PST.'), now);
  const report = summary([late, ...cache.posts], now);
  assert.equal(report.active.post.id, late.id);
  assert.equal(report.featured.post.id, late.id);
  assert.ok(!report.observation);
  const wrongTime = [cache.posts[0], { ...cache.posts[1], observedAt: at - MINUTE }];
  assert.ok(!summary(wrongTime, now).observation);
});

test('do not infer a new forecast or completion from unverified, unrelated or speculative updates', () => {
  for (const text of ['DNS changes will be propagated by 6pm PST.', 'The new feature will be propagated by 6pm.',
    'Will this be propagated by 6pm PST?', 'Maybe we will be propagated by 6pm PST.',
    'When is a good time?', 'Last one for a bit.', 'It will be propagated by 6pm PST.']) {
    const item = evaluate({ text, at }, at);
    assert.ok(['other', 'hint'].includes(item.kind), text);
  }
  const candidate = { text: 'It should be fully propagated by 6pm PST.', candidate: true, at };
  assert.equal(evaluate(candidate, at).kind, 'rolling');
  assert.equal(evaluate({ ...candidate, text: 'DNS settings will be propagated by 6pm PST.' }, at).kind, 'hint');
  assert.equal(evaluate({ ...candidate, text: 'Soon!' }, at).kind, 'hint');
});

test('display-only posts must not become signals even when their words look actionable', () => {
  const fake = { ...question, text: 'We will reset in 4 hours.', visibility_only: true };
  const data = readFeed({ tweets: [fake], radar_context: [fake, reply, { ...rollout, url: 'https://x.com/other' }],
    fetched_at: new Date(now).toISOString() }, now);
  assert.equal(data.posts.length, 0);
  assert.deepEqual(data.recent.map(p => p.id), [reply.id, question.id]);
  assert.equal(currentDraft({ settings: defaults, cache: { posts: data.posts, okAt: now } }, now), null);
  const recent = mergeRecent(data.recent, [{ ...data.recent[0], fromPage: true, text: 'changed' }], now);
  assert.deepEqual(recent, data.recent);
  assert.equal(mergeRecent(recent, [], now + 8 * DAY).length, 0);
  const many = Array.from({ length: 28 }, (_, id) => ({ id: String(id), at: now - id * MINUTE, text: 'test' }));
  assert.deepEqual(mergeRecent([], many.reverse(), now).map(p => p.id), Array.from({ length: 20 }, (_, i) => String(i)));
});
