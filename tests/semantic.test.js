import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endpoint, infer, listModels, messageFor, modelName, parseAnswers } from '../extension/model-api.js';
import { clearProfile, enrich, getProfile, manualAnalysis, savedKey, saveProfile } from '../extension/semantic.js';
import { classify, evaluate, ruleAnalysis, summary } from '../extension/analysis.js';
import { mergePosts, mergeRecent, normalizePost, postURL } from '../extension/feed.js';
import { candidate } from '../extension/autopost.js';
import { currentDraft } from '../extension/share.js';
import { makeImage } from '../extension/web-share.js';
import { HOUR, MINUTE } from '../extension/time.js';

const at = Date.parse('2026-12-30T01:37:03Z');
const now = at + MINUTE;
const config = { base: 'https://relay.example.com/team/v1', key: 'relay-test-credential', model: 'example/chat' };
const phrase = 'A little extra room for everyone in 2 hours.';
const post = { id: '2138086935554113935', text: phrase, at, related: false };
const answer = { kind: 'scheduled', confidence: 'high', evidence: 'extra room', time: 'in 2 hours', reason: '根据前文，可能将额外恢复可用额度。' };
const asJSON = (item = {}) => JSON.stringify({ results: [{ ...answer, index: 0, ...item }] });
const completion = (item = {}) => Response.json({ choices: [{ message: { content: asJSON(item) } }] });
const cacheOf = (...posts) => ({ okAt: now, recent: posts, posts: mergePosts([], posts, now) });

function setup(t, fetcher, permitted = true) {
  function storage() {
    const data = {};
    return {
      async get(key) { return structuredClone(key ? { [key]: data[key] } : data); },
      async set(update) { Object.assign(data, structuredClone(update)); },
      async remove(keys) { for (const key of [keys].flat()) delete data[key]; }
    };
  }
  const oldFetch = globalThis.fetch;
  globalThis.chrome = { storage: { local: storage(), session: storage() }, permissions: {
    async contains({ origins }) {
      assert.deepEqual(origins, ['https://relay.example.com/*']);
      return permitted;
    }
  } };
  globalThis.fetch = fetcher;
  t.after(() => { globalThis.fetch = oldFetch; delete globalThis.chrome; });
}

test('model addresses support custom relay paths, complete endpoints and HTTP loopback only', () => {
  assert.deepEqual(endpoint('https://relay.example.com/'), {
    base: 'https://relay.example.com/v1', origin: 'https://relay.example.com/*'
  });
  assert.equal(endpoint(config.base + '/chat/completions/').base, config.base);
  assert.equal(endpoint('http://localhost:8000/v1/').base, 'http://localhost:8000/v1');
  assert.equal(endpoint('http://127.0.0.1:11434').origin, 'http://127.0.0.1/*');
  for (const url of ['data:text/plain,x', 'http://relay.example.com', 'http://localhost.example.com',
    'https://*.example.com', 'https://%2a.example.com', 'https://user:secret@example.com/v1', 'https://api.x.com/',
    'https://example.com?key=secret', 'https://example.com/v1#test', 'file:///api']) {
    assert.throws(() => endpoint(url), url);
  }
  for (const model of ['', '<bad>', 'some\ntext']) assert.throws(() => modelName(model));
});

test('model client sends only text and dates, no page URL, account, cookie or key in prompt', async t => {
  let calls = 0;
  setup(t, async (url, options) => {
    calls++;
    assert.equal(options.headers.Authorization, 'Bearer ' + config.key);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    if (options.method === 'GET') {
      assert.equal(url, config.base + '/models');
      return Response.json({ data: [{ id: 'example/chat' }, { id: config.key }, { id: 'a' }, { id: 'a' }] });
    }
    assert.equal(url, config.base + '/chat/completions');
    assert.ok(!options.body.includes(config.key));
    const { model, messages, stream } = JSON.parse(options.body);
    assert.equal(model, config.model);
    assert.equal(stream, false);
    const date = new Date(at).toISOString();
    assert.deepEqual(JSON.parse(messages[1].content), {
      context: [{ text: 'We will reset soon', at: date }],
      targets: [{ index: 0, at: date, text: phrase }]
    });
    return completion();
  });
  assert.deepEqual(await listModels(config), ['a', 'example/chat']);
  const data = { ...post, text: phrase + ' https://t.co/private', webHandle: 'private', token: 'sensitive' };
  assert.deepEqual(await infer(config, [data], [{ ...post, text: 'We will reset soon' }]), [answer]);
  assert.equal(calls, 2);
});

