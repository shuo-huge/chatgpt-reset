import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { evaluate } from '../extension/analysis.js';
import { draftFor, currentDraft, intentURL } from '../extension/share.js';
import { candidate, verifiedDraft, publishNew } from '../extension/autopost.js';
import { authorization, readCode, XError } from '../extension/x-api.js';
import { MINUTE, HOUR } from '../extension/time.js';
import { defaults } from '../extension/state.js';

const at = Date.parse('2026-12-29T00:58:05.000Z');
const now = at + MINUTE;
const id = '2137714741552595054';
const post = { id, at, text: 'We will reset again tomorrow', related: true };
const state = { settings: defaults, cache: { okAt: now, posts: [post] } };
const account = { userId: '42', sessionId: 'session', username: 'tester' };
const plan = { ...account, since: at - MINUTE, mode: 'once' };
const draft = currentDraft(state, now);
const build = text => draftFor(evaluate({ ...post, text }, now), now);

test('a day-only reply stays a date window, with an explicit time zone assumption', () => {
  assert.match(draft.text, /北京时间，按美西时间推算/);
  assert.match(draft.text, /12月29日 16:00 至 12月30日 16:00/);
  assert.match(draft.text, /具体时刻未公布/);
  assert.ok(draft.text.includes('https://x.com/thsottiaux/status/' + id));
  assert.ok(draft.text.includes('Data: https://codex-reset.com/'));
  const url = new URL(intentURL(draft.text));
  assert.equal(url.origin, 'https://x.com');
  assert.equal(url.pathname, '/intent/tweet');
  assert.equal(url.searchParams.get('text'), draft.text);
  assert.ok(!url.searchParams.has('in_reply_to'));
});
test('never forward arbitrary text, other mentions or external links', () => {
  const d = build('@someone We will reset Codex usage tomorrow by 4pm PST! https://bad.example @friend');
  assert.match(d.text, /^Codex 额度动态/);
  assert.match(d.text, /预计最晚于 12月30日 08:00/);
  assert.doesNotMatch(d.text, /ChatGPT|bad\.example|@/);
});
test('all supported forecasts stay short and preserve the level of precision', () => {
  for (const [time, expected] of [
    ['tomorrow at 4pm PST', '预计在 12月30日 08:00'],
    ['tomorrow around 4pm PST', '左右'],
    ['tomorrow between 5pm and 6pm PT', '12月30日 09:00 至 12月30日 10:00'],
    ['by EOD PT', '日末估算'],
    ['in the next hour', '预计最晚于 12月29日 09:58'],
    ['tomorrow', '具体时刻未公布']
  ]) {
    const d = build('We will reset usage limits for all paid users of ChatGPT Work and Codex ' + time);
    assert.ok(d.text.includes(expected), d.text);
    // Conservative count, even without shortening the two source URLs.
    assert.ok([...d.text].reduce((n, c) => n + (c.codePointAt(0) > 255 ? 2 : 1), 0) <= 280);
  }
});

for (const text of [
  'Should we reset tomorrow?', 'Banked reset tomorrow.', 'No reset tomorrow.',
  'We will reset soon.', 'The reset is done.', 'Reset today at 1pm PST.', 'A busy day.'
]) {
  test('no auto-generated public forecast for ' + text, () => assert.equal(build(text), null));
}

test('offline, stale and missing feeds cannot be broadcast as new information', () => {
  for (const edit of [{ error: 'offline' }, { stale: true }, { okAt: 0 }, { okAt: now - HOUR }]) {
    assert.equal(currentDraft({ ...state, cache: { ...state.cache, ...edit } }, now), null);
  }
  const page = { ...post, fromPage: true };
  const local = { settings: defaults, cache: { posts: [page], pageAt: now } };
  assert.ok(currentDraft(local, now));
  assert.equal(candidate(local, [], [page], plan, [], now), null);
});
test('auto-posting only applies to a new, unseen forecast after opt-in', () => {
  assert.deepEqual(candidate(state, [], [post], plan, [], now), draft);
  for (const p of [null, { mode: 'off' }, { ...plan, since: now }, { ...plan, mode: 'no' }]) {
    assert.equal(candidate(state, [], [post], p, [], now), null);
  }
  assert.equal(candidate(state, [post], [post], plan, [], now), null);
  assert.equal(candidate(state, [], [], plan, [], now), null);
  assert.equal(candidate(state, [], [post], plan, [], now + 3 * HOUR), null);
  assert.equal(candidate({ ...state, settings: { interval: 0 } }, [], [post], plan, [], now), null);
  assert.equal(candidate(state, [], [post], plan, [{ id, userId: '42' }], now), null);
  assert.equal(candidate(state, [], [post], plan, [{ key: draft.key, userId: '42' }], now), null);
  const cancel = { ...post, id: '2137714741552595055', text: 'No reset today.', at: now };
  const superseded = { ...state, cache: { ...state.cache, posts: [cancel, post] } };
  assert.equal(candidate(superseded, [], [post], plan, [], now), null);
});
test('source verification permits the X reply prefix, not changed text or time', () => {
  assert.deepEqual(verifiedDraft({ ...post, text: '@someone ' + post.text }, post, now), draft);
  for (const edit of [
    { id: '2137714741552595055' }, { at: at + HOUR }, { text: 'No reset tomorrow' },
    { text: 'Global reset in 3 hours' }, { text: null }
  ]) assert.equal(verifiedDraft({ ...post, ...edit }, post, now), null);
  const conditional = { ...post, text: 'We may reset tomorrow' };
  assert.equal(verifiedDraft(conditional, conditional, now), null);
});

