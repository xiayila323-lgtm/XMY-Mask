import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { createQrLogins, startQrLogin } from '../plugins/xmy-mask-native/weixin/qr-login.mjs';

function fixture(t, wait, start = 'return { qrcodeUrl: "mock-private:" + id, sessionKey: id };') {
  const temp = realpathSync(tmpdir());
  const stockPackage = realpathSync(mkdtempSync(join(temp, 'mask-qr-')));
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    if (dirname(stockPackage) === temp) rmSync(stockPackage, { recursive: true, force: true });
  });
  const stateDirectory = join(stockPackage, 'A');
  mkdirSync(stateDirectory);
  mkdirSync(join(stockPackage, 'dist/src/auth'), { recursive: true });
  writeFileSync(join(stockPackage, 'package.json'), JSON.stringify({
    name: '@tencent-weixin/openclaw-weixin', version: '2.4.10', type: 'module',
  }));
  writeFileSync(join(stockPackage, 'dist/src/auth/login-qr.js'), `
    import { basename } from 'node:path';
    import { once } from 'node:events';
    const id = basename(process.env.OPENCLAW_STATE_DIR);
    if (process.env.OPENCLAW_LOG_LEVEL !== 'FATAL') throw Error('unexpected log level');
    // A live handle must not keep the worker around after completion or abort.
    setInterval(() => {}, 60_000);
    export async function startWeixinLoginWithQr() { ${start} }
    export async function waitForWeixinLogin({ sessionKey, timeoutMs }) {
      if (sessionKey !== id || timeoutMs !== 300000) throw Error('wrong QR or timeout');
      ${wait}
    }
  `);
  return { stockPackage, stateDirectory, signal: controller.signal, controller };
}

test('preparation loads once, starts no login and serves only one click', { timeout: 10_000 }, async t => {
  const paths = fixture(t, 'return { connected: false };',
    'mark("S"); return { qrcodeUrl: "test", sessionKey: id };');
  const trace = join(paths.stateDirectory, 'trace');
  appendFileSync(join(paths.stockPackage, 'dist/src/auth/login-qr.js'), `
    import { appendFileSync } from 'node:fs';
    const mark = s => appendFileSync(process.env.OPENCLAW_STATE_DIR + '/trace', s);
    mark('I');
  `);
  const logins = createQrLogins(paths);
  logins.prepare();
  logins.prepare();
  // The worker creates the file before its first append becomes visible.
  while (!existsSync(trace) || !readFileSync(trace).length) await sleep(10, undefined, { signal: t.signal });
  const aborted = AbortSignal.abort();
  await assert.rejects(logins.start({ signal: aborted }), { name: 'AbortError' });
  assert.equal(readFileSync(trace, 'utf8'), 'I');
  const first = await logins.start({ signal: paths.signal });
  assert.ok(Number.isInteger(first.requestMs));
  await first.result;
  assert.equal(readFileSync(trace, 'utf8'), 'IS');
  await (await logins.start({ signal: paths.signal })).result;
  assert.equal(readFileSync(trace, 'utf8'), 'ISIS');
});

test('an early click and expired preparation both allow a fresh isolated login', async t => {
  const paths = fixture(t, 'return { connected: false };');
  const logins = createQrLogins(paths, 20);
  logins.prepare();
  assert.deepEqual(await (await logins.start({ signal: paths.signal })).result, { connected: false });
  logins.prepare();
  await sleep(100);
  assert.deepEqual(await (await logins.start({ signal: paths.signal })).result, { connected: false });
});

test('two QR logins keep PINs, retries, output and credentials isolated', { timeout: 10_000 }, async t => {
  const options = fixture(t, `
    process.stdout.write('\\n正在验证\\n');
    for (const prompt of ['输入手机微信显示的数字，以继续连接：', '❌ 你输入的数字不匹配，请重新输入：']) {
      const bytes = Buffer.from(prompt);
      process.stdout.write(bytes.subarray(0, 7));
      process.stdout.write(bytes.subarray(7));
      process.stdin.resume();
      process.stdin.setEncoding('utf-8');
      const [line] = await once(process.stdin, 'data');
      process.stdin.pause();
      if (line !== (id === 'A' ? '0012' : '8901') + '\\n') throw Error('wrong PIN');
    }
    return { connected: true, accountId: id, userId: 'peer-' + id, botToken: 'mock-' + id,
      baseUrl: 'https://example.invalid', message: 'mock-private' };
  `);
  const originalEnv = [process.env.OPENCLAW_LOG_LEVEL, process.env.OPENCLAW_STATE_DIR];
  const second = join(options.stockPackage, 'B');
  mkdirSync(second);
  const run = async (id, stateDirectory, pin) => {
    let prompts = 0;
    const login = await startQrLogin({
      ...options, stateDirectory, onVerify() { prompts++; login.verify(pin); },
    });
    assert.equal(login.qrContent, 'mock-private:' + id);
    assert.deepEqual(await login.result, {
      connected: true, accountId: id, userId: 'peer-' + id, botToken: 'mock-' + id,
      baseUrl: 'https://example.invalid',
    });
    assert.equal(prompts, 2);
    assert.throws(() => login.verify(pin));
    assert.deepEqual(readdirSync(stateDirectory), []);
  };
  await Promise.all([run('A', options.stateDirectory, '0012'), run('B', second, '8901')]);
  assert.deepEqual([process.env.OPENCLAW_LOG_LEVEL, process.env.OPENCLAW_STATE_DIR], originalEnv);
});