test('the model cannot author a timestamp, observation, HTML or unverified quote', () => {
  for (const row of [{ kind: 'observed' }, { index: 3 }, { confidence: 0.9 }, { time: 'tomorrow at noon' },
    { evidence: 'fabricated' }, { reason: '<img src=x>' }, { reason: config.key }, { reason: 'https://example.com' }]) {
    assert.throws(() => parseAnswers(asJSON(row), [post], config.key));
  }
  assert.throws(() => parseAnswers(asJSON(), [post, post]));
  assert.throws(() => parseAnswers('oops', [post]));
  assert.deepEqual(parseAnswers(asJSON({ at: 0, observedAt: at, url: 'xx', window: { end: at } }), [post]), [answer]);
  const unknown = classify({ ...post, ai: { ...answer, time: '' } });
  assert.equal(unknown.window, null);
  const wrong = classify({ ...post, text: 'Yesterday at 2pm, more room at 9pm.', ai: { ...answer, time: '9pm' } });
  assert.equal(wrong.window, null);
});

test('AI can identify implicit announcements, but cannot trigger automatic publishing', () => {
  const local = { ...post, related: true };
  assert.equal(ruleAnalysis(local).kind, 'other');
  const assisted = { ...local, ai: answer };
  const active = classify(assisted);
  assert.equal(active.inferred, true);
  assert.equal(active.window.end, at + 2 * HOUR);
  assert.equal(evaluate(assisted, at + 3 * HOUR).kind, 'expired');
  const state = { cache: cacheOf(assisted), settings: { interval: 5 } };
  assert.match(currentDraft(state, now).text, /AI/);
  assert.ok(!currentDraft(state, now).text.includes(answer.reason));
  assert.equal(candidate(state, [], [assisted], { mode: 'once', since: at - 1 }, [], now), null);
  for (const confidence of ['medium', 'low']) {
    assert.equal(classify({ ...post, ai: { ...answer, confidence } }).kind, 'hint');
  }
});

test('semantic rollout keeps the deadline separate from a new reset, anchored to PST', () => {
  const progress = { ...post, text: 'Everyone should see it by 6pm PST.',
    ai: { ...answer, evidence: 'Everyone should see it', kind: 'rolling', time: 'by 6pm PST' } };
  const active = classify(progress);
  assert.equal(active.rollout, true);
  assert.equal(active.window.end, Date.parse('2026-12-30T02:00:00Z'));
  assert.equal(active.window.mode, 'by');
  assert.equal(currentDraft({ cache: cacheOf(progress), settings: { interval: 5 } }, now), null);
  assert.equal(evaluate({ ...progress, observedAt: now }, now).kind, 'observed');
  const direct = { ...progress, text: "OK. We're going, will be propagated by 6pm PST. Last one for a bit.",
    ai: { ...answer, kind: 'scheduled', time: 'by 6pm PST' } };
  assert.equal(evaluate(direct, now).kind, 'rolling');
});

test('cancelled resets, ambiguous questions and unrelated credentials are never promoted', () => {
  for (const text of ['No more resets in 2 hours.', 'Maybe in 2 hours?', 'If we had extra room in 2 hours.',
    'Change your password in 2 hours.', 'The DNS deployment is in 2 hours.']) {
    assert.ok(['hint', 'cancelled', 'other'].includes(classify({ ...post, text, ai: answer }).kind), text);
  }
  const incoming = normalizePost({ ...post, at: new Date(at).toISOString(), url: postURL(post.id), ai: answer }, now);
  assert.equal(incoming.ai, undefined);
});

test('opt-in, unfiltered input, context-only safety, per-text caching and restoring local decisions', async t => {
  let requests = 0;
  setup(t, async (url, init) => {
    requests++;
    const { cache } = await chrome.storage.local.get('cache');
    assert.equal(cache.recent[0].id, post.id);
    assert.ok(cache.modelStatus.startedAt);
    const msg = JSON.parse(JSON.parse(init.body).messages[1].content);
    assert.equal(msg.targets.length, 1);
    assert.equal(msg.context[0].text, 'We will reset again tomorrow');
    return completion();
  });
  const context = { ...post, id: '2137714741552595054', contextOnly: true, text: 'We will reset again tomorrow', at: at - HOUR };
  const cache = cacheOf(post, context);
  await enrich(cache, false, now);
  assert.equal(requests, 0);
  assert.equal(cache.posts.length, 0);
  await saveProfile(config, false);
  await enrich(cache, false, now);
  assert.equal(summary(cache.posts, now).active.post.id, post.id);
  assert.equal(cache.posts.length, 1);
  cache.recent = mergeRecent(cache.recent, [post, context], now);
  cache.posts = mergePosts(cache.posts, [post, context], now);
  await enrich(cache, false, now);
  assert.equal(requests, 1);
  assert.ok(!JSON.stringify(cache).includes(config.key));
  assert.equal(cache.posts[0].ai.kind, 'scheduled');
  const changed = { ...post, text: phrase + ' Enjoy.' };
  cache.recent = mergeRecent(cache.recent, [changed], now);
  cache.posts = mergePosts(cache.posts, [changed], now);
  await enrich(cache, false, now);
  assert.equal(requests, 2);
  await clearProfile();
  await enrich(cache, false, now);
  assert.equal(cache.posts.length, 0);
  assert.equal(cache.recent[0].ai, undefined);
  assert.equal(cache.modelStatus, undefined);
});

