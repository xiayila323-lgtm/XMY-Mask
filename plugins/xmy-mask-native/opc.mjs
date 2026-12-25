import { readOpcResult } from './columbus.mjs';
import { redact } from './privacy.mjs';

const demoOrigin = 'https://testserver-opc.xmy.club';
const prefix = 'opc/'; // A slash cannot occur in a company JSON capability ID.
const idleMs = 5 * 60_000;
const totalMs = 8 * 60_000;
const networkTimeouts = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
export const isOpcCapability = id => typeof id === 'string' && id.startsWith(prefix);

export const opcNotices = {
  denied: '当前数字人目录没有这项能力，请重新查看目录。',
  unconfigured: '数字人服务尚未配置。',
  provider_unauthorized: '数字人服务登录未通过，请核对后台账号或验证码。',
  forbidden: '后台未授权这次数字人调用。',
  unavailable: '数字人调用失败，暂时无法确认结果。',
  image_unavailable: '未取得本次要用的图片原件。请核对本人会话里的图片，最多 9 张，每张不超过 20 MB。未派单。',
  image_upload_failed: '原图未能全部上传，已停止派单，没有改用文字重画。',
  timeout: '这次等到超时，还没拿到结果。我已停止等待，没有自动重发。需要的话可以重新发起。',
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

// Map spelling variants only. The live catalogue decides which apps exist.
const spokenNames = new Map([
  ['哥伦步', '哥伦布'], ['达纷奇', '达芬奇'], ['备多芬', '贝多芬'], ['丘比特会玩', '丘比特'],
]);
function nameMatches(name, key) {
  const [title, ...rest] = name.trim().split(/\s+/u);
  const nickname = rest.join('');
  const full = title + nickname;
  if (full === key || spokenNames.get(full) === key) return true;
  if (nickname.length < 2) return false;
  const spoken = spokenNames.get(nickname) ?? nickname;
  return nickname === key || spoken === key || title + spoken === key;
}

// A cancelled caller can leave a shared directory lookup or queue immediately.
// The underlying work still owns its place until it actually settles.
async function waitFor(task, signal) {
  if (!signal) return task;
  const cancelled = Promise.withResolvers();
  const cancel = () => cancelled.reject(signal.reason);
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([cancelled.promise, task]); }
  finally { signal.removeEventListener('abort', cancel); }
}

