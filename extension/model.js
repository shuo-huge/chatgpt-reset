import { endpoint, modelName, infer, listModels, messageFor, ModelError } from './model-api.js';
import { clearProfile, getProfile, saveProfile, savedKey } from './semantic.js';
import { labels } from './analysis.js';
import { describeWindow, parseWindow, stamp } from './time.js';

const $ = id => document.getElementById(id);
const sample = { text: $('sample').textContent, at: Date.parse('2026-12-30T01:37:03Z') };
const reference = ['result-label', 'result-time', 'result'].map(id => [id, $(id).textContent]);
let profile;
const granted = new Set();

function feedback(text, error = false) {
  $('feedback').textContent = text;
  $('feedback').classList.toggle('error', error);
}

async function drawActivity() {
  const { cache, modelProfile } = await chrome.storage.local.get(['cache', 'modelProfile']);
  const enabled = modelProfile?.enabled;
  const status = enabled && cache?.modelStatus?.revision === modelProfile.revision ? cache.modelStatus : null;
  $('status').textContent = !enabled ? '仅本地规则' : status?.error ? 'AI 暂不可用' : 'AI 已启用';
  $('status').dataset.tone = !enabled ? 'off' : status?.error ? 'warn' : 'ok';
  $('activity').classList.toggle('error', !!status?.error);
  $('activity').textContent = !enabled ? 'AI 已关闭，当前使用本地规则。' :
    status?.startedAt > Date.now() - 20000 ? '正在分析最近的推文…' :
    status?.error ? status.error + ' 新推文暂用本地规则。' :
    status?.updatedAt ? '上次分析 ' + stamp(status.updatedAt, 'local') + ' · ' + status.count + ' 条推文' :
    status ? '等待新的公开推文。' : '正在检查最近的推文…';
  $('retry').hidden = !status?.error;
  $('disable').hidden = !enabled;
  document.querySelector('.manage').hidden = !modelProfile && !granted.size;
}

function sameAddress(base) {
  try { return profile && endpoint(base).base === endpoint(profile.base).base; }
  catch { return false; }
}

async function load() {
  profile = await getProfile();
  $('base').value = profile?.base || '';
  $('model').value = profile?.model || '';
  $('remember').checked = profile?.remember || false;
  $('key').value = '';
  $('key').placeholder = '无需鉴权时可留空';
  if (profile?.hasKey) {
    try {
      await savedKey(profile, profile.base);
      $('key').placeholder = '已配置，留空沿用原密钥';
    } catch { $('key').placeholder = '会话已结束，请重新输入密钥'; }
  }
  await drawActivity();
}

function resetExample() {
  for (const [id, text] of reference) $(id).textContent = text;
  $('result-label').dataset.kind = 'rolling';
  feedback('');
}

for (const id of ['base', 'key', 'model']) $(id).addEventListener('input', resetExample);
$('base').addEventListener('input', () => {
  $('key').value = '';
  $('key').placeholder = profile?.hasKey && sameAddress($('base').value) ?
    '留空沿用原密钥' : '地址已变化，请按需输入密钥';
  $('models').replaceChildren();
});

// Called directly by a click so Chrome can grant the single selected host.
async function readConfig(needModel) {
  const base = $('base').value.trim();
  const { origin } = endpoint(base);
  const model = needModel ? modelName($('model').value) : '';
  let key = $('key').value.trim();
  if (/[\s\u0000-\u001f\u007f-\uffff]/u.test(key)) throw new ModelError('请检查 API Key 的格式。');
  if (!await chrome.permissions.request({ origins: [origin] })) {
    throw new ModelError('未授予该站点的访问权限。');
  }
  granted.add(origin);
  document.querySelector('.manage').hidden = false;
  if (!key && sameAddress(base)) key = await savedKey(profile, base);
  return { base, key, model };
}

async function revoke(keep) {
  if (profile) granted.add(endpoint(profile.base).origin);
  for (const origin of granted) {
    if (origin === keep) continue;
    // Required permissions and permissions unrelated to the model are untouched.
    await chrome.permissions.remove({ origins: [origin] }).catch(() => {});
    granted.delete(origin);
  }
}

async function sync() {
  const response = await chrome.runtime.sendMessage({ type: 'model-sync' });
  if (response?.error) throw new ModelError(response.error);
  await drawActivity();
}

function action(id, busy, run) {
  const button = $(id);
  button.addEventListener('click', async () => {
    const controls = document.querySelectorAll('input, button');
    controls.forEach(node => { node.disabled = true; });
    const label = button.textContent;
    button.textContent = busy;
    feedback('');
    try { await run(); }
    catch (err) { feedback(messageFor(err), true); }
    finally {
      controls.forEach(node => { node.disabled = false; });
      button.textContent = label;
    }
  });
}

action('list', '读取中…', async () => {
  const names = await listModels(await readConfig(false));
  $('models').replaceChildren(...names.map(name => new Option(name, name)));
  if (!$('model').value && names.length === 1) $('model').value = names[0];
  feedback('已读取 ' + names.length + ' 个模型，点击模型 ID 输入框选择或搜索。');
});

action('test', '测试中…', async () => {
  resetExample();
  const config = await readConfig(true);
  const [ai] = await infer(config, [sample]);
  // Show what the provider actually recognized, independent of local fallback.
  const w = parseWindow(sample.text, sample.at);
  const match = ai.time.includes(w.token) && ['scheduled', 'rolling'].includes(ai.kind);
  const good = ai.kind === 'rolling' && match;
  $('result-label').textContent = 'AI · ' + labels[ai.kind];
  $('result-label').dataset.kind = ai.kind;
  $('result-time').textContent = match ? describeWindow(w, 'Asia/Shanghai') + ' · 北京时间' : '未确认截止时间';
  $('result').textContent = ai.reason;
  feedback(good ? '连接成功，模型识别出了生效进度和截止时间。' :
    '连接成功，但模型未正确区分本轮进度和截止时间。可尝试其他模型。', !good);
});

action('save', '保存中…', async () => {
  const config = await readConfig(true);
  await saveProfile(config, $('remember').checked);
  await revoke(endpoint(config.base).origin);
  await load();
  feedback('配置已保存，正在检查最近的推文…');
  await sync();
  feedback('已保存。后续分析结果会显示在插件中。');
});

action('retry', '重试中…', sync);
action('disable', '停用中…', async () => {
  const current = await getProfile();
  if (current) await chrome.storage.local.set({ modelProfile: { ...current, enabled: false } });
  await sync();
  await revoke();
  await load();
  feedback('已恢复本地判断，保留模型配置。');
});
action('clear', '清除中…', async () => {
  await clearProfile();
  await sync();
  await revoke();
  await load();
  $('models').replaceChildren();
  resetExample();
  feedback('已清除模型配置、密钥和分析结果。');
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.cache || changes.modelProfile)) drawActivity();
});
await load();
document.querySelector('.columns').inert = false;
