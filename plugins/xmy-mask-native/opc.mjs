import { readOpcResult } from './columbus.mjs';

const demoOrigin = 'https://testserver-opc.xmy.club';
const prefix = 'opc/'; // A slash cannot occur in a company JSON capability ID.
export const isOpcCapability = id => typeof id === 'string' && id.startsWith(prefix);

export const opcNotices = {
  denied: '当前数字人目录没有这项能力，请重新查看目录。',
  unconfigured: '数字人服务尚未配置。',
  provider_unauthorized: '数字人服务登录未通过，请核对后台账号或验证码。',
  forbidden: '后台未授权这次数字人调用。',
  unavailable: '数字人调用失败，暂时无法确认结果。',
  timeout: '数字人响应超时，尚未确认结果。为避免重复执行，没有自动重发。',
  empty: '数字人没有返回可交付的内容，无法确认查询结果。',
  cancelled: '本次数字人任务已结束。',
};

// Only the test console advertises an automatic sign-in. Never reuse its
// credentials elsewhere, persist its password, or change the configured tenant.
async function demoLogin(origin, companyId, fetchImpl) {
  const options = { signal: AbortSignal.timeout(20_000), redirect: 'error' };
  const config = await fetchImpl(origin + '/api/v1/auth/demo-config', options);
  if (!config.ok) return;
  const demo = await config.json();
  if (demo.demo_open !== true || demo.captcha_image !== false ||
      typeof demo.username !== 'string' || !demo.username.trim() ||
      typeof demo.password !== 'string' || !demo.password) return;
  const username = demo.username.trim();
  const response = await fetchImpl(origin + '/api/v1/auth/login', {
    ...options, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: demo.password }),
  });
  if (!response.ok) return;
  const login = await response.json();
  if (login.company_id === companyId && (!login.username || login.username === username) &&
      typeof login.access_token === 'string' && login.access_token.trim()) return login.access_token;
}

function capabilities(data) {
  const apps = Array.isArray(data) ? data : data?.apps ?? data?.items ?? data?.data?.items ?? data?.data;
  if (!Array.isArray(apps)) throw Error('Invalid OPC catalog');
  const entries = new Map();
  for (const app of apps) {
    if (app?.is_virtual_human !== true || typeof app.name !== 'string' || !app.name.trim() ||
        typeof app.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,156}$/.test(app.id)) continue;
    const id = prefix + app.id;
    entries.set(id, {
      id, name: app.name.trim().slice(0, 120),
      description: typeof app.description === 'string' ? app.description.slice(0, 400) : '',
      mode: typeof app.mode === 'string' ? app.mode : '', level: 1, delivery: 'wechat',
    });
  }
  return [...entries.values()];
}

// One client per plugin registration. The directory contains public metadata
// only. A deployment can still rotate its external token without a restart.
export function createOpcClient({ origin, companyId }, readToken, fetchImpl = (...args) => fetch(...args)) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.href !== url.origin + '/' ||
      typeof companyId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(companyId)) throw Error('Invalid OPC endpoint');
  origin = url.origin;
  let external, token, login, directory, pending;
  function currentToken() {
    const value = readToken();
    if (value !== external) {
      external = token = value;
      directory = undefined;
    }
    return token;
  }
  async function refresh(rejected) {
    if (currentToken() !== rejected) return token;
    if (origin !== demoOrigin) return;
    if (!login) {
      login = demoLogin(origin, companyId, fetchImpl).then(next => {
        if (currentToken() === rejected && next) token = next;
        return next && token;
      }).finally(() => { login = undefined; });
    }
    return login;
  }

  async function request(path, options, assertCurrent) {
    const initial = currentToken();
    const send = credential => {
      options.signal.throwIfAborted();
      assertCurrent?.();
      return fetchImpl(origin + '/api/v1/studio/' + path, {
        ...options, redirect: 'error',
        headers: { ...options.headers, 'X-OPC-Company-ID': companyId, Authorization: 'Bearer ' + credential },
      });
    };
    const credential = initial || await refresh(initial);
    if (!credential) return { status: 'provider_unauthorized' };
    let response = await send(credential);
    // A 401 before accepting a stream is the only safe occasion to replay.
    // An interrupted stream, 403, timeout or application failure can cost a second run.
    if (response.status === 401 && initial && origin === demoOrigin) {
      await response.body?.cancel();
      const next = await refresh(credential);
      if (!next) return { status: 'provider_unauthorized' };
      response = await send(next);
    }
    if (response.ok) return { status: 'ok', response };
    await response.body?.cancel();
    return { status: response.status === 401 ? 'provider_unauthorized' :
      response.status === 403 ? 'forbidden' : 'unavailable' };
  }

  async function load() {
    const { status, response } = await request('apps', { signal: AbortSignal.timeout(25_000) });
    if (!response) return { status, capabilities: [] };
    const result = { status, capabilities: capabilities(await response.json()) };
    directory = { result, expires: Date.now() + 60_000, token };
    return result;
  }
  function list() {
    const activeToken = currentToken();
    if (directory?.expires > Date.now() && directory.token === activeToken) return directory.result;
    pending ??= load().catch(() => ({ status: 'unavailable', capabilities: [] }))
      .finally(() => { pending = undefined; });
    return pending;
  }

  // OPC test workflows retain follow-ups per company and application. Start
  // fresh when switching WeChat owners, keeping consecutive follow-ups intact.
  const owners = new Map(), running = new Map();
  async function dispatch(id, query, requestId, context) {
    const catalog = await list();
    if (catalog.status !== 'ok') return { action: catalog.status };
    if (!catalog.capabilities.some(app => app.id === id)) return { action: 'denied' };
    // Two callers must not write the same test account's conversation concurrently.
    const previous = running.get(id) ?? Promise.resolve();
    const start = () => run(id, query, requestId, context);
    const turn = previous.then(start, start);
    running.set(id, turn);
    try { return await turn; }
    finally { if (running.get(id) === turn) running.delete(id); }
  }

  async function run(id, query, requestId, { signal, sessionKey, assertCurrent }) {
    signal?.throwIfAborted();
    assertCurrent?.();
    const timeout = AbortSignal.timeout(120_000);
    const fresh = owners.get(id) !== sessionKey;
    owners.delete(id);
    try {
      const { status, response } = await request('chat/stream', {
        method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          'X-OPC-Client-Request-ID': requestId,
          'Content-Type': 'application/json', Accept: 'text/event-stream',
          ...(fresh ? { 'X-OPC-Fresh-Context': 'true' } : {}),
        },
        body: JSON.stringify({ app_id: id.slice(prefix.length), message: query }),
      }, assertCurrent);
      if (!response) return { action: status };
      if (!response.body || !/^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        return { action: 'unavailable' };
      }
      const result = await readOpcResult(response.body);
      assertCurrent?.();
      if (result.action === 'completed' || result.action === 'needs_input') owners.set(id, sessionKey);
      return result;
    } catch (error) {
      if (signal?.aborted) throw error;
      return { action: timeout.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'unavailable' };
    }
  }
  return { list, dispatch, currentToken };
}
