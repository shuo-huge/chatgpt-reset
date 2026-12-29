// Public-client OAuth. Only X receives OAuth codes and tokens.
const api = 'https://api.x.com/2';
const scopes = ['tweet.read', 'tweet.write', 'users.read', 'offline.access'];
export const apiPermission = { origins: ['https://api.x.com/*'] };

export class XError extends Error {}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function authorization(clientId, redirect) {
  if (!/^[\w.~+-]{8,200}={0,2}$/.test(clientId)) throw new XError('请输入 X 公开客户端的 Client ID。');
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, state,
    scope: scopes.join(' '), code_challenge: base64url(new Uint8Array(hash)), code_challenge_method: 'S256'
  });
  const url = 'https://x.com/i/oauth2/authorize?' + params.toString().replaceAll('+', '%20');
  return { url, state, verifier, redirect, clientId };
}

export function readCode(result, flow) {
  if (!result) throw new XError('X 授权已取消。');
  const returned = new URL(result);
  const params = returned.searchParams;
  if (returned.origin + returned.pathname !== flow.redirect || params.get('state') !== flow.state ||
      params.has('error') || !params.get('code')) {
    throw new XError('未通过 X 授权校验，请核对回调地址后重试。');
  }
  return params.get('code');
}

async function request(path, options) {
  const response = await fetch(api + path, {
    ...options, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    cache: 'no-store', signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    const message = {
      400: '请检查应用类型、回调地址、授权状态及内容格式。',
      401: '授权可能已失效，请断开后重新授权。',
      402: '请检查 X 开发者账户的可用额度。',
      403: '请检查 X 应用读写权限及发帖限制。',
      404: '无法核实原帖，可能已删除。',
      429: '请求过于频繁，请稍后再试。'
    }[response.status];
    throw new XError('X API 返回 ' + response.status + '。' + (message || '请在 X 核实发布状态。'));
  }
  return response.status === 204 ? {} : response.json();
}

async function tokens(clientId, fields) {
  const data = await request('/oauth2/token', {
    method: 'POST', body: new URLSearchParams({ client_id: clientId, ...fields })
  });
  if (!data.access_token || !(data.expires_in > 0) ||
      (data.scope && !scopes.every(s => data.scope.split(' ').includes(s)))) {
    throw new XError('X 未授予完整的读写和离线权限，请重新授权。');
  }
  return {
    access: data.access_token, refresh: data.refresh_token || fields.refresh_token,
    expires: Date.now() + data.expires_in * 1000
  };
}

const auth = account => ({ Authorization: 'Bearer ' + account.access });

export async function connect(clientId) {
  const flow = await authorization(clientId, chrome.identity.getRedirectURL('x'));
  let callback;
  try {
    callback = await chrome.identity.launchWebAuthFlow({ url: flow.url, interactive: true });
  } catch {
    throw new XError('未完成 X 授权，请检查网络或重新连接。');
  }
  const session = await tokens(clientId, {
    grant_type: 'authorization_code', code: readCode(callback, flow),
    code_verifier: flow.verifier, redirect_uri: flow.redirect
  });
  if (!session.refresh) throw new XError('没有获得离线权限，请核对 X 应用设置。');
  const { data } = await request('/users/me', { headers: auth(session) });
  if (!/^\d{1,20}$/.test(data?.id) || !/^[A-Za-z0-9_]{1,15}$/.test(data?.username)) {
    throw new XError('无法识别要使用的 X 账号。');
  }
  return { ...session, clientId, username: data.username, userId: data.id, sessionId: crypto.randomUUID() };
}

export async function revoke(account) {
  await request('/oauth2/revoke', {
    method: 'POST', body: new URLSearchParams({ client_id: account.clientId, token: account.refresh })
  });
}

export async function renew(account) {
  const fresh = await tokens(account.clientId, { grant_type: 'refresh_token', refresh_token: account.refresh });
  return { ...account, ...fresh };
}

export async function originalPost(account, id) {
  const { data, includes } = await request('/tweets/' + id +
    '?expansions=author_id&tweet.fields=created_at,author_id,note_tweet&user.fields=username', { headers: auth(account) });
  const author = includes?.users?.find(u => u.id === data?.author_id);
  if (data?.id !== id || !data?.author_id || author?.username?.toLowerCase() !== 'thsottiaux') {
    throw new XError('原帖作者或编号不匹配，已跳过发布。');
  }
  return { id, text: data.note_tweet?.text || data.text, at: Date.parse(data.created_at) };
}

export async function createPost(account, draft) {
  const { data } = await request('/tweets', {
    method: 'POST',
    headers: {
      ...auth(account), 'Content-Type': 'application/json',
      'Idempotency-Key': 'chatgpt-reset-' + account.userId + '-' + draft.id
    },
    body: JSON.stringify({ text: draft.text })
  });
  if (!/^\d{1,20}$/.test(data?.id)) throw new XError('未收到发帖回执。请在 X 核实。');
  return data.id;
}
