import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as forward } from 'node:http';
import { test } from 'node:test';
import { bindPath, createWechatBindHandler, unbindPath } from '../plugins/xmy-mask-native/weixin/qr-http.mjs';
import { createWechatPage } from '../services/wechat-page/server.mjs';

const options = { timeout: 10_000 };
const privateFields = /fixture-secret|private-qr|qrContent|bindKey|"id"\s*:|mobile|13900000/u;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

const publicOrigin = 'https://msk.xmy.club';

async function fixture(t, { publish = false, proxy = false, bindToken = '', workbench, unbind } = {}) {
  const pending = new Map(), checks = [];
  const token = 'fixture-secret-' + randomUUID();
  // Exercise the actual binding protocol, replacing only Tencent login and account registration.
  async function connect(login, assertCurrent, notify) {
    await assertCurrent();
    await notify?.({ accountId: login.accountId, senderId: login.userId });
    return 'connected';
  }
  connect.unbind = unbind;
  const handler = createWechatBindHandler({
    workbench, connect,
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
  });
  const gatewayUrl = await listen(t, createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
    if (req.url.endsWith('/verify')) checks.push({ path: req.url, key: req.headers['x-mask-bind-key'] });
    return handler(req, res);
  }));
  const images = new Map();
  const local = await listen(t, createWechatPage({ gatewayUrl, token, bindToken, publicOrigin: publish ? publicOrigin : '', renderQr(text) {
    const image = 'data:image/png;base64,' + Buffer.from(randomUUID()).toString('base64');
    images.set(image, pending.get(text));
    return image;
  } }));
  // Simulate the HTTPS terminator on loopback. No request goes to the public domain.
  const target = proxy ? await listen(t, createServer((req, res) => {
    const { 'test-host': host = 'msk.xmy.club', 'test-proto': scheme = 'https', ...rest } = req.headers;
    const upstream = forward(local + req.url, {
      method: req.method, headers: { ...rest, host, 'x-forwarded-proto': scheme },
    }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  })) : local;
  const origin = proxy ? publicOrigin : local;
  const headers = { origin, 'X-Mask-Page': '1' };
  const request = (path, init) => fetch(target + path, { method: 'POST', headers, signal: t.signal, ...init });
  const verify = (ticket, code) => request(bindPath + '/verify', {
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket, code }),
  });
  async function open(init) {
    const response = await request(bindPath, init);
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
  return { open, request, verify, pending, checks, origin, local };
}

test('only a configured HTTPS origin can use the public page, never a forwarded host hint', options, async t => {
  const disabled = await fixture(t, { proxy: true });
  assert.equal((await disabled.request('/', { method: 'GET' })).status, 403);
  assert.equal((await disabled.request(bindPath, { headers: {
    origin: publicOrigin, 'X-Mask-Page': '1', 'X-Forwarded-Host': '127.0.0.1',
  } })).status, 403);
  assert.equal(disabled.pending.size, 0);
  const { request, pending, local } = await fixture(t, { publish: true, proxy: true });
  const pageHeaders = { 'X-Mask-Page': '1' };
  assert.equal((await request('/', { method: 'GET', headers: { 'test-host': 'elsewhere.invalid' } })).status, 403);
  for (const asset of ['/', '/page.css', '/page.mjs', '/events.mjs']) {
    const reply = await request(asset, { method: 'GET' });
    assert.equal(reply.status, 200);
    assert.doesNotMatch(await reply.text(), privateFields);
  }
  assert.equal((await request(bindPath, { method: 'HEAD', headers: pageHeaders })).status, 204);
  for (const headers of [
    pageHeaders, { origin: publicOrigin }, { ...pageHeaders, origin: local }, { ...pageHeaders, origin: 'null' },
    { ...pageHeaders, origin: 'http://msk.xmy.club' },
    { ...pageHeaders, origin: 'https://msk.xmy.club.invalid' },
    { ...pageHeaders, origin: publicOrigin, 'test-proto': 'http' },
    { ...pageHeaders, origin: publicOrigin, 'test-host': 'elsewhere.invalid', 'X-Forwarded-Host': 'msk.xmy.club' },
  ]) {
    assert.equal((await request(bindPath, { headers })).status, 403);
  }
  assert.equal((await fetch(local + bindPath, { method: 'POST', headers: { ...pageHeaders, origin: publicOrigin } })).status, 403);
  assert.equal((await fetch(local + bindPath, { method: 'POST', headers: { ...pageHeaders, origin: local }, body: '{}' })).status, 400);
  assert.equal((await fetch(local + bindPath, { method: 'HEAD', headers: pageHeaders })).status, 204);
  assert.equal(pending.size, 0);
});

