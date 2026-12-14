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
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== '@tencent-weixin/openclaw-weixin' || pkg.version !== '2.4.10') {
    throw new Error('Unsupported Weixin QR module');
  }
  const moduleUrl = pathToFileURL(join(root, 'dist/src/auth/login-qr.js'));
  const { startWeixinLoginWithQr, waitForWeixinLogin } = await import(moduleUrl.href);
  const { qrcodeUrl, sessionKey } = await startWeixinLoginWithQr({ force: true });
  if (!qrcodeUrl?.trim() || !sessionKey?.trim()) throw new Error('Missing Weixin QR');
  // The port and stdout are separate streams. Publish the handle before
  // polling so even an immediate PIN prompt arrives after the QR.
  parentPort.postMessage({ type: 'qr', qrContent: qrcodeUrl });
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

export async function startQrLogin({ stockPackage, stateDirectory, signal, onVerify }) {
  if (!isAbsolute(stockPackage) || !isAbsolute(stateDirectory)) throw new Error('Invalid Weixin QR paths');
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const aborted = () => new DOMException('Weixin QR login cancelled', 'AbortError');
  if (stop.aborted) throw aborted();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { job, stockPackage },
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDirectory, OPENCLAW_LOG_LEVEL: 'FATAL' },
    stdin: true, stdout: true, stderr: true, execArgv: [],
  });
  worker.stderr.resume();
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
      ready.resolve({ qrContent: message.qrContent, result: result.promise, verify });
      worker.postMessage('poll');
    } else if (message?.type === 'result' && message.value && phase === 'waiting') {
      finish(null, message.value);
    } else {
      fail();
    }
  });
  return ready.promise;
}