test('unrelated worker imports are inert and nested QR output stays private', async t => {
  const { stockPackage, stateDirectory } = fixture(t, `
    console.log('mock-private stdout');
    console.error('mock-private stderr');
    return { connected: false };
  `);
  const code = `
    import { parentPort, workerData } from 'node:worker_threads';
    const write = process.stdout.write;
    const { startQrLogin } = await import(workerData.module);
    const login = await startQrLogin(workerData);
    await login.result;
    parentPort.postMessage(process.stdout.write === write);
  `;
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
    workerData: { job: 'another-worker', stockPackage, stateDirectory,
      module: new URL('../plugins/xmy-mask-native/weixin/qr-login.mjs', import.meta.url).href },
    stdout: true, stderr: true,
  });
  t.after(() => worker.terminate());
  const messages = [];
  worker.on('message', message => messages.push(message));
  worker.stdout.on('data', () => messages.push('stdout'));
  worker.stderr.on('data', () => messages.push('stderr'));
  assert.deepEqual(await once(worker, 'exit'), [0]);
  assert.deepEqual(messages, [true]);
});

test('already connected and failed results omit provider details', async t => {
  const bound = fixture(t, 'return { connected: false, alreadyConnected: true, message: "mock-private" };');
  assert.deepEqual(await (await startQrLogin(bound)).result, { alreadyConnected: true });
  const failed = fixture(t, 'return { connected: false, message: "mock-private" };');
  assert.deepEqual(await (await startQrLogin(failed)).result, { connected: false });
});

test('expiry and blocked PIN prompts end the current QR session', async t => {
  for (const prompt of ['⏳ 二维码已过期，正在刷新...', '⛔ 多次输入错误，请稍后再试。', '⏳ 正在刷新二维码...(2/3)']) {
    const options = fixture(t, `process.stdout.write('\\n${prompt}\\n'); throw Error('unexpected refresh');`);
    assert.deepEqual(await (await startQrLogin(options)).result, { expired: true });
  }
});

test('abort before startup, during startup and while reading a PIN', async t => {
  const cold = fixture(t, '');
  cold.controller.abort();
  await assert.rejects(startQrLogin(cold), { name: 'AbortError' });
  const starting = fixture(t, '', 'await new Promise(() => {});');
  const pending = startQrLogin(starting);
  starting.controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(startQrLogin({ ...starting, signal: AbortSignal.timeout(100) }), { name: 'AbortError' });
  const waiting = fixture(t, "process.stdout.write('输入手机微信显示的数字，以继续连接：'); await once(process.stdin, 'data');");
  const login = await startQrLogin({ ...waiting, onVerify: () => waiting.controller.abort() });
  await assert.rejects(login.result, { name: 'AbortError' });
  assert.throws(() => login.verify('0000'));
});

test('rejects multiline PINs without forwarding input to a later prompt', async t => {
  const options = fixture(t, "process.stdout.write('输入手机微信显示的数字，以继续连接：'); await once(process.stdin, 'data');");
  const prompt = Promise.withResolvers();
  const login = await startQrLogin({ ...options, onVerify: prompt.resolve });
  await prompt.promise;
  assert.throws(() => login.verify('0012\n8901'));
  await assert.rejects(login.result, { message: 'Weixin QR login failed' });
});

test('malformed QR, worker failure and unexpected PIN sequence fail without provider messages', async t => {
  const invalid = fixture(t, '', 'return { message: "mock-private" };');
  await assert.rejects(startQrLogin(invalid), { message: 'Weixin QR login failed' });
  const wrongVersion = fixture(t, 'return { connected: false };');
  writeFileSync(join(wrongVersion.stockPackage, 'package.json'), JSON.stringify({
    name: '@tencent-weixin/openclaw-weixin', version: '2.4.11', type: 'module',
  }));
  await assert.rejects(startQrLogin(wrongVersion), { message: 'Weixin QR login failed' });
  for (const wait of [
    'throw Error("mock-private");',
    'process.exit(1);',
    "process.stdout.write('输入手机微信显示的数字，以继续连接：'); process.stdout.write('❌ 你输入的数字不匹配，请重新输入：');",
  ]) {
    const login = await startQrLogin({ ...fixture(t, wait), onVerify() {} });
    await assert.rejects(login.result, { message: 'Weixin QR login failed' });
  }
});
