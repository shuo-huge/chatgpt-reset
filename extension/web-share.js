import { cleanHandle, getState } from './state.js';
import { currentDraft } from './share.js';
import { summary } from './analysis.js';

const imagePage = 'popup.html?image';

// Only the top-level X content script may request a web attachment. It must
// never have access to the settings/refresh/page commands or OAuth storage.
export function isXPage(sender) {
  return sender.frameId === 0 && sender.tab?.active === true &&
    sender.origin === 'https://x.com' && sender.url?.startsWith('https://x.com/');
}

export function checkImage(state, request, fromX, now = Date.now()) {
  const draft = currentDraft(state, now);
  if (!draft) return { error: '暂无有效预告，请先打开插件检查更新' };
  if (request.id && (draft.id !== request.id || draft.end !== request.end)) {
    return { error: '预告已变化，请重新核对' };
  }
  if (fromX) {
    const handle = cleanHandle(request.handle);
    if (!handle) return { error: '未识别到当前 X 账号' };
    if (state.settings.webHandle && state.settings.webHandle.toLowerCase() !== handle.toLowerCase()) {
      return { error: '当前账号与插件指定的发图账号不符' };
    }
  }
  return draft;
}

// Runs in the worker's existing single-writer queue. The offscreen document
// receives one public announcement, never the account, other posts or tokens.
export async function makeImage(request, fromX) {
  const state = await getState();
  const draft = checkImage(state, request, fromX);
  if (draft.error) return draft;
  const { settings, cache } = state;
  // Preserve the interpretation of replies that depend on the parent post.
  const { active } = summary(cache.posts);
  if (active?.post.id !== draft.id) return { error: '预告已失效' };
  // No provider-generated explanation or quotation belongs in a public image.
  const { ai, ...post } = active.post;
  const data = {
    active: { ...active, post },
    settings: { zone: settings.zone, interval: settings.interval },
    cache: { okAt: cache.okAt, fetchedAt: cache.fetchedAt, posts: [post] }
  };
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (!contexts.length) {
    await chrome.offscreen.createDocument({
      url: imagePage, reasons: ['BLOBS'],
      justification: '应用户的分享请求，将插件中的公开重置预告在本地渲染为 PNG 图片。'
    });
  }
  try {
    const result = await chrome.runtime.sendMessage({ type: 'render-image', data });
    if (!result?.png?.startsWith('data:image/png;base64,')) {
      return { error: '生成截图失败，请重新加载插件' };
    }
    if (Date.now() >= draft.end) return { error: '预告已过期' };
    return { png: result.png, id: draft.id, end: draft.end };
  } finally {
    await chrome.offscreen.closeDocument();
  }
}
