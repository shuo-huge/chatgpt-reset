import { DAY, MINUTE } from './time.js';
import { mergePosts } from './feed.js';
import { endpoint, infer, messageFor, ModelError, modelName } from './model-api.js';

export async function getProfile() {
  return (await chrome.storage.local.get('modelProfile')).modelProfile;
}

export async function savedKey(profile, base) {
  if (!profile?.hasKey) return '';
  const store = profile.remember ? chrome.storage.local : chrome.storage.session;
  const entry = (await store.get('modelCredential')).modelCredential;
  if (!entry?.key || entry.base !== endpoint(base).base || entry.revision !== profile.revision) {
    throw new ModelError('请重新输入 API Key。会话结束或接口地址变更后，原密钥不会自动填入。');
  }
  return entry.key;
}

// Settings are written only by the private extension page, never via a page message.
export async function saveProfile(config, remember) {
  const base = config.base.trim();
  const model = modelName(config.model);
  const binding = endpoint(base).base;
  const revision = crypto.randomUUID();
  const profile = { base, model, hasKey: !!config.key, remember: !!config.key && remember, revision, enabled: true };
  const modelCredential = { base: binding, revision, key: config.key };
  const { session, local } = chrome.storage;
  if (profile.remember) {
    await local.set({ modelProfile: profile, modelCredential });
    await session.remove('modelCredential');
  } else {
    if (config.key) await session.set({ modelCredential });
    else await session.remove('modelCredential');
    await local.set({ modelProfile: profile });
    await local.remove('modelCredential');
  }
}

export async function clearProfile() {
  await chrome.storage.local.remove(['modelProfile', 'modelCredential']);
  await chrome.storage.session.remove('modelCredential');
}

let pending;
export function abortModel() {
  pending?.abort();
}

async function analyze(profile, posts, context) {
  if (!profile?.enabled) throw new ModelError('请先在 AI 设置中启用模型。');
  pending = new AbortController();
  try {
    const key = await savedKey(profile, profile.base);
    const answers = await infer({ ...profile, key }, posts, context, pending.signal);
    const current = await getProfile();
    if (!current?.enabled || current.revision !== profile.revision || pending.signal.aborted) {
      throw new ModelError('设置已变更，已取消本次分析。');
    }
    return answers;
  } finally {
    pending = null;
  }
}

export async function manualAnalysis({ text, at }) {
  if (typeof text !== 'string' || !text.trim() || text.length > 5000 ||
      typeof at !== 'number' || !Number.isFinite(new Date(at).getTime())) return { error: '请检查原文和时间。' };
  try {
    const [ai] = await analyze(await getProfile(), [{ text, at }], []);
    return { ai };
  } catch (error) {
    return { error: messageFor(error) };
  }
}

function clearVerdicts(cache, now) {
  const clean = ({ ai, ...post }) => post;
  cache.posts = mergePosts([], cache.posts.map(clean), now);
  if (cache.recent) cache.recent = cache.recent.map(clean);
  delete cache.modelStatus;
}

// Called in the same single-writer queue as the feed. Fetch the most recent
// *unfiltered* texts, including updates without any explicit reset keyword.
export async function enrich(cache, retry = false, now = Date.now()) {
  const profile = await getProfile();
  if (cache.modelStatus && (!profile?.enabled || profile.revision !== cache.modelStatus.revision)) {
    clearVerdicts(cache, now);
  }
  if (!profile?.enabled) return;
  const status = cache.modelStatus ||= { revision: profile.revision };
  delete status.startedAt;
  if (!retry && status.retryAt > now) return;
  const recent = (cache.recent || cache.posts).filter(post =>
    now - post.at <= 2 * DAY && post.text.replace(/https?:\/\/\S+/gi, '').trim());
  // Older versions stored only text in the recent list. Those rows are not
  // verified as eligible for signals until a fresh page or feed supplies them.
  const targets = recent.filter(p => !p.contextOnly && !p.observedAt && (p.fromPage || 'related' in p))
    .slice(0, 6).filter(p => !p.ai);
  try {
    if (!targets.length) {
      await savedKey(profile, profile.base);
      status.error = '';
      status.retryAt = 0;
      return;
    }
    const context = recent.filter(p => p.at < targets[0].at && !targets.includes(p)).slice(0, 3);
    // Show the new timeline immediately, even on a slow relay. The worker
    // replaces this transient snapshot after inference or a local fallback.
    await chrome.storage.local.set({
      cache: { ...cache, modelStatus: { ...status, error: '', startedAt: Date.now() } }
    });
    const answers = await analyze(profile, targets, context);
    const map = new Map(targets.map((post, i) => [post.id, { ...post, ai: answers[i] }]));
    cache.recent = (cache.recent || cache.posts).map(p => map.get(p.id) || p);
    cache.posts = mergePosts(cache.posts, [...map.values()], now);
    Object.assign(status, { updatedAt: Date.now(), count: targets.length, error: '', retryAt: 0 });
  } catch (error) {
    const current = await getProfile();
    if (!current?.enabled || current.revision !== profile.revision) return clearVerdicts(cache, now);
    status.error = messageFor(error);
    status.retryAt = now + 10 * MINUTE;
  }
}