test('OAuth uses S256, verifies callback origin, path and state, never exposes verifier to authorization URL', async () => {
  const redirect = 'https://example.chromiumapp.org/x';
  const flow = await authorization('client-id-for-test', redirect);
  const url = new URL(flow.url);
  assert.equal(url.origin, 'https://x.com');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const digest = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(flow.verifier));
  assert.equal(Buffer.from(digest).toString('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(url.searchParams.get('scope'), 'tweet.read tweet.write users.read offline.access');
  assert.ok(!flow.url.includes(flow.verifier));
  const good = redirect + '?state=' + flow.state + '&code=test';
  assert.equal(readCode(good, flow), 'test');
  for (const bad of ['', good.replace('example.', 'other.'), good.replace('/x?', '/no?'),
    good.replace(flow.state, 'old'), good + '&error=access_denied']) assert.throws(() => readCode(bad, flow), XError);
});

function fakeX(t, mode) {
  const time = Date.now();
  const testPost = { ...post, at: time - 2 * MINUTE };
  const store = {
    xPlan: { ...plan, mode: 'always', since: time - HOUR },
    xAccount: { ...account, clientId: 'fixture', access: 'fixture', refresh: 'refresh-fixture', expires: time }
  };
  const sent = [];
  const memory = {
    async get(keys) { return structuredClone(Object.fromEntries(keys.map(k => [k, store[k]]))); },
    async set(items) { Object.assign(store, structuredClone(items)); }
  };
  const oldChrome = globalThis.chrome;
  globalThis.chrome = { storage: { local: memory }, permissions: { async contains() { return true; } } };
  t.after(() => { globalThis.chrome = oldChrome; });
  const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_key, fn) => fn() } });
  t.after(() => { if (locks) Object.defineProperty(navigator, 'locks', locks); else delete navigator.locks; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'https://api.x.com');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/oauth2/token')) {
      assert.equal(options.body.get('grant_type'), 'refresh_token');
      return Response.json({ access_token: 'rotated', refresh_token: 'refreshed', expires_in: 7200 });
    }
    assert.equal(options.headers.Authorization, 'Bearer rotated');
    if (url.includes('/tweets/')) {
      if (mode === 'disable') store.xPlan = null;
      if (mode === 'changed-account') store.xAccount = { ...store.xAccount, sessionId: 'other' };
      return Response.json({
        data: { id, author_id: '1', created_at: new Date(testPost.at).toISOString(), text: testPost.text },
        includes: { users: [{ id: '1', username: mode === 'fake' ? 'other' : 'thsottiaux' }] }
      });
    }
    assert.equal(options.method, 'POST');
    assert.equal(store.xLog[0].status, 'pending');
    sent.push(JSON.parse(options.body));
    if (mode === 'lost-response') throw new TypeError('connection reset');
    return Response.json({ data: { id: '2137714741552595059' } }, { status: 201 });
  });
  const current = { settings: defaults, cache: { okAt: time, posts: [testPost] } };
  return { store, sent, run: () => publishNew(current, [], [testPost]) };
}

test('verified auto-post refreshes tokens and persists the receipt before the next poll', async t => {
  const { store, sent, run } = fakeX(t, 'success');
  await run();
  await run();
  assert.equal(sent.length, 1);
  assert.equal(store.xAccount.refresh, 'refreshed');
  assert.equal(store.xLog[0].status, 'sent');
  assert.equal(store.xLog[0].postId, '2137714741552595059');
  assert.deepEqual(Object.keys(sent[0]), ['text']);
  assert.ok(store.xPlan);
});
test('an unknown POST result stops automation and cannot be resent', async t => {
  const { store, sent, run } = fakeX(t, 'lost-response');
  const initial = store.xPlan;
  await run();
  assert.equal(store.xPlan, null);
  assert.equal(store.xLog[0].status, 'unknown');
  store.xPlan = initial;
  await run();
  assert.equal(sent.length, 1);
});
for (const event of ['fake', 'disable', 'changed-account']) {
  test('no write during source verification when ' + event, async t => {
    const { sent, run } = fakeX(t, event);
    await run();
    assert.equal(sent.length, 0);
  });
}
