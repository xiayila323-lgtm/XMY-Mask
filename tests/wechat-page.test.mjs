import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { bindPath, createWechatBindHandler } from '../plugins/xmy-mask-native/weixin/qr-http.mjs';
import { createWechatPage } from '../services/wechat-page/server.mjs';

const options = { timeout: 10_000 };
const privateFields = /fixture-secret|private-qr|qrContent|bindKey|"id"\s*:/u;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  const pending = new Map(), checks = [];
  const token = 'fixture-secret-' + randomUUID();
  // Exercise the actual binding protocol, replacing only Tencent login and account registration.
  const handler = createWechatBindHandler({
    scope: () => ({ gatewayMethodDispatchAllowed: true, client: { connect: { scopes: ['operator.admin'] } } }),
    prepare() {},
    async start({ signal, onVerify }) {
      const qrContent = 'private-qr-' + randomUUID();
      const { promise: result, resolve, reject } = Promise.withResolvers();
      const pins = [];
      pending.set(qrContent, { signal, onVerify, pins, resolve });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      return { qrContent, result, verify: code => pins.push(code) };
    },
    async connect() { return 'connected'; },
  });
  const gatewayUrl = await listen(t, createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
    if (req.url.endsWith('/verify')) checks.push({ path: req.url, key: req.headers['x-mask-bind-key'] });
    return handler(req, res);
  }));
  const images = new Map();
  const origin = await listen(t, createWechatPage({ gatewayUrl, token, renderQr(text) {
    const image = 'data:image/png;base64,' + Buffer.from(randomUUID()).toString('base64');
    images.set(image, pending.get(text));
    return image;
  } }));
  const headers = { origin, 'X-Mask-Page': '1' };
  const request = (path, init) => fetch(origin + path, { method: 'POST', headers, signal: t.signal, ...init });
  const verify = (ticket, code) => request(bindPath + '/verify', {
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket, code }),
  });
  async function open() {
    const response = await request(bindPath);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/u);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function next(name) {
      for (;;) {
        const split = /\r?\n\r?\n/u.exec(buffer);
        if (!split) {
          const { value, done } = await reader.read();
          assert.equal(done, false, 'stream ended before ' + name);
          buffer += value;
          continue;
        }
        const frame = buffer.slice(0, split.index);
        buffer = buffer.slice(split.index + split[0].length);
        assert.doesNotMatch(frame, privateFields);
        if (!/^data:/mu.test(frame)) continue;
        assert.equal(/^event:\s*(.*)$/mu.exec(frame)?.[1], name);
        return JSON.parse(/^data:\s*(.*)$/mu.exec(frame)[1]);
      }
    }
    const { ticket, image, expiresAt } = await next('qr');
    assert.ok(ticket && images.get(image) && Number.isFinite(Date.parse(expiresAt)));
    const expect = async status => assert.deepEqual(await next('status'), { status });
    return { ticket, image, ...images.get(image), expect, cancel: () => reader.cancel() };
  }
  return { open, request, verify, pending, checks, origin };
}

test('loading the page and rejecting foreign origins or arbitrary paths never starts login', options, async t => {
  const { request, origin, pending } = await fixture(t);
  const page = await request('/', { method: 'GET' });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/u);
  assert.doesNotMatch(await page.text(), privateFields);
  for (const headers of [{ origin }, { origin: 'https://example.invalid', 'X-Mask-Page': '1' }]) {
    assert.ok((await request(bindPath, { headers })).status >= 400);
  }
  assert.ok((await request(bindPath + '/unknown')).status >= 400);
  assert.equal(pending.size, 0);
});

test('two tabs verify in reverse order, keep leading zeroes and retire terminal tickets', options, async t => {
  const { open, verify, checks } = await fixture(t);
  const [a, b] = await Promise.all([open(), open()]);
  assert.notEqual(a.ticket, b.ticket);
  assert.notEqual(a.image, b.image);
  a.onVerify();
  b.onVerify();
  await Promise.all([a.expect('verify_required'), b.expect('verify_required')]);
  for (const [tab, pin] of [[b, '0092'], [a, '0007']]) {
    const response = await verify(tab.ticket, pin);
    assert.equal(response.status, 202);
    assert.doesNotMatch(await response.text(), privateFields);
    await tab.expect('waiting');
    assert.deepEqual(tab.pins, [pin]);
  }
  b.resolve({ connected: true });
  await b.expect('connecting');
  await b.expect('connected');
  a.resolve({ expired: true });
  await a.expect('expired');
  for (const tab of [a, b]) {
    assert.ok((await verify(tab.ticket, '1234')).status >= 400);
    assert.ok(checks.every(({ path, key }) => key && key !== tab.ticket && !path.includes(tab.ticket)));
  }
  assert.equal(checks.length, 2);
});

test('closing one tab aborts only its own pending login and retires its ticket', options, async t => {
  const { open, verify, checks } = await fixture(t);
  const [a, b] = await Promise.all([open(), open()]);
  const aborted = once(a.signal, 'abort', { signal: t.signal });
  await a.cancel();
  await aborted;
  assert.ok((await verify(a.ticket, '1234')).status >= 400);
  assert.equal(checks.length, 0);
  assert.equal(b.signal.aborted, false);
  b.resolve({ alreadyConnected: true });
  await b.expect('already_bound');
});
