// Timestamps are milliseconds since epoch. A wall date stores local clock fields
// in UTC slots so calendar arithmetic never depends on the viewer's time zone.
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const PACIFIC = 'America/Los_Angeles';
const zones = {
  PT: PACIFIC, PST: 'Etc/GMT+8', PDT: 'Etc/GMT+7',
  ET: 'America/New_York', EST: 'Etc/GMT+5', EDT: 'Etc/GMT+4',
  UTC: 'UTC', GMT: 'UTC'
};
const formatters = new Map();

export function wallDate(time, zone) {
  if (typeof zone === 'number') return new Date(time + zone * MINUTE);
  if (!zone || zone === 'local') zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }));
  }
  const parts = formatters.get(zone).formatToParts(time);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
  return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second));
}

function instant(wall, zone) {
  if (typeof zone === 'number') return +wall - zone * MINUTE;
  // Try both offsets surrounding a DST change. Do not guess in a gap or fold.
  const candidates = new Set();
  for (const sample of [+wall - DAY, +wall + DAY]) {
    const t = +wall - (wallDate(sample, zone) - sample);
    if (+wallDate(t, zone) === +wall) candidates.add(t);
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

function pad(n) { return String(n).padStart(2, '0'); }

export function stamp(time, zone, part = 'both') {
  const d = wallDate(time, zone);
  const date = pad(d.getUTCMonth() + 1) + '/' + pad(d.getUTCDate());
  const clock = pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  if (part === 'date') return date;
  if (part === 'time') return clock;
  if (part === 'input') return d.getUTCFullYear() + '-' + date.replace('/', '-') + 'T' + clock;
  return date + ' ' + clock;
}

export function zoneName(time, zone) {
  const offset = Math.round((wallDate(time, zone) - time) / MINUTE);
  if (offset === 0) return 'UTC';
  return 'UTC' + (offset < 0 ? '−' : '+') + Math.floor(Math.abs(offset) / 60)
    + (offset % 60 ? ':' + pad(Math.abs(offset % 60)) : '');
}

export function countdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(pad).join(':');
}

const weekdays = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];

function anchorDay(text, date) {
  const day = new Date(date);
  day.setUTCHours(0, 0, 0, 0);
  const explicit = text.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? +(\d{1,2})(?:st|nd|rd|th)?\b(?:,? +(\d{4}))?/i);
  if (explicit) {
    const month = months.indexOf(explicit[1].slice(0, 3).toLowerCase());
    const year = Number(explicit[3]) || day.getUTCFullYear() + (month === 0 && day.getUTCMonth() === 11 ? 1 : 0);
    day.setUTCFullYear(year, month, Number(explicit[2]));
    if (day.getUTCMonth() !== month) return null;
    return { day, token: explicit[0] };
  }
  const relative = text.match(/\b(day after tomorrow|tomorrow|today|tonight|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);
  if (!relative) return { day, token: '' };
  const token = relative[0].toLowerCase();
  const weekday = weekdays.indexOf(token);
  const offset = weekday >= 0 ? (weekday - day.getUTCDay() + 7) % 7
    : token === 'tomorrow' ? 1 : token === 'day after tomorrow' ? 2 : 0;
  day.setUTCDate(day.getUTCDate() + offset);
  return { day, token: relative[0] };
}

function relativeWindow(text, at) {
  const single = text.match(/\b(?:in|within|over) (?:the )?next (hour|minute)\b/i);
  if (single) {
    const unit = /^hour/i.test(single[1]) ? HOUR : MINUTE;
    return { mode: 'by', start: at, end: at + unit, token: single[0], sourceZone: '相对发推时间' };
  }
  const match = text.match(/\b(in(?: the)?(?: next)?|within(?: the)?(?: next)?|over the next|in about|in around|in ~) *(an?|one|two|three|four|six|half|[\d.]+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:an? )?(minutes?|mins?|m|hours?|hrs?|h)\b/i);
  if (!match) return null;
  const [, prefix, value, upper, units] = match;
  const count = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, six: 6, half: 0.5 }[value.toLowerCase()] ?? Number(value);
  const unit = units.toLowerCase().startsWith('m') ? MINUTE : HOUR;
  const delta = (upper ? Number(upper) : count) * unit;
  if (!(delta > 0 && delta <= 14 * DAY) || !(count > 0 && count * unit <= delta)) return null;
  const mode = upper ? 'range' : /within|next/i.test(prefix) ? 'by' : /about|around|~/i.test(prefix) ? 'around' : 'at';
  return { mode, start: upper ? at + count * unit : at, end: at + delta, token: match[0], sourceZone: '相对发推时间' };
}

