import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanHandle, validate, defaults } from '../extension/state.js';
import { checkImage, isXPage } from '../extension/web-share.js';

const now = Date.parse('2026-12-29T01:08:05Z');
const id = '2137714741552595054';
const post = { at: now - 60000, id, text: 'We will reset again tomorrow' };
const cache = { okAt: now, posts: [post] };
const settings = { ...defaults, webHandle: 'my_account' };
const state = { settings, cache };
const request = { handle: 'My_Account' };

test('web account is optional, accepts a single @, never a URL or arbitrary text', () => {
  assert.equal(cleanHandle(' @Share_User '), 'Share_User');
  assert.equal(validate({ webHandle: '@Share_User' }).webHandle, 'Share_User');
  for (const value of ['@@user', 'x.com/user', 'alias name', 'abcdefghijklmnop', '🐟', null, {}]) {
    assert.equal(cleanHandle(value), '');
  }
});

test('only a top-level active https://x.com tab can ask for the web attachment', () => {
  const page = { origin: 'https://x.com', url: 'https://x.com/home', frameId: 0, tab: { active: true } };
  assert.ok(isXPage(page));
  for (const change of [{ frameId: 2 }, { origin: 'https://x.com.example' },
    { url: 'https://x.com.attacker.test/' }, { tab: { active: false } }, { tab: null }]) {
    assert.ok(!isXPage({ ...page, ...change }));
  }
});

test('content script requires a sender account and matches an optional account lock', () => {
  assert.equal(checkImage(state, request, true, now).id, id);
  assert.match(checkImage(state, { handle: 'other' }, true, now).error, /账号/);
  assert.match(checkImage(state, {}, true, now).error, /账号/);
  assert.equal(checkImage({ settings: defaults, cache }, { handle: 'other' }, true, now).id, id);
  assert.equal(checkImage(state, {}, false, now).id, id);
});

test('expired, stale, superseded, completed and cancelled forecasts are not shared', () => {
  const draft = checkImage(state, request, true, now);
  for (const change of [{ id: '2137714741552595055' }, { end: draft.end + 1 }]) {
    assert.match(checkImage(state, { ...request, id, end: draft.end, ...change }, true, now).error, /变化/);
  }
  assert.ok(checkImage(state, request, true, draft.end).error);
  for (const change of [{ stale: true }, { error: 'offline' }, { posts: [] },
    { posts: [{ ...post, observedAt: now }] }, { posts: [{ ...post, text: 'No reset tomorrow.' }] }]) {
    assert.ok(checkImage({ settings, cache: { ...cache, ...change } }, request, true, now).error);
  }
});