test('the relay may veto a misleading local match, and disabling it restores the rule immediately', async t => {
  setup(t, async () => completion({ kind: 'other', evidence: 'reset', time: '' }));
  await saveProfile(config, false);
  const source = { ...post, text: 'We will reset the leaderboard in 2 hours for the quota contest.' };
  const cache = cacheOf(source);
  assert.equal(summary(cache.posts, now).active.kind, 'scheduled');
  await enrich(cache, false, now);
  assert.equal(summary(cache.posts, now).active, null);
  await chrome.storage.local.set({ modelProfile: { ...await getProfile(), enabled: false } });
  await enrich(cache, false, now);
  assert.equal(summary(cache.posts, now).active.kind, 'scheduled');
  assert.equal(cache.posts[0].ai, undefined);
});

test('the screenshot renderer receives an AI label, never free-form model text or settings', async t => {
  setup(t, () => assert.fail('no remote calls during image generation'));
  const time = Date.now();
  const cache = { okAt: time, posts: [{ ...post, at: time - MINUTE, ai: answer }] };
  const state = { cache, settings: { interval: 5, webHandle: 'testaccount' } };
  assert.equal(currentDraft({ ...state, cache: { ...cache, modelStatus: { startedAt: time } } }, time), null);
  await chrome.storage.local.set({ ...state, modelProfile: config });
  chrome.storage.local.get = async keys => Object.fromEntries(keys.map(k => [k, state[k]]));
  let sent;
  chrome.runtime = {
    getContexts: async () => [{}],
    sendMessage: async msg => { sent = msg; return { png: 'data:image/png;base64,dGVzdA==' }; }
  };
  chrome.offscreen = { closeDocument: async () => {} };
  assert.ok((await makeImage({}, false)).png);
  assert.equal(sent.data.active.inferred, true);
  for (const value of [answer.reason, config.key, config.base, 'testaccount']) assert.ok(!JSON.stringify(sent).includes(value));
});

test('rejected model response cannot break monitoring or leak server error details, retries are limited', async t => {
  let count = 0;
  setup(t, async () => {
    count++;
    return new Response(config.key, { status: 429 });
  });
  await saveProfile(config, false);
  const cache = cacheOf({ ...post, text: 'We will reset in 2 hours.' });
  await enrich(cache, false, now);
  assert.equal(summary(cache.posts, now).active.kind, 'scheduled');
  assert.match(cache.modelStatus.error, /429/);
  assert.ok(!JSON.stringify(cache).includes(config.key));
  assert.equal(cache.error, undefined);
  await enrich(cache, false, now + MINUTE);
  assert.equal(count, 1);
  await enrich(cache, true, now + MINUTE);
  assert.equal(count, 2);
  assert.ok(!messageFor(new Error(config.key)).includes(config.key));
});

test('session credentials do not persist or travel to a different path or port', async t => {
  setup(t, async () => completion());
  await saveProfile(config, false);
  const profile = await getProfile();
  assert.ok(!JSON.stringify(await chrome.storage.local.get()).includes(config.key));
  assert.equal(await savedKey(profile, config.base), config.key);
  for (const url of ['https://relay.example.com/other', 'https://relay.example.com:8080/team/v1',
    'https://different.example.com/team/v1']) await assert.rejects(() => savedKey(profile, url));
  assert.deepEqual(await manualAnalysis(post), { ai: answer });
  await chrome.storage.session.remove('modelCredential');
  assert.match((await manualAnalysis(post)).error, /API Key/);
  await saveProfile(config, true);
  assert.equal(await savedKey(await getProfile(), config.base), config.key);
  assert.deepEqual(await chrome.storage.session.get(), {});
  await clearProfile();
  assert.deepEqual(await chrome.storage.local.get(), {});
});

test('revoked host permission and a mid-request configuration change are respected', async t => {
  let calls = 0;
  setup(t, async () => { calls++; return completion(); }, false);
  await saveProfile(config, false);
  assert.match((await manualAnalysis(post)).error, /权限/);
  assert.equal(calls, 0);
  chrome.permissions.contains = async () => true;
  globalThis.fetch = async () => {
    await clearProfile();
    return completion();
  };
  const cache = cacheOf(post);
  await enrich(cache, false, now);
  assert.equal(cache.modelStatus, undefined);
  assert.equal(cache.posts.length, 0);
});