// One client per plugin registration. The directory contains public metadata
// only. A deployment can still rotate its external token without a restart.
export function createOpcClient({ origin, companyId, knowledgeBaseId }, readToken, fetchImpl = (...args) => fetch(...args)) {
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
      pending = undefined;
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

  async function request(path, options, assertCurrent, onSubmit) {
    const initial = currentToken();
    const send = async credential => {
      options.signal.throwIfAborted();
      await assertCurrent?.();
      options.signal.throwIfAborted();
      onSubmit?.();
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

  // The shared knowledge API takes business keywords only. It does not use
  // Studio login, company headers, digital employee history or WeChat IDs.
  async function searchKnowledge(query, signal) {
    if (typeof query !== 'string' || !query.trim() || query.length > 180 ||
        redact(query) !== query || /[\r\n]|https?:\/\/|wxid_|订单(?:编号|号)\s*[:：#]?\s*[\da-z]/iu.test(query) ||
        /(?:1[3-9]\d{9}|\d{11,})/u.test(query.normalize('NFKC').replace(/[\s-]/gu, ''))) return { status: 'invalid_query' };
    const deadline = AbortSignal.timeout(25_000);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    stop.throwIfAborted();
    try {
      const response = await fetchImpl(origin + '/api/v1/knowledge-bases/' + knowledgeBaseId + '/search', {
        method: 'POST', redirect: 'error', signal: stop, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: query.trim(), top_k: 4 }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: [401, 403].includes(response.status) ? 'forbidden' : 'unavailable' };
      }
      const data = await response.json();
      stop.throwIfAborted();
      if (String(data?.dataset_id) !== knowledgeBaseId || !Array.isArray(data.records)) return { status: 'unavailable' };
      if (!data.records.length) return { status: 'no_match' };
      const sources = [];
      for (const row of data.records) {
        if (typeof row?.content !== 'string' || !row.content.trim()) continue;
        const text = row.content.trim();
        const name = row.title || row.document_name;
        sources.push({
          title: typeof name === 'string' ? name.slice(0, 120) : undefined,
          text: text.slice(0, 1600), ...(text.length > 1600 && { truncated: true }),
        });
        if (sources.length === 4) break;
      }
      return sources.length ? { status: 'ok', sources } : { status: 'unavailable' };
    } catch {
      signal?.throwIfAborted();
      return { status: deadline.aborted ? 'timeout' : 'unavailable' };
    }
  }

  async function load() {
    const source = external;
    const { status, response } = await request('apps', { signal: AbortSignal.timeout(25_000) });
    if (!response) return { status, capabilities: [] };
    const result = { status, capabilities: capabilities(await response.json()) };
    currentToken();
    if (source !== external) return { status: 'unavailable', capabilities: [] };
    directory = { result, expires: Date.now() + 60_000, token };
    return result;
  }
  function list() {
    const activeToken = currentToken();
    if (directory?.expires > Date.now() && directory.token === activeToken) return directory.result;
    if (!pending) {
      const lookup = load().catch(() => ({ status: 'unavailable', capabilities: [] }))
        .finally(() => { if (pending === lookup) pending = undefined; });
      pending = lookup;
    }
    return pending;
  }

  async function resolveName(name, signal) {
    signal?.throwIfAborted();
    const catalog = await waitFor(list(), signal);
    if (catalog.status !== 'ok') return { action: catalog.status, reply: opcNotices[catalog.status] };
    const key = name.replace(/\s+/gu, '');
    const candidates = catalog.capabilities.filter(app => nameMatches(app.name, key));
    if (candidates.length === 1) return { id: candidates[0].id };
    if (!candidates.length) return { action: 'denied', reply: opcNotices.denied };
    return { action: 'ambiguous_capability', candidates,
      reply: '有同名数字人，尚未派单。按专长确认后用候选 ID，无法区分时先询问。' };
  }

  // OPC test workflows retain follow-ups per company and application. Start
  // fresh when switching WeChat owners, keeping consecutive follow-ups intact.
  const owners = new Map(), running = new Map();
  async function dispatch(id, query, requestId, context) {
    // The deadline covers the queue as well as the stream. A timed out
    // waiter must not overtake the current owner or POST when its slot opens.
    const deadline = new AbortController();
    const signal = context.signal ? AbortSignal.any([context.signal, deadline.signal]) : deadline.signal;
    const total = setTimeout(() => deadline.abort(), totalMs).unref();
    let timeoutPhase = 'queue';
    const start = () => {
      signal.throwIfAborted();
      timeoutPhase = 'total';
      return run(id, query, requestId, { ...context, signal });
    };
    try {
      return await waitFor(enqueue(id, start, signal), signal);
    } catch (error) {
      context.signal?.throwIfAborted();
      if (!deadline.signal.aborted) throw error;
      return { action: 'timeout', timeoutPhase };
    } finally {
      clearTimeout(total);
    }
  }
  async function enqueue(id, start, signal) {
    signal.throwIfAborted();
    const catalog = await list();
    signal.throwIfAborted();
    if (catalog.status !== 'ok') return { action: catalog.status };
    if (!catalog.capabilities.some(app => app.id === id)) return { action: 'denied' };
    // Two callers must not write the same test account's conversation concurrently.
    const previous = running.get(id) ?? Promise.resolve();
    const turn = previous.then(start, start);
    running.set(id, turn);
    try { return await turn; }
    finally { if (running.get(id) === turn) running.delete(id); }
  }

  async function upload(image, index, stop, verify) {
    await verify();
    const body = image.read();
    const name = 'image-' + (index + 1) + '.' + image.mime.slice(6).replace(/^jpeg$/, 'jpg');
    const params = new URLSearchParams({
      file_name: name, file_size: body.length, mime_type: image.mime, purpose: 'chat-attachment',
    });
    const signal = AbortSignal.any([stop, AbortSignal.timeout(45_000)]);
    const { response, status } = await request('uploads/media?' + params, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body, signal,
    }, verify);
    if (!response) return { action: status === 'unavailable' ? 'image_upload_failed' : status };
    const { media } = await response.json();
    function safeUrl(value) {
      const url = typeof value === 'string' && URL.parse(value);
      return url && url.protocol === 'https:' && !url.username && !url.password ? value : '';
    }
    const content = safeUrl(media?.url);
    if (!content || (media.size && Number(media.size) !== body.length)) return { action: 'image_upload_failed' };
    return {
      name, mime_type: image.mime, size: body.length, content,
      preview_url: safeUrl(media.preview_url), thumb_url: safeUrl(media.thumb_url),
      width: Number(media.width) || 0, height: Number(media.height) || 0, duration: 0, recognition_text: '',
    };
  }

  async function run(id, query, requestId, { signal, sessionKey, assertCurrent, prepareImages, onSubmit, onStreaming }) {
    const timeout = new AbortController();
    const stop = AbortSignal.any([signal, timeout.signal]);
    let timeoutPhase = 'connect', idle;
    function onProgress() {
      clearTimeout(idle);
      idle = setTimeout(() => timeout.abort(), idleMs).unref();
    }
    onProgress();
    const fresh = owners.get(id) !== sessionKey;
    try {
      await waitFor(assertCurrent?.(), stop);
      const body = { app_id: id.slice(prefix.length), message: query };
      let verify = assertCurrent;
      if (prepareImages) {
        timeoutPhase = 'images';
        const input = await waitFor(prepareImages(stop), stop);
        if (!input.images.length) return { action: 'image_unavailable' };
        verify = input.verify;
        timeoutPhase = 'upload';
        body.attachments = [];
        for (const [index, image] of input.images.entries()) {
          const attachment = await waitFor(upload(image, index, stop, verify), stop);
          if (attachment.action) return attachment;
          body.attachments.push(attachment);
          onProgress();
        }
        await waitFor(verify(), stop);
        timeoutPhase = 'connect';
      }
      owners.delete(id);
      const { status, response } = await waitFor(request('chat/stream', {
        method: 'POST', signal: stop,
        headers: {
          'X-OPC-Client-Request-ID': requestId,
          'Content-Type': 'application/json', Accept: 'text/event-stream',
          ...(fresh ? { 'X-OPC-Fresh-Context': 'true' } : {}),
        },
        body: JSON.stringify(body),
      }, verify, onSubmit), stop);
      stop.throwIfAborted();
      if (!response) return { action: status };
      if (!response.body || !/^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) {
        await waitFor(response.body?.cancel(), stop);
        return { action: 'unavailable' };
      }
      timeoutPhase = 'idle';
      onProgress();
      // An accepted stream may outlive the tool invocation. Its owner must
      // still be verified before any result can become follow-up context.
      let verifyResult;
      try {
        verifyResult = onStreaming?.();
      } catch (error) {
        await waitFor(response.body.cancel(), stop);
        throw error;
      }
      const result = await waitFor(readOpcResult(response.body, { signal: stop, onProgress, inputs: body.attachments }), stop);
      stop.throwIfAborted();
      if (typeof verifyResult === 'function') {
        await waitFor(verifyResult(), stop);
        stop.throwIfAborted();
      } else await waitFor(assertCurrent?.(), stop);
      if (result.action === 'completed' || result.action === 'needs_input') {
        owners.set(id, sessionKey);
        if (body.attachments?.length) return { ...result, submittedImageCount: body.attachments.length };
      }
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (timeoutPhase === 'images') return { action: 'image_unavailable' };
      if (timeoutPhase === 'upload') return { action: 'image_upload_failed' };
      if (timeout.signal.aborted || error?.name === 'TimeoutError' || networkTimeouts.has(error?.cause?.code ?? error?.code)) {
        return { action: 'timeout', timeoutPhase };
      }
      return { action: 'unavailable' };
    } finally {
      clearTimeout(idle);
    }
  }
  const nameFor = id => directory?.result.capabilities.find(app => app.id === id)?.name;
  const enabled = typeof knowledgeBaseId === 'string' && /^[1-9]\d{0,18}$/u.test(knowledgeBaseId);
  return { list, resolveName, dispatch, currentToken, nameFor, searchKnowledge: enabled ? searchKnowledge : undefined };
}
