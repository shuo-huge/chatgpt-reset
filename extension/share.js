import { summary } from './analysis.js';
import { postURL } from './feed.js';
import { DAY, MINUTE, stamp, wallDate } from './time.js';
import { isStale } from './state.js';

const zone = 'Asia/Shanghai';
const when = time => {
  const day = wallDate(time, zone);
  return day.getUTCMonth() + 1 + '月' + day.getUTCDate() + '日 ' + stamp(time, zone, 'time');
};

function timing(w) {
  const end = when(w.end);
  switch (w.mode) {
    case 'day': return '可能在 ' + when(w.start) + ' 至 ' + end + ' 之间重置，具体时刻未公布。';
    case 'range': return '预计在 ' + when(w.start) + ' 至 ' + end + ' 之间重置。';
    case 'by': return '预计最晚于 ' + end + ' 重置，也可能提前。';
    case 'at': return '预计在 ' + end + ' 重置。';
    case 'around': return '预计在 ' + end + ' 左右重置。';
    case 'eod': return '按原帖的日末估算，预计在 ' + end + ' 前重置。';
    default: return '';
  }
}

// Assemble from known fields only. Tweet text, mentions and arbitrary links
// from the feed must never become outgoing copy.
export function draftFor(item, now = Date.now()) {
  if (item?.kind !== 'scheduled' || !item.window) return null;
  const { post, window: w } = item;
  if (!post || !/^\d{15,20}$/.test(post.id) || post.observedAt ||
      !(post.at <= now && w.end > now && w.end <= post.at + 14 * DAY)) return null;
  const time = timing(w);
  if (!time) return null;
  const subject = item.scope === '仅提及 Codex' ? 'Codex' :
    item.scope?.includes('ChatGPT Work') ? item.scope :
    /\bchat\s?gpt\b/i.test(post.text) ? (/\bcodex\b/i.test(post.text) ? 'ChatGPT / Codex' : 'ChatGPT') : '';
  const audience = ['Plus', 'Pro', 'Plus / Pro', '付费用户'].includes(item.scope) ? item.scope : '';
  const intro = [subject || 'ChatGPT / Codex', audience, '额度动态'].filter(Boolean).join(' ');
  const tz = w.sourceZone === '默认美西时间' ? '北京时间，按美西时间推算' : '北京时间';
  const text = [
    intro + '（' + tz + '）',
    (item.inferred ? 'AI 根据 Tibo 的推文推测，' : '据 Tibo 预告，') + time,
    '是否覆盖你的账号，请以用量页为准。',
    '原帖 ' + postURL(post.id),
    'Data: https://codex-reset.com/'
  ].join('\n');
  return { id: post.id, text, end: w.end, key: Math.floor(w.end / MINUTE) };
}

export function currentDraft(state, now = Date.now()) {
  if (state.cache.modelStatus?.startedAt > now - 20000) return null;
  const { active } = summary(state.cache.posts, now);
  if (isStale(state, now) && !(active?.post.fromPage && state.cache.pageAt > now - 5 * MINUTE)) return null;
  return draftFor(active, now);
}

export function intentURL(text) {
  const url = new URL('https://x.com/intent/tweet');
  url.searchParams.set('text', text);
  return url.href;
}
