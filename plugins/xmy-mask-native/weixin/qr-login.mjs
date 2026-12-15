import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const timeoutMs = 5 * 60_000;
const job = 'xmy-mask-native/weixin/qr-login';
const pinPrompt = /输入手机微信显示的数字，以继续连接：|你输入的数字不匹配，请重新输入：/u;
const refreshPrompt = /二维码已过期|正在刷新二维码|多次输入错误，请稍后再试/u;

// Only the low-level login module is read-only. The channel wrapper would
// persist credentials and remove other bindings before we can check ownership.
async function readLogin(root) {
  // Install before import so a click during loading cannot be lost.
  const start = once(parentPort, 'message');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== '@tencent-weixin/openclaw-weixin' || pkg.version !== '2.4.10') {
    throw new Error('Unsupported Weixin QR module');
  }
  const moduleUrl = pathToFileURL(join(root, 'dist/src/auth/login-qr.js'));
  const { startWeixinLoginWithQr, waitForWeixinLogin } = await import(moduleUrl.href);
  if ((await start)[0] !== 'start') throw new Error('Invalid Weixin QR start');
  const requested = performance.now();
  const { qrcodeUrl, sessionKey } = await startWeixinLoginWithQr({ force: true });
  if (!qrcodeUrl?.trim() || !sessionKey?.trim()) throw new Error('Missing Weixin QR');
  // The port and stdout are separate streams. Publish the handle before
  // polling so even an immediate PIN prompt arrives after the QR.
  parentPort.postMessage({ type: 'qr', qrContent: qrcodeUrl, requestMs: Math.round(performance.now() - requested) });
  await once(parentPort, 'message');
  const data = await waitForWeixinLogin({ sessionKey, timeoutMs });
  if (data.alreadyConnected) return { alreadyConnected: true };
  if (data.connected !== true) {
    return /二维码已过期|登录超时/u.test(data.message) ? { expired: true } : { connected: false };
  }
  const { botToken, accountId, userId, baseUrl } = data;
  return { connected: true, botToken, accountId, userId, baseUrl };
}

if (!isMainThread && workerData?.job === job) {
  // Drain any final refresh prompt before publishing the result. Provider
  // exceptions can contain credentials, so never propagate their messages.
  readLogin(workerData.stockPackage).catch(() => null).then(value => {
    process.stdout.write('', () => parentPort.postMessage({ type: 'result', value }));
  });
}

function loginWorker({ stockPackage, stateDirectory }) {
  if (!isAbsolute(stockPackage) || !isAbsolute(stateDirectory)) throw new Error('Invalid Weixin QR paths');
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { job, stockPackage },
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDirectory, OPENCLAW_LOG_LEVEL: 'FATAL' },
    stdin: true, stdout: true, stderr: true, execArgv: [],
  });
  worker.stderr.resume();
  return worker;
}

// At most one unclaimed import per binding handler. It has no login, PIN,
// request authority or ticket. Never return a claimed worker to the idle slot.
export function createQrLogins(paths, idleMs = 60_000) {
  let idle;
  function prepare() {
    if (idle) return;
    const worker = loginWorker(paths);
    const discard = () => {
      if (idle?.worker !== worker) return;
      idle = undefined;
      clearTimeout(timer);
      void worker.terminate();
    };
    const timer = setTimeout(discard, idleMs).unref();
    idle = { worker, timer, discard };
    for (const event of ['error', 'exit', 'message', 'messageerror']) worker.once(event, discard);
    worker.unref();
  }
  function take() {
    if (!idle) return loginWorker(paths);
    const { worker, timer, discard } = idle;
    idle = undefined;
    clearTimeout(timer);
    for (const event of ['error', 'exit', 'message', 'messageerror']) worker.off(event, discard);
    worker.ref();
    return worker;
  }
  return { prepare, start: options => startQrLogin(options, take) };
}

export async function startQrLogin(options, take = () => loginWorker(options)) {
  const { signal, onVerify } = options;
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const aborted = () => new DOMException('Weixin QR login cancelled', 'AbortError');
  if (stop.aborted) throw aborted();
  const worker = take();
  const ready = Promise.withResolvers();
  const result = Promise.withResolvers();
  let phase = 'starting';

  function finish(error, value) {
    if (phase === 'closed') return;
    const pending = phase === 'starting' ? ready : result;
    phase = 'closed';
    stop.removeEventListener('abort', cancel);
    void worker.terminate();
    if (error) pending.reject(error);
    else pending.resolve(value);
  }
  const cancel = () => finish(aborted());
  const fail = () => finish(new Error('Weixin QR login failed'));
  function verify(code) {
    if (phase !== 'verify' || typeof code !== 'string' || !/^\d+$/u.test(code)) {
      fail();
      throw new Error('Invalid Weixin QR verification');
    }
    phase = 'waiting';
    worker.stdin.write(code + '\n');
  }

  stop.addEventListener('abort', cancel, { once: true });
  worker.once('error', fail);
  worker.once('messageerror', fail);
  worker.once('exit', fail);
  worker.stdin.on('error', fail);
  // Tencent 2.4.10 prompts on stdout and consumes one line from stdin.
  // Keep only a short suffix for prompts split across UTF-8 chunks.
  let tail = '';
  worker.stdout.setEncoding('utf8').on('data', chunk => {
    if (phase !== 'waiting' && phase !== 'verify') return;
    tail = (tail + chunk).slice(-128);
    if (refreshPrompt.test(tail)) return finish(null, { expired: true });
    const prompt = pinPrompt.exec(tail);
    if (!prompt) return;
    tail = tail.slice(prompt.index + prompt[0].length);
    if (phase !== 'waiting' || pinPrompt.test(tail)) return fail();
    phase = 'verify';
    try { onVerify(); } catch { fail(); }
  });
  worker.on('message', message => {
    if (message?.type === 'qr' && phase === 'starting') {
      phase = 'waiting';
      ready.resolve({ qrContent: message.qrContent, requestMs: message.requestMs, result: result.promise, verify });
      worker.postMessage('poll');
    } else if (message?.type === 'result' && message.value && phase === 'waiting') {
      finish(null, message.value);
    } else {
      fail();
    }
  });
  worker.postMessage('start');
  return ready.promise;
}
