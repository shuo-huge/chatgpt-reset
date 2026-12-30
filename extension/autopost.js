import { evaluate, summary } from './analysis.js';
import { draftFor } from './share.js';
import { MINUTE, HOUR } from './time.js';
import { apiPermission, originalPost, renew, createPost, XError } from './x-api.js';

// Settings live in a separate tab, so an opt-out can arrive while the service
// worker is checking a source. Serialize local mutations, never the network.
export const changePublisher = fn => navigator.locks.request('x-publisher', fn);

export function candidate(state, previous, incoming, plan, log, now) {
  if (!state.settings.interval || !state.cache.okAt || state.cache.stale || state.cache.error ||
      !['once', 'always'].includes(plan?.mode) || !(plan.since > 0)) return null;
  const { active } = summary(state.cache.posts, now);
  // A semantic inference is never sufficient authority for an automatic post.
  if (active?.inferred) return null;
  const draft = draftFor(active, now);
  if (!draft) return null;
  const { post } = active;
  if (post.fromPage || !incoming.some(p => p.id === post.id && !p.fromPage) ||
      previous.some(p => p.id === post.id && !p.fromPage) ||
      post.at <= plan.since || now - post.at > 2 * HOUR || draft.end <= now + MINUTE) return null;
  if (!post.related && !/\b(?:chatgpt|codex|usage|rate limits?|quota)\b/i.test(post.text)) return null;
  if (log.some(r => r.userId === plan.userId && (r.id === draft.id || r.key === draft.key))) return null;
  return draft;
}

export function verifiedDraft(original, expected, now) {
  if (original.id !== expected.id || typeof original.text !== 'string' ||
      !Number.isFinite(original.at) || Math.abs(original.at - expected.at) > 1000) return null;
  const normalize = text => text.replace(/^(?:@\w+\s+)+/i, '').replace(/https?:\/\/\S+/gi, '')
    .replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
  const text = normalize(original.text);
  if (text !== normalize(expected.text) || !/\breset(?:s|t?ing)?\b/i.test(text) ||
      /\?|(?:\b(?:no|not|never|if|may|might|could|would|unlikely|rumou?r|cancelled|canceled|banked|joke|hopefully)\b)|n['’]t\b/i.test(text)) return null;
  const draft = draftFor(evaluate({ ...original, text }, now), now);
  if (!draft || draft.end <= now + MINUTE) return null;
  return draft;
}

function matches(account, plan) {
  return !!plan?.sessionId && account?.sessionId === plan.sessionId && account.userId === plan.userId;
}

export async function publishNew(state, previous, incoming) {
  const storage = chrome.storage.local;
  const { xPlan: plan, xLog: log = [], xAccount } = await storage.get(['xPlan', 'xLog', 'xAccount']);
  if (!matches(xAccount, plan)) return;
  const draft = candidate(state, previous, incoming, plan, log, Date.now());
  if (!draft) return;
  const expected = incoming.find(p => p.id === draft.id);
  let account = xAccount;
  const record = { id: draft.id, key: draft.key, userId: account.userId, at: Date.now(), status: 'checking' };
  const stillEnabled = async () => {
    const current = await storage.get(['xAccount', 'xPlan']);
    return matches(current.xAccount, plan) && current.xPlan?.sessionId === plan.sessionId &&
      current.xPlan.since === plan.since && current.xPlan.mode === plan.mode;
  };

  try {
    if (!await chrome.permissions.contains(apiPermission)) throw new XError('X API 权限已关闭，请重新连接。');
    if (account.expires < Date.now() + MINUTE) {
      account = await renew(account);
      const saved = await changePublisher(async () => {
        if (!matches((await storage.get(['xAccount'])).xAccount, plan)) return false;
        await storage.set({ xAccount: account });
        return stillEnabled();
      });
      if (!saved) return;
    }
    const source = await originalPost(account, draft.id);
    const checked = verifiedDraft(source, expected, Date.now());
    if (!checked || checked.text !== draft.text) throw new XError('原帖或预告时间无法核实，未发布。');
    const reserved = await changePublisher(async () => {
      if (!await stillEnabled() || checked.end <= Date.now() + MINUTE) return false;
      // Reserve before the POST. If the worker stops or a network response is
      // lost, the next poll must not send a second copy.
      record.status = 'pending';
      const changes = { xLog: [record, ...log].slice(0, 60) };
      if (plan.mode === 'once') changes.xPlan = null;
      await storage.set(changes);
      return true;
    });
    if (!reserved) return;
    record.postId = await createPost(account, checked);
    record.status = 'sent';
  } catch (err) {
    const submitted = record.status === 'pending';
    record.status = submitted ? 'unknown' : 'skipped';
    record.reason = err instanceof XError ? err.message :
      submitted ? '发布结果不明，请在 X 核实。不会自动重发。' : '无法核实原帖或授权，未发布。';
    return changePublisher(async () => {
      if (!submitted && !await stillEnabled()) return;
      const changes = { xLog: [record, ...log].slice(0, 60) };
      if (await stillEnabled()) changes.xPlan = null;
      await storage.set(changes);
      return record;
    });
  }
  await storage.set({ xLog: [record, ...log].slice(0, 60) });
  return record;
}
