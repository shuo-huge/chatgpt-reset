import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, summary, updateNotice, observedHistory } from '../extension/analysis.js';
import { countdown, describeWindow, parseWindow, stamp, zoneName, DAY, MINUTE, HOUR } from '../extension/time.js';

const at = Date.parse('2026-12-25T22:49:48Z');
const post = (text, id = '10', time = at) => ({ text, id, at: time });
const analyze = (text, when = at) => evaluate(post(text, '10', when), when);

test('local history counts only distinct, recent observations in the selected time zone', () => {
  const entries = [at, at, at - DAY, at - 4 * HOUR, at - 31 * DAY].map(observedAt => ({ kind: 'observed', post: { observedAt } }));
  entries.push({ kind: 'done', post: { at } });
  assert.deepEqual(observedHistory(entries, 'UTC', at), { counts: [0, 0, 0, 0, 0, 0, 1, 2], total: 3 });
  assert.deepEqual(observedHistory(entries, 'Asia/Shanghai', at), { counts: [1, 0, 2, 0, 0, 0, 0, 0], total: 3 });
});

for (const [input, kind, expected] of [
  ['A global reset by 4pm PST', 'by', '2026-12-26T00:00Z'],
  ['Reset lands before 1pm PST today.', 'by', '2026-12-25T21:00Z'],
  ['Resetting usage limits tomorrow by 4:45 p.m. Pacific Time', 'by', '2026-12-27T00:45Z'],
  ['Tomorrow, we reset again. By EOD PT.', 'eod', '2026-12-27T08:00Z'],
  ['Reset by midnight tonight.', 'by', '2026-12-26T08:00Z'],
  ['Full reset tomorrow at noon PT', 'at', '2026-12-26T20:00Z'],
  ['A reset in the next hour', 'by', '2026-12-25T23:49:48Z'],
  ['Reset within the next 45 minutes', 'by', '2026-12-25T23:34:48Z'],
  ['Reset in ~30 minutes', 'around', '2026-12-25T23:19:48Z'],
  ['Reset tomorrow by 4pm UTC+8', 'by', '2026-12-27T08:00Z'],
  ['Reset by 4pm GMT-03:30', 'by', '2026-12-25T19:30Z'],
  ['We will reset in 90 mins.', 'at', '2026-12-26T00:19:48Z'],
  ['The next reset is in half an hour', 'at', '2026-12-25T23:19:48Z'],
  ['Global reset in about 2 hours', 'around', '2026-12-26T00:49:48Z'],
  ['A global reset tomorrow around 4pm PT.', 'around', '2026-12-27T00:00Z'],
  ['We’ll reset on Monday at 4:15pm ET', 'at', '2026-12-28T21:15Z'],
  ['Reset will land on January 2nd at 00:30 UTC', 'at', '2027-01-02T00:30Z'],
  ['Global reset by Dec 27, 2026 11:58 PM PST', 'by', '2026-12-28T07:58Z'],
  ['Reset on Sunday at 12am UTC', 'at', '2026-12-27T00:00Z'],
  ["Reset tomorrow", 'day', '2026-12-27T08:00Z'],
]) {
  test('time | ' + input, () => {
    const w = parseWindow(input, at);
    assert.equal(w?.mode, kind);
    assert.equal(w.end, Date.parse(expected));
  });
}

test('Pacific calendar days across midnight UTC stay relative to the original tweet', () => {
  const result = analyze('First reset done. Tomorrow there is another one. Lands by 4pm PST.', Date.parse('2026-12-27T01:21:52Z'));
  assert.equal(result.kind, 'scheduled');
  assert.equal(describeWindow(result.window, 'Asia/Shanghai'), '最晚 12/28 08:00');
});
test('PT uses DST, explicit abbreviations keep their stated offset', () => {
  const july = Date.parse('2026-07-04T14:00Z');
  const summer = parseWindow('Reset at 4pm PT', july);
  assert.equal(summer.end, Date.parse('2026-07-04T23:00Z'));
  assert.equal(parseWindow('4pm PDT', july).end, summer.end);
  assert.equal(parseWindow('4pm PST', july).end, summer.end + HOUR);
  assert.equal(parseWindow('4pm', july).end, summer.end);
  assert.equal(zoneName(july, 'America/Los_Angeles'), 'UTC−7');
  assert.equal(zoneName(july, 'Asia/Kathmandu'), 'UTC+5:45');
  assert.equal(zoneName(july, 'UTC'), 'UTC');
});
test('do not assert a timestamp in a DST gap or fold or for invalid clocks', () => {
  assert.equal(parseWindow('tomorrow 2:30am PT', Date.parse('2026-03-07T18:00Z')), null);
  assert.equal(parseWindow('tomorrow 1:30am PT', Date.parse('2026-10-31T18:00Z')), null);
  assert.equal(parseWindow('25:61 UTC', at), null);
  assert.equal(parseWindow('4pm CST', at), null);
  assert.equal(parseWindow('February 30 at noon', at), null);
  assert.equal(parseWindow('in 5 hours', at).end, at + 5 * HOUR);
  assert.equal(parseWindow('in a few hours', at), null);
});
test('relative and absolute ranges do not turn into a single deadline', () => {
  assert.equal(describeWindow(parseWindow('today between 5 and 7pm PT', at), 'UTC'), '12/26 01:00 – 03:00');
  assert.equal(describeWindow(parseWindow('in 10-15 minutes', at), 'UTC'), '12/25 22:59 – 23:04');
  assert.equal(describeWindow(parseWindow('tomorrow', at), 'Asia/Shanghai'), '12/26 16:00 – 12/27 16:00');
  assert.equal(stamp(at,'UTC','input'), '2026-12-25T22:49');
  assert.equal(countdown(90061000), '25:01:01');
  assert.equal(countdown(-1), '00:00:00');
});