test('bad public origins stop startup before serving requests', () => {
  for (const origin of ['http://msk.xmy.club', publicOrigin + '/path', 'https://user@msk.xmy.club', publicOrigin + '?q=1']) {
    assert.throws(() => createWechatPage({ gatewayUrl: 'http://127.0.0.1:18789', publicOrigin: origin }));
  }
});

test('only the authenticated workbench backend may submit a phone and use its verification ticket', options, async t => {
  const records = [];
  const bindToken = 'fixture-secret-' + randomUUID();
  const headers = { Authorization: 'Bearer ' + bindToken, 'Content-Type': 'application/json; charset=utf-8' };
  const workbench = { bound: event => records.push(event) };
  const params = { proxy: true, publish: true, bindToken, workbench };
  const { open, request, verify, pending } = await fixture(t, params);
  const page = { 'X-Mask-Page': '1', origin: publicOrigin, 'Content-Type': 'application/json' };
  const phones = ['+86', '0086'].map((p, i) => p + '139' + '0'.repeat(7) + i);
  const phone = mobile => ({ headers, body: JSON.stringify({ mobile }) });
  for (const invalid of [page, { ...headers, ...page }, { ...headers, Authorization: 'Bearer ' + randomUUID() }, {}]) {
    const reply = await request(bindPath, { ...phone(phones[0]), headers: invalid });
    assert.ok([400, 403].includes(reply.status));
  }
  const disabled = await fixture(t, { ...params, bindToken: '' });
  assert.equal((await disabled.request(bindPath, phone(phones[0]))).status, 403);
  const unavailable = await fixture(t, { ...params, workbench: undefined });
  assert.equal((await unavailable.request(bindPath, phone(phones[0]))).status, 503);
  assert.equal((await request(bindPath, { headers, body: '{}' })).status, 400);
  assert.equal(pending.size, 0);

  const pin = ticket => request(bindPath + '/verify', { headers, body: JSON.stringify({ ticket, code: '0091' }) });
  const [a, b, web] = await Promise.all([open(phone(phones[0])), open(phone(phones[1])), open()]);
  a.onVerify();
  web.onVerify();
  await Promise.all([a.expect('verify_required'), web.expect('verify_required')]);
  assert.equal((await verify(a.ticket, '1234')).status, 404);
  assert.equal((await pin(web.ticket)).status, 404);
  assert.equal((await pin(a.ticket)).status, 202);
  await a.expect('waiting');
  assert.deepEqual(a.pins, ['0091']);
  assert.deepEqual(records, []);
  web.resolve({ expired: true });
  await web.expect('expired');
  for (const [tab, name] of [[b, 'second'], [a, 'first']]) {
    tab.resolve({ connected: true, accountId: name, userId: name + '-peer' });
    await tab.expect('connecting');
    await tab.expect('connected');
  }
  const duplicate = await open(phone(phones[0]));
  duplicate.resolve({ alreadyConnected: true });
  await duplicate.expect('already_bound');
  const expired = await open(phone(phones[1]));
  expired.resolve({ expired: true });
  await expired.expect('expired');
  assert.deepEqual(records, [
    { mobile: phones[1], accountId: 'second', senderId: 'second-peer' },
    { mobile: phones[0], accountId: 'first', senderId: 'first-peer' },
  ]);
});

test('only a server-authenticated workbench can unbind one exact confirmed binding through the proxy', options, async t => {
  const bindToken = 'fixture-secret-' + randomUUID();
  const headers = { Authorization: 'Bearer ' + bindToken, 'Content-Type': 'application/json; charset=utf-8' };
  const record = { mobile: '+86139' + '0'.repeat(8), robot_id: 'wx-one', binding_event_id: randomUUID() };
  const body = JSON.stringify(record);
  const calls = [];
  const params = {
    publish: true, proxy: true, bindToken, workbench: { unbindTarget() {}, unbound() {} },
    async unbind(input, assertCurrent) {
      await assertCurrent();
      calls.push(input);
      return 'unbound';
    },
  };
  const { request, pending } = await fixture(t, params);
  const page = { 'X-Mask-Page': '1', origin: publicOrigin, 'Content-Type': 'application/json' };
  for (const invalid of [page, { ...headers, origin: publicOrigin }, { ...headers, Authorization: 'Bearer wrong' }, {}]) {
    assert.equal((await request(unbindPath, { headers: invalid, body })).status, 403);
  }
  const disabled = await fixture(t, { ...params, bindToken: '' });
  assert.equal((await disabled.request(unbindPath, { headers, body })).status, 403);
  assert.equal((await request(unbindPath, { headers, method: 'GET' })).status, 403);
  assert.equal((await request(unbindPath + '?id=1', { headers, body })).status, 404);
  assert.equal((await request(unbindPath, { headers: { Authorization: headers.Authorization }, body })).status, 415);
  assert.equal((await request(unbindPath, { headers, body: '{' })).status, 400);
  for (const input of [{ mobile: record.mobile }, { ...record, binding_event_id: '' }, { ...record, extra: true }]) {
    assert.equal((await request(unbindPath, { headers, body: JSON.stringify(input) })).status, 400);
  }
  assert.deepEqual(calls, []);
  const reply = await request(unbindPath, { headers, body });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await reply.json(), { ok: true, status: 'unbound' });
  assert.deepEqual(calls, [record]);
  assert.equal(pending.size, 0);
});