function clockParts(hour, minute = '0', suffix = '') {
  let h = Number(hour);
  const m = Number(minute);
  if (h > 23 || m > 59 || (suffix && (h < 1 || h > 12))) return null;
  if (suffix) h = h % 12 + (/p/i.test(suffix) ? 12 : 0);
  return [h, m];
}

export function parseWindow(text, at) {
  const relative = relativeWindow(text, at);
  if (relative) return relative;
  // An explicit but unsupported zone must not silently become Pacific time.
  if (/\b(?:CET|CEST|IST|CST|CDT|MST|MDT|BST|JST|KST|HKT|SGT|AEST|AEDT|CT|MT)\b/i.test(text)) return null;
  const z = text.match(/(?:\b|(?<=\d))(PDT|PST|PT|EDT|EST|ET|UTC|GMT|Pacific(?: Time)?|Eastern(?: Time)?)\b/i)?.[1].toUpperCase();
  let zone = zones[z] || (z?.startsWith('EASTERN') ? zones.ET : PACIFIC);
  const offset = text.match(/\b(?:UTC|GMT)\s*([+\-−])\s*(\d{1,2})(?::?(\d{2}))?\b/i);
  if (offset) {
    if (Number(offset[2]) > 14 || Number(offset[3]) > 59) return null;
    zone = (offset[1] === '+' ? 1 : -1) * (Number(offset[2]) * 60 + Number(offset[3] || 0));
    text = text.replace(offset[0], 'UTC');
  }
  const sourceZone = offset?.[0] || z || '默认美西时间';
  const date = anchorDay(text, wallDate(at, zone));
  if (!date) return null;
  const { day, token } = date;
  const onDay = (parts, addDays = 0) => {
    if (!parts) return null;
    const target = new Date(+day + addDays * DAY);
    target.setUTCHours(...parts);
    return instant(target, zone);
  };

  const range = text.match(/\b(?:between +|from +)?(\d{1,2})(?::(\d{2}))? *(am|pm)? *(?:and|to|[-–]) *(\d{1,2})(?::(\d{2}))? *(am|pm)\b/i);
  if (range) {
    const [, h1, m1, s1, h2, m2, s2] = range;
    const start = onDay(clockParts(h1, m1, s1 || s2));
    let end = onDay(clockParts(h2, m2, s2));
    if (start === null || end === null) return null;
    if (end < start && s1) end = onDay(clockParts(h2, m2, s2), 1);
    if (end <= start || end - start > 12 * HOUR) return null;
    return { mode: 'range', start, end, token: range[0], sourceZone };
  }

  const word = text.match(/\b(eod|end of (?:the )?day|midnight|noon)\b/i);
  const clock = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m|p\.?m)\b|\b(\d{1,2}):(\d{2})\b/i);
  const match = clock || word;
  if (!match) {
    if (!token) return null;
    const start = onDay([0, 0]);
    const end = onDay([0, 0], 1);
    if (start === null || end === null) return null;
    return { mode: 'day', start, end, token, sourceZone };
  }
  const before = text.slice(0, match.index);
  const due = /\b(by|before|no later than)\b[^.!?]{0,42}$/i.test(before);
  const approx = /\b(around|about|approximately|roughly)\b[^.!?]{0,32}$|~\s*$/i.test(before);
  const eod = !clock && /eod|end of/i.test(word[0]);
  const midnight = !clock && /midnight/i.test(word[0]);
  const next = eod || (midnight && (due || !token || /tonight/i.test(token)));
  const parts = clock ? clockParts(clock[1] || clock[4], clock[2] || clock[5], clock[3])
    : [/noon/i.test(word[0]) ? 12 : 0, 0];
  const end = onDay(parts, next ? 1 : 0);
  if (end === null) return null;
  const mode = eod ? 'eod' : due ? 'by' : approx ? 'around' : 'at';
  return { mode, start: at, end, token: match[0], sourceZone };
}

export function describeWindow(w, zone) {
  const end = stamp(w.end, zone);
  if (w.mode === 'range' || w.mode === 'day') {
    const same = stamp(w.start, zone, 'date') === stamp(w.end, zone, 'date');
    return stamp(w.start, zone) + ' – ' + (same ? stamp(w.end, zone, 'time') : end);
  }
  const prefix = { by: '最晚 ', at: '预计 ', around: '约 ', eod: '日末约 ' }[w.mode];
  return prefix + end;
}