for (const [expected, examples] of Object.entries({
  scheduled: [
    'We’ll reset usage limits for everyone by 8pm PT.',
    'Expect a reset within the next hour.',
    'Second reset landing tomorrow by 4pm PST.',
    'We are resetting usage at 6pm PDT.',
    'Tomorrow we reset.',
    'We will reset usage limits soon.',
    'The reset will be done by tonight.',
    'We have reset today. Another reset tomorrow at 1pm PT.',
  ],
  done: [
    'We have reset the usage limits for ChatGPT.',
    'Codex usage limits have been reset.',
    'Resets all propagated.',
    'The reset is done.',
    'I have reset usage. It will take 10 minutes to propagate.',
    'Your weekly limits should be back to 100%.'
  ],
  rolling: [
    'We are resetting usage limits.',
    'We are reseting usage for all paid users of Codex and ChatGPT Work.',
    'Reset is not done yet.',
    'The reset has been delayed.',
  ],
  other: [
    'You can reset your password tomorrow.',
    'New sounds for my reset button.',
    'Your weekly reset is in three days.',
    'My usage limits reset in 2 hours.',
    'We will reset the server tomorrow at noon PT.',
    'Reset your context in an hour.',
    'The rate limit resets every 5 hours.',
    'RT @notTibo: full reset tomorrow!',
    'We raised usage limits by 50%.',
    'Yesterday we announced a new reset for subscribers.',
    'Reset your API key by 4pm today.',
    'Done.',
  ],
  hint: [
    'Should we reset usage limits by 5pm?',
    'How about I reset every single day.',
    'If we reach 10M, I will reset tomorrow.',
    'We will reset tomorrow if demand stays low.',
    'Maybe a global reset tomorrow.',
    'We might reset at 10pm.',
    'We may reset tomorrow at 9pm.',
    'Back to 100%.',
  ],
  banked: [
    'A banked reset is online.',
    'We will add a reset card tomorrow by noon.',
    'We have added a banked reset to every account.',
    'Redeem your reset now.',
  ],
  cancelled: [
    'No reset today.', "We won't reset tomorrow.", 'Reset cancelled.', 'We will not reset today.',
  ],
})) {
  for (const input of examples) test('classify | ' + input, () => assert.equal(analyze(input).kind, expected));
}

test('no claim of completion after time elapses and no rolling a past time into tomorrow', () => {
  assert.equal(analyze('Reset by 1pm PST').kind, 'expired');
  assert.equal(evaluate(post('Global reset tomorrow'), at + 4 * DAY).kind, 'expired');
  assert.equal(evaluate(post('We will reset soon.'), at + DAY).kind, 'expired');
});
test('accept a contextual reply but not a standalone "Done"', () => {
  const first = post('Global reset tomorrow at noon');
  const reply = { ...post('Done.', '11', at + HOUR), parent: first.id };
  assert.equal(summary([reply], at + HOUR).items.length, 0);
  assert.equal(summary([first, reply], at + HOUR).main.kind, 'done');
});
test('hints and banked resets leave a forecast intact, cancellation and observation supersede it', () => {
  const first = post('Global reset tomorrow by 4pm PT');
  const second = post('A banked reset is available.', '11', at + MINUTE);
  const third = post('Maybe a reset?', '12', at + 2 * MINUTE);
  const fourth = post('No reset today.', '13', at + 3 * MINUTE);
  const now = at + 4 * MINUTE;
  const before = [first, second, third];
  assert.equal(summary(before, now).active.post.id, first.id);
  assert.equal(summary([...before, fourth], now).active, null);
  const observed = [{ ...first, observedAt: now }, second];
  assert.equal(summary(observed, now).main.kind, 'observed');
  assert.equal(summary(observed, now).active, null);
  assert.equal(updateNotice(before, observed, now).kind, 'observed');
  assert.equal(updateNotice(before, before, now), null);
  assert.equal(updateNotice([], [first], now).kind, 'scheduled');
  assert.equal(updateNotice([], [second], now), null);
  assert.equal(updateNotice([], [third], now), null);
  assert.equal(updateNotice([], [post('Reset is done')], now + DAY), null);
});
