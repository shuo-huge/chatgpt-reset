import { DAY, HOUR, parseWindow, describeWindow, stamp, wallDate, zoneName } from './time.js';

export const labels = {
  scheduled: '重置预告', expired: '时间已过', observed: '已观测', done: '已宣布完成',
  rolling: '正在重置', cancelled: '取消或否认', banked: '重置卡',
  hint: '未确认', other: '无重置信息'
};

function scopeOf(text) {
  if (/\bcodex\b/i.test(text) && !/chat\s?gpt/i.test(text)) return '仅提及 Codex';
  if (/chat\s?gpt work/i.test(text)) return 'ChatGPT Work' + (/\bcodex\b/i.test(text) ? ' / Codex' : '');
  if (/\bpaid users\b/i.test(text)) return '付费用户';
  if (/\bplus\b/i.test(text)) return /\bpro\b/i.test(text) ? 'Plus / Pro' : 'Plus';
  if (/\bpro\b/i.test(text)) return 'Pro';
  return '';
}

// Interpret the post, never the quote, a third party's probability or the viewer's quota.
export function ruleAnalysis(post, inThread = false) {
  const text = post.text.replace(/https?:\/\/\S+/gi, '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
  const result = (kind, reason, window = null) => ({ kind, reason, window, scope: scopeOf(text) });
  const unrelated = () => result('other', '没有识别到额度重置消息。');
  if (!text || /^(?:RT|via) @/i.test(text)) return unrelated();

  const reset = /\bre-?set(?:s|t?ing)?\b|\b(?:refresh|restore|replenish)(?:ed|ing)? (?:the )?(?:usage|limits|quota)/i;
  const limits = /\b(?:usage|rate limits?|limits?|quota|codex|chatgpt|allowance|weekly|hourly|credits?)\b/i;
  const banked = /\bbanked (?:usage )?resets?\b|\breset (?:cards?|tokens?)\b|\b(?:redeem|save|use) (?:your |a |the )?resets?\b/i;
  const back = /\bback to 100\s*%/i.test(text);
  const implied = (inThread || post.related) && /\b(?:lands?|landing|done|propagated|going out|by midnight)\b/i.test(text);
  // A follow-up can describe propagation without repeating the word "reset".
  // Feed metadata supplies context, never a deadline or evidence of completion.
  const context = inThread || post.related || post.candidate || post.announced;
  const progress = /\b(?:will|should|expected to) (?:all |fully )?(?:be )?(?:fully )?propagat(?:e|ed) (?:by|before|within|in)\b/i.test(text);
  const rollout = progress && (context || reset.test(text) || limits.test(text) ||
    /\b(?:we(?:'re| are) going|here we go|last one for a (?:bit|while))\b/i.test(text)) &&
    !/\b(?:dns|domains?|servers?|software|cache|config(?:uration)?|deployment|records?|pricing|model updates?|features?)\b/i.test(text);
  if (!reset.test(text) && !implied && !back && !post.observedAt && !rollout) {
    if (post.announced || post.candidate) return result('hint', '可能与重置相关，原文缺少明确的重置安排。');
    return unrelated();
  }
  if (/\b(password|passcode|two.factor|factory|router|context window|computer|counter|api key|api (?:usage|rate) limits?|reset button|reset your (?:phone|device))\b/i.test(text)
      && !/\b(?:reset(?:ting)? (?:the )?(?:codex|chatgpt|usage limits)|global reset)\b/i.test(text)) return unrelated();
  if (/\b(?:servers?|databases?|caches?|leaderboards?|connections?|settings|contexts?|sessions?|timers?|streaks?)\b/i.test(text)
      && !/\b(?:usage|limits?|allowance|quota|global reset|banked reset)\b/i.test(text)) return unrelated();

  if (banked.test(text) && !/\b(?:global|automatic|hard) reset\b/i.test(text)) {
    return result('banked', '重置卡需自行使用，收到卡片不会自动刷新额度。');
  }
  if (/\b(?:resets? (?:automatically )?every (?:\d+|five|seven|week)|regular(?:ly)? (?:scheduled )?reset|(?:your|my) (?:weekly|hourly|next) reset|when (?:your|my) .{0,25}reset|(?:your|my) (?:usage |rate )?limits? resets? in)\b/i.test(text)) {
    return unrelated();
  }

  // Some posts confirm one reset before announcing the next one. Anchor only
  // the new clause so a previous time or "done" cannot consume the forecast.
  const followUp = text.match(/\b(?:tomorrow[, ]+(?:we|there|i|another)|(?:another|second|next|one more) (?:global )?reset\b|reset again (?:tomorrow|today))\b/i);
  const split = followUp && /\b(?:stuck|done|propagated|complete|landed|yesterday|already|have reset|just reset)\b/i.test(text.slice(0, followUp.index));
  const focus = split ? text.slice(followUp.index) : text;
  if (/\b(?:no (?:more |global |usage |new |another )?resets?|(?:won't|will not|not going to|not gonna|cannot|can't|not) (?:be )?(?:do a |a )?reset(?:ting)?|reset (?:is |was |has been )?(?:cancell?ed|called off)|cancel(?:ling|ed)? (?:the )?reset)\b/i.test(focus)) {
    return result('cancelled', '推文否认或取消了本轮重置。');
  }
  if (/\b(?:delayed|postponed|not yet|didn't|hasn't|not done|not (?:fully )?propagated|not happening|still waiting|got stuck)\b/i.test(focus)
      && !/\b(?:new time|instead|rescheduled|moved to)\b/i.test(focus)) {
    return result('rolling', '推文提到延迟或仍在处理，完成时间待确认。');
  }
  const question = /^(?:when|should|can|could|what if|how about|will|would|do|is)\b[^.!]*\?/i.test(focus) ||
    /\b(?:how about|maybe|might|perhaps|possibly|may (?:do|be|reset)|unless|could we|should (?:i|we)|would you|thinking about|considering|wish|joking|or (?:a )?reset|reset or|resets? for sale)\b/i.test(focus) ||
    /\b(?:if\b[^.!?]*\breset|reset(?:ting)?\b[^.!?]*\bif)\b/i.test(focus) ||
    /\breset\b[^.!?]{0,40}\?/i.test(focus);
  if (question) return result('hint', '这是提议、提问或有条件的表述，尚无明确承诺。');
  if (rollout && !split) {
    if (/\?|\b(?:if|not|never|unless)\b/i.test(focus)) return result('hint', '生效时间尚未确认。');
    const deadline = parseWindow(focus, post.at);
    if (deadline && deadline.end > post.at) {
      return { ...result('rolling', '本轮重置正在陆续生效。', deadline), rollout: true };
    }
    return result('hint', '提到了生效进度，未识别出明确的截止时间。');
  }

  const done = [
    /\b(?:we|i|they)(?:'ve| have| just| have just| already) reset\b/i,
    /\b(?:we|i) reset (?:the |your |all )?(?:usage|rate|limits?|quota|codex|chatgpt)\b/i,
    /\b(?:have|has|were|was) (?:just |been |now |already )*reset\b/i,
    /\b(?:limits?|quota) (?:are|is) (?:now )?reset(?: now)?[.!]?$/i,
    /\breset (?:is |has |has been |was )?(?:all |fully )?(?:done|completed?|landed|applied|live|propagated)\b/i,
    /\b(?:(?:all |fully )propagated|just reset)\b/i
  ].some(pattern => pattern.test(focus))
    || (/\b(?:done|completed|all set|landed|propagated)\b/i.test(focus) && (reset.test(focus) || implied)
      && !/\b(?:being|be|partially|mostly|almost|should|will)\s+(?:done|completed|propagated|landed)\b/i.test(focus));
  const forward = /\b(?:tomorrow|will|we'll|i'll|going to|gonna|coming|landing|lands|tonight|later today|in the next|expect|soon|scheduled|by eod|before midnight|moved to)\b/i.test(focus);
  const propagation = /\bwill (?:take .{0,35} to )?(?:propagate|show up|appear|reach)/i.test(focus);
  if ((done && (!forward || propagation)) || (back && limits.test(focus) && !forward)) {
    return result('done', 'Tibo 表示重置已完成，具体到账以用量页为准。');
  }
  if (!forward && /\b(?:yesterday|last (?:week|night|month|time)|ago|previous reset|since the reset|after the reset)\b/i.test(focus)) return unrelated();
  const window = parseWindow(focus, post.at);
  const committed = forward || split || /\b(?:global|automatic|full|usage|hard) reset\b|\breset (?:day|again|today|for all|at|in|by|on|before|around|tomorrow|tonight)\b/i.test(focus)
    || (window && /\breset(?:t?ing)?\b.{0,50}\b(?:at|by|before|within|around|in|between|from)\b/i.test(focus));
  if (window && (committed || (post.related && implied)) && !/\b(?:every day|each day|daily)\b/i.test(focus)) {
    return result('scheduled', '原文时间按发推日期换算。', window);
  }
  if (/\b(?:reset(?:t?ing) (?:the |your |all )?(?:usage|limits?|quota|codex|chatgpt|rate|now)|rolling out|propagating|mostly propagated|in progress|reset underway)\b/i.test(focus) && !forward) {
    return result('rolling', 'Tibo 表示重置正在进行，尚无完成时间。');
  }
  if (committed && (reset.test(focus) || split || implied)) {
    return result('scheduled', '已提到将重置，未识别出明确时间。');
  }
  if (back || inThread || limits.test(text) || post.related || /\bresets?\b/i.test(text)) {
    return result('hint', '提到了重置，但无法确认具体安排。');
  }
  return unrelated();
}

// The model can resolve implicit references, but cannot supply a clock,
// assert an observation or turn an ambiguous question into a forecast.
export function classify(post, inThread = false) {
  const local = ruleAnalysis(post, inThread);
  const ai = post.ai;
  if (!ai || post.observedAt || ['cancelled', 'banked'].includes(local.kind) || local.rollout) return local;
  const text = post.text.replace(/https?:\/\/\S+/gi, '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
  if (!text || /^(?:RT|via) @/i.test(text)) return local;
  const result = (kind, reason, window = null) => ({
    kind, reason, window, scope: local.scope, inferred: true,
    ...(kind === 'rolling' && window ? { rollout: true } : {})
  });
  const hint = () => result('hint', '语义判断依据不足，暂不生成预告。');
  if (ai.confidence !== 'high') {
    return local.kind === 'other' && ai.kind !== 'other' ? hint() : local;
  }
  if (ai.kind === 'other') return result('other', '未发现额度重置消息。');
  if (ai.kind === 'hint') return hint();
  if (ai.kind === local.kind && (local.window || !ai.time)) return local;
  if (/\?|\b(?:maybe|might|perhaps|if|unless|joking|would|could|hypothetical|rumou?r)\b/i.test(text)) {
    return local.kind === 'other' ? hint() : local;
  }
  if (ai.kind === 'cancelled') return result('cancelled', '原文可能否认或取消了本轮重置。');
  if (ai.kind === 'banked') return result('banked', '描述的是可主动使用的重置机会。');
  if (/\b(?:not|never|no|cannot|won't|can't|hasn't|don't|password|dns|api key|servers?|deployments?|features?|regular reset|every day|daily|yesterday|ago)\b/i.test(text)) {
    return local.kind === 'other' ? hint() : local;
  }
  if (ai.kind === 'done') return result('done', '推文可能表示本轮已完成，个人到账请查用量页。');
  if (ai.kind !== 'scheduled' && ai.kind !== 'rolling') return local;
  if (['rolling', 'done'].includes(local.kind) && ai.kind === 'scheduled') return local;
  // Parse the complete original so a partial quote cannot drop "tomorrow",
  // "by", a time zone, or a qualifier such as "around".
  const parsed = ai.time && text.includes(ai.time) ? parseWindow(text, post.at) : null;
  const window = parsed && ai.time.includes(parsed.token) && parsed.end <= post.at + 14 * DAY ? parsed : null;
  if (ai.kind === 'rolling') return result('rolling', '本轮可能正在生效，尚未确认完成。', window);
  return result('scheduled', '原文可能预告了重置，暂未核实具体时间。', window);
}

export function evaluate(post, now = Date.now(), inThread = false) {
  const analysis = classify(post, inThread);
  if (post.observedAt && !['banked', 'cancelled'].includes(analysis.kind)) {
    return { ...analysis, post, kind: 'observed', reason: '第三方已观测到重置，个人到账请查用量页。' };
  }
  if (analysis.kind === 'scheduled' || analysis.kind === 'rolling') {
    const expiry = analysis.window?.end ?? post.at + DAY;
    if (now >= expiry) {
      return { ...analysis, post, kind: 'expired', reason: '预告已过期，暂无完成确认。' };
    }
  }
  return { ...analysis, post };
}

export function summary(posts, now = Date.now()) {
  const byId = new Map(posts.map(p => [p.id, p]));
  const items = posts.map(p => {
    const parent = byId.get(p.parent);
    return evaluate(p, now, !!parent && ['scheduled', 'rolling'].includes(classify(parent).kind));
  }).filter(item => item.kind !== 'other').sort((a, b) => b.post.at - a.post.at);
  const main = items.find(item => !['hint', 'banked'].includes(item.kind));
  const last = items.find(item => ['observed', 'done'].includes(item.kind));
  // A tracker may attach a later observation to the original announcement.
  // Show it separately; never copy its timestamp onto the new X post.
  const observation = main?.rollout && items.filter(item => item.kind === 'observed' &&
    item.post.observedAt >= main.post.at && item.post.observedAt <= now &&
    item.post.observedAt <= main.window.end).sort((a, b) => b.post.observedAt - a.post.observedAt)[0];
  const active = main && ['scheduled', 'rolling'].includes(main.kind) ? main : null;
  const featured = active || (main?.rollout && now - main.post.at < DAY ? main : items[0]);
  return { items, main, active, featured, last, observation };
}

export function explanation(item, zone) {
  const { window, kind, post } = item;
  if (!window) return item.reason;
  const time = describeWindow(window, zone);
  const zoneHint = zoneName(window.end, zone);
  if (kind === 'observed') return time + '，' + stamp(post.observedAt, zone) + ' 已观测到重置。';
  if (item.rollout) {
    const prefix = kind === 'expired' ? '原预计' : '预计';
    return prefix + (window.mode === 'by' ? '在 ' + stamp(window.end, zone) + ' 前' : time) +
      '生效（' + zoneHint + '）。';
  }
  if (kind === 'expired') return time + '（' + zoneHint + '），暂无完成确认。';
  const extra = { day: '仅日期', eod: '按当天结束估算', around: '时间为估计值', by: '可能提前' }[window.mode];
  return time + '（' + zoneHint + '）' + (extra ? '，' + extra : '') + '。';
}

export function observedHistory(items, zone, now) {
  const times = new Set(items.filter(item => item.kind === 'observed')
    .map(item => item.post.observedAt).filter(t => t >= now - 30 * DAY && t <= now));
  const counts = Array(8).fill(0);
  for (const time of times) {
    const hour = wallDate(time, zone).getUTCHours();
    counts[Math.floor(hour / 3)]++;
  }
  return { counts, total: times.size };
}

export function updateNotice(before, after, now) {
  const { main, observation } = summary(after, now);
  if (observation && now - observation.post.observedAt < DAY &&
      !before.some(p => p.observedAt === observation.post.observedAt)) return observation;
  if (!main || main.kind === 'expired') return null;
  const eventTime = main.post.observedAt || main.post.at;
  if (now - eventTime > 24 * HOUR) return null;
  const old = summary(before, now).items.find(item => item.post.id === main.post.id);
  if (old?.kind === main.kind || (old?.kind === 'done' && main.kind === 'observed')) return null;
  return main;
}