test('unbind only returns known gateway outcomes and strips private values', options, async t => {
  const token = 'fixture-secret-' + randomUUID(), bindToken = 'fixture-secret-' + randomUUID();
  const body = JSON.stringify({ mobile: '139' + '0'.repeat(8), robot_id: 'wx-one', binding_event_id: randomUUID() });
  let upstream;
  const gatewayUrl = await listen(t, createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.equal(req.url, '/api/mask/wechat/unbind');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    assert.equal(req.headers.origin, undefined);
    assert.deepEqual(JSON.parse(raw), JSON.parse(body));
    res.writeHead(upstream.status, { 'Content-Type': 'application/json', 'X-Internal': token });
    res.end(upstream.data);
  }));
  const local = await listen(t, createWechatPage({ gatewayUrl, token, bindToken }));
  const request = () => fetch(local + unbindPath, {
    method: 'POST', headers: { Authorization: 'Bearer ' + bindToken, 'Content-Type': 'application/json' }, body,
  });
  for (const [status, expected] of [
    [200, { ok: true, status: 'unbound' }], [400, { error: 'invalid_request' }], [403, { error: 'forbidden' }],
    [409, { error: 'binding_mismatch' }], [503, { error: 'workbench_unavailable' }], [503, { error: 'disconnect_unconfirmed' }],
  ]) {
    upstream = { status, data: JSON.stringify({ ...expected, token, body }) };
    const reply = await request();
    assert.equal(reply.status, status);
    assert.equal(reply.headers.get('x-internal'), null);
    assert.deepEqual(await reply.json(), expected);
  }
  for (const [status, data] of [[409, token], [409, JSON.stringify({ error: token })], [503, '{"error":"forbidden"}'],
    [200, '{"ok":true}'], [200, '{"ok":false,"status":"unbound"}'], [500, '{}']]) {
    upstream = { status, data };
    const reply = await request();
    assert.equal(reply.status, 502);
    assert.doesNotMatch(await reply.text(), privateFields);
  }
});

test('the page preserves only the existing waiting heartbeat without forwarding private comments', options, async t => {
  const id = randomUUID();
  const qr = { id, bindKey: 'fixture-secret', qrContent: 'private-qr', expiresAt: new Date().toISOString() };
  const gatewayUrl = await listen(t, createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: qr\ndata: ' + JSON.stringify(qr) + '\n\n: fixture-secret\n\n: wait');
    res.end('ing\n\nevent: status\ndata: ' + JSON.stringify({ id, status: 'expired' }) + '\n\n');
  }));
  const origin = await listen(t, createWechatPage({ gatewayUrl, token: 'fixture-secret', renderQr: () => 'image' }));
  const reply = await fetch(origin + bindPath, { method: 'POST', headers: { origin, 'X-Mask-Page': '1' } });
  const stream = await reply.text();
  assert.match(stream, /event: qr\ndata: .+\n\n: waiting\n\nevent: status\ndata: \{"status":"expired"\}/u);
  assert.doesNotMatch(stream, privateFields);
});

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

for (const proxy of [false, true]) {
  test(`two ${proxy ? 'public' : 'local'} tabs verify in reverse order and retire tickets`, options, async t => {
    await checkConcurrentTabs(t, proxy);
  });
}

async function checkConcurrentTabs(t, proxy) {
  const { open, verify, checks, request } = await fixture(t, { publish: proxy, proxy });
  const [a, b] = await Promise.all([open(), open()]);
  assert.notEqual(a.ticket, b.ticket);
  assert.notEqual(a.image, b.image);
  a.onVerify();
  b.onVerify();
  await Promise.all([a.expect('verify_required'), b.expect('verify_required')]);
  const foreign = await request(bindPath + '/verify', {
    headers: { 'X-Mask-Page': '1', origin: 'https://elsewhere.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: a.ticket, code: '0000' }),
  });
  assert.equal(foreign.status, 403);
  assert.equal(checks.length, 0);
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
}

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
