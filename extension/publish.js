import { getState } from './state.js';
import { currentDraft, intentURL } from './share.js';
import { postURL } from './feed.js';
import { stamp } from './time.js';
import { apiPermission, connect, revoke, XError } from './x-api.js';
import { changePublisher } from './autopost.js';

const $ = id => document.getElementById(id);
const local = chrome.storage.local;
let busy = false;
let draft, account, active;

function message(text, error = false, target = 'feedback') {
  $(target).textContent = text;
  $(target).classList.toggle('error', error);
}

async function copy(value, target) {
  try {
    await navigator.clipboard.writeText(value);
    message('已复制。', false, target);
  } catch {
    message('复制失败，请选中文字手动复制。', true, target);
  }
}

function showDraft(state, log) {
  const next = currentDraft(state);
  if (draft?.id !== next?.id) message('', false, 'draft-feedback');
  draft = next;
  $('draft').textContent = draft?.text || '';
  $('empty').hidden = !!draft;
  $('draft-actions').hidden = $('source').hidden = !draft;
  if (!draft) {
    $('intent').removeAttribute('href');
    $('source').removeAttribute('href');
    $('empty').textContent = state.cache.error || state.cache.stale
      ? '数据源暂不可用，已暂停生成草稿。请在插件中刷新后重试。'
      : '暂无可以分享的新预告。同步到有效预告后，这里会显示中文草稿。';
    return;
  }
  $('source').href = postURL(draft.id);
  $('intent').href = intentURL(draft.text);
  const attempted = log.some(r => (r.id === draft.id || r.key === draft.key) &&
    ['sent', 'pending', 'unknown'].includes(r.status));
  $('manual-note').textContent = attempted
    ? '这条预告已尝试自动发布，请先核对 X 账号，避免重复发帖。'
    : '打开草稿后，可在 X 修改文案并确认发布。无需连接开发者应用。';
}

function showReceipt(record) {
  $('activity').hidden = !record;
  if (!record) return;
  const text = {
    sent: '发布成功。',
    pending: '已提交发帖请求，等待回执。若长时间未更新，请在 X 核实。',
    unknown: '请在 X 核实发布结果，未自动重发。',
    skipped: '已跳过。'
  };
  $('outcome').textContent = stamp(record.at, 'Asia/Shanghai') + ' · ' +
    (record.reason || text[record.status]);
  $('receipt').hidden = record.status !== 'sent';
  if (record.status === 'sent') $('receipt').href = 'https://x.com/i/status/' + record.postId;
}

async function render() {
  const [state, saved] = await Promise.all([getState(), local.get(['xAccount', 'xPlan', 'xLog'])]);
  account = saved.xAccount;
  const log = (saved.xLog || []).filter(r => r.userId === account?.userId);
  const plan = saved.xPlan;
  active = !!account && plan?.sessionId === account.sessionId && ['once', 'always'].includes(plan?.mode);
  const paused = !state.settings.interval;
  $('status').textContent = active ? (paused ? '已暂停' : plan.mode === 'once' ? '将发布下一条' : '自动发布中') : '自动发布已关闭';
  $('status').dataset.tone = active && !paused ? 'ok' : 'off';
  $('connect-form').hidden = !!account;
  $('connected').hidden = !account;
  $('connect').disabled = busy;
  if (account) {
    $('account').textContent = '@' + account.username;
    $('toggle').textContent = active ? '关闭自动发布' : '开启自动发布';
    $('toggle').classList.toggle('stop', active);
    $('paused').hidden = !paused;
    $('toggle').disabled = busy || (!active && paused);
    $('mode').disabled = active || busy;
    $('disconnect').disabled = busy;
    if (active) $('mode').value = plan.mode;
  }
  showDraft(state, log);
  showReceipt(log[0]);
}

$('redirect').value = chrome.identity.getRedirectURL('x');
$('copy-redirect').onclick = () => copy($('redirect').value, 'feedback');
$('copy-text').onclick = () => {
  if (draft && draft.end > Date.now()) copy(draft.text, 'draft-feedback');
  else render();
};
$('intent').addEventListener('click', e => {
  if (!draft || draft.end <= Date.now()) {
    e.preventDefault();
    render();
  }
});

async function run(action) {
  if (busy) return;
  busy = true;
  $('connect').disabled = $('toggle').disabled = $('disconnect').disabled = true;
  try {
    await action();
  } catch (error) {
    message(error instanceof XError ? error.message : '操作未完成，请检查网络或应用设置。', true);
  } finally {
    busy = false;
    await render();
  }
}

$('connect-form').onsubmit = event => {
  event.preventDefault();
  run(async () => {
    const clientId = $('client-id').value.trim();
    if (!await chrome.permissions.request(apiPermission)) throw new XError('未授予 X API 访问权限。');
    message('请在 X 窗口中核对账号并完成授权。');
    const next = await connect(clientId);
    await changePublisher(async () => {
      if ((await local.get('xAccount')).xAccount) throw new XError('其他标签页已连接账号，请核对。');
      await local.set({ xAccount: next, xPlan: null });
    });
    $('client-id').value = '';
    message('已连接 @' + next.username + '。开启自动发布后，只会处理新预告。');
  });
};

$('toggle').onclick = () => run(async () => {
  const expected = account?.sessionId;
  const enable = !active;
  const mode = $('mode').value;
  await changePublisher(async () => {
    const { xAccount } = await local.get('xAccount');
    if (!xAccount || xAccount.sessionId !== expected) throw new XError('当前账号已变更，请重新核对。');
    if (enable && !await chrome.permissions.contains(apiPermission)) throw new XError('请先断开账号并重新连接。');
    await local.set({ xPlan: enable ? {
      sessionId: expected, userId: xAccount.userId, mode, since: Date.now()
    } : null });
  });
  message(enable ? '已开启。不会补发当前或历史预告。' : '自动发布已关闭。');
});

$('disconnect').onclick = () => run(async () => {
  const expected = account?.sessionId;
  const previous = await changePublisher(async () => {
    const { xAccount } = await local.get('xAccount');
    if (!xAccount || xAccount.sessionId !== expected) throw new XError('账号状态已变更。');
    await local.remove(['xPlan', 'xAccount']);
    return xAccount;
  });
  message('已停止自动发布，正在撤销 X 授权。');
  try {
    await revoke(previous);
    message('已解除 X 授权并清除本机令牌。');
  } catch {
    message('已清除本机令牌。网络撤销未确认，请在 X 账号的已连接应用中核实。', true);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some(key => ['settings', 'cache', 'xAccount', 'xPlan', 'xLog'].includes(key))) {
    render();
  }
});
await render();
setInterval(render, 15_000);
