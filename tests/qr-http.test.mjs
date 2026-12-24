import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createWechatBindHandler } from '../plugins/xmy-mask-native/weixin/qr-http.mjs';

const raw = { connected: true, accountId: 'private-bot', userId: 'private-peer', botToken: 'private-token' };
const sensitive = /private-|botToken|accountId|userId|001234/u;
const options = { timeout: 8_000 };

async function fixture(t, overrides = {}) {
  const sessions = new Map();
  const calls = [];
  const handler = createWechatBindHandler({
    workbench: { bound() {} },
    scope: () => ({ client: { connect: { scopes: ['operator.admin'] } },
      gatewayMethodDispatchAllowed: true, revalidate: async () => {} }),
    async start({ signal, onVerify }) {
      const qrContent = 'mock-qr-' + randomUUID();
      const { promise: result, resolve, reject } = Promise.withResolvers();
      const pins = [];
      sessions.set(qrContent, { signal, onVerify, resolve, reject, pins });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      return { qrContent, requestMs: 12, result, verify(code) { pins.push(code); } };
    },
    async connect(value, assertCurrent) {
      await assertCurrent();
      calls.push(value);
      return value.alreadyConnected ? 'already_bound' : 'connected';
    },
    ...overrides,
  });
  const server = createServer(handler).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/mask/wechat/bind`;
  const request = (path = '', init = {}) => fetch(base + path, { signal: t.signal, ...init });
  async function open() {
    const response = await request('', { method: 'POST',
      headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mobile: '139' + '0'.repeat(8) }) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/u);
    assert.match(response.headers.get('server-timing'), /^load;dur=\d+, weixin;dur=12$/u);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function next(event) {
      for (;;) {
        const boundary = /\r?\n\r?\n/u.exec(buffer);
        if (!boundary) {
          const { value, done } = await reader.read();
          assert.equal(done, false, 'stream ended before ' + event);
          buffer += value;
          continue;
        }
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        assert.doesNotMatch(frame, sensitive);
        if (!/^data:/mu.test(frame)) continue;
        assert.equal(/^event:\s*(.*)$/mu.exec(frame)?.[1], event);
        return JSON.parse(/^data:\s*(.*)$/mu.exec(frame)[1]);
      }
    }
    const { id, qrContent, status, expiresAt, bindKey } = await next('qr');
    assert.ok(bindKey);
    assert.ok(id && expiresAt && sessions.has(qrContent));
    assert.equal(status, 'waiting');
    async function expect(expected) {
      let data;
      do { data = await next('status'); } while (data.status === 'waiting');
      assert.deepEqual(data, { id, status: expected });
    }
    return { id, headers: { 'x-mask-bind-key': bindKey }, expect, cancel: () => reader.cancel(), ...sessions.get(qrContent) };
  }
  const unbind = init => fetch(new URL('/api/mask/wechat/unbind', base), { method: 'POST', signal: t.signal, ...init });
  return { request, open, sessions, calls, unbind };
}

test('unlink rejects invalid authority and cancels only the disconnected sender’s outstanding scans', options, async t => {
  const attached = [];
  const connect = Object.assign(async (login, assertCurrent) => {
    await assertCurrent();
    attached.push(login.userId);
    return 'connected';
  }, { async unbind(input, check, invalidate) {
    await check();
    invalidate(raw.userId);
    return 'unbound';
  } });
  const deps = { connect, workbench: { bound() {}, unbindTarget() {}, unbound() {} } };
  const { open, unbind } = await fixture(t, deps);
  const body = JSON.stringify({ mobile: '139' + '0'.repeat(8), robot_id: 'one', binding_event_id: randomUUID() });
  const headers = { 'Content-Type': 'application/json' };
  const revoked = await fixture(t, { ...deps, scope: () => ({ gatewayMethodDispatchAllowed: true,
    client: { connect: { scopes: ['operator.admin'] } }, hasCurrentClientAuthority: () => false }) });
  assert.equal((await revoked.unbind({ body, headers })).status, 403);
  assert.equal((await unbind({ body, headers: { ...headers, Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await unbind({ method: 'HEAD' })).status, 405);
  assert.equal((await unbind({ body })).status, 415);
  assert.equal((await unbind({ body: '{}', headers })).status, 400);
  const [stale, other] = await Promise.all([open(), open()]);
  assert.deepEqual(await (await unbind({ headers, body })).json(), { ok: true, status: 'unbound' });
  stale.resolve(raw);
  await stale.expect('cancelled');
  other.resolve({ ...raw, userId: 'other' });
  await other.expect('connecting');
  await other.expect('connected');
  const fresh = await open();
  fresh.resolve(raw);
  await fresh.expect('connecting');
  await fresh.expect('connected');
  assert.deepEqual(attached, ['other', raw.userId]);
});

test('only an authorized HEAD can prepare the module without opening a ticket', options, async t => {
  let calls = 0;
  const prepare = () => { calls++; };
  const { request, sessions } = await fixture(t, { prepare });
  const head = { method: 'HEAD' };
  const denied = await fixture(t, { prepare, scope: () => null });
  assert.equal((await denied.request('', head)).status, 403);
  const revoked = await fixture(t, { prepare, scope: () => ({
    client: { connect: { scopes: ['operator.admin'] } }, gatewayMethodDispatchAllowed: true,
    hasCurrentClientAuthority: () => false,
  }) });
  assert.equal((await revoked.request('', head)).status, 403);
  assert.equal((await request()).status, 405);
  assert.equal((await request('/' + randomUUID(), head)).status, 405);
  assert.equal(calls, 0);
  const ready = await request('', head);
  assert.equal(ready.status, 204);
  assert.match(ready.headers.get('allow'), /POST/u);
  assert.equal(calls, 1);
  assert.equal(sessions.size, 0);
});

test('bind rejects non-admins before creating a QR and hides unknown sessions', options, async t => {
  const denied = await fixture(t, { scope: () => ({ client: { connect: { scopes: ['operator.write'] } },
    gatewayMethodDispatchAllowed: true, revalidate: async () => {} }) });
  assert.equal((await denied.request('', { method: 'POST' })).status, 403);
  assert.equal((await denied.request('/' + randomUUID())).status, 403);
  assert.equal(denied.sessions.size, 0);
  const { request } = await fixture(t);
  assert.equal((await request('/' + randomUUID())).status, 404);
});

test('a mobile ticket requires a configured workbench and accepts no authority overrides', options, async t => {
  const { request, sessions } = await fixture(t, { workbench: undefined });
  const post = body => request('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const mobile = '139' + '0'.repeat(8);
  for (const invalid of [null, 0, Number(mobile), '', ' ' + mobile, '86' + mobile, mobile + 'x', [mobile]]) {
    assert.equal((await post({ mobile: invalid })).status, 400);
  }
  assert.equal((await post({ mobile, robot_id: 'other' })).status, 400);
  for (const prefix of ['', '+86', '0086']) {
    assert.equal((await post({ mobile: prefix + mobile })).status, 503);
  }
  assert.equal(sessions.size, 0);
});

test('even the gateway cannot open an anonymous or browser-initiated ticket', options, async t => {
  const { request, sessions } = await fixture(t);
  for (const body of [undefined, '{}']) {
    assert.equal((await request('', { method: 'POST', body })).status, 400);
  }
  assert.equal((await request('', { method: 'POST', headers: { Origin: 'https://example.invalid' },
    body: JSON.stringify({ mobile: '139' + '0'.repeat(8) }) })).status, 403);
  assert.equal(sessions.size, 0);
});

test('parallel binds isolate QR, PIN, status and final credentials', options, async t => {
  const log = [];
  const { open, request, calls } = await fixture(t, { logger: { info: line => log.push(line) } });
  const [a, b] = await Promise.all([open(), open()]);
  assert.notEqual(a.id, b.id);
  a.onVerify();
  await a.expect('verify_required');
  assert.equal((await request('/' + a.id, { headers: b.headers })).status, 404);
  assert.equal((await request('/' + a.id + '/verify', { method: 'POST', headers: b.headers, body: '{"code":"1234"}' })).status, 404);
  for (const [session, status] of [[a, 'verify_required'], [b, 'waiting']]) {
    const response = await request('/' + session.id, { headers: session.headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id: session.id, status });
  }
  const pin = await request('/' + a.id + '/verify', {
    method: 'POST', headers: { ...a.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '001234' }),
  });
  assert.equal(pin.status, 202);
  assert.doesNotMatch(await pin.text(), sensitive);
  assert.deepEqual(a.pins, ['001234']);
  assert.deepEqual(b.pins, []);
  a.resolve(raw);
  await a.expect('connecting');
  await a.expect('connected');
  assert.deepEqual(calls, [raw]);
  b.resolve({ alreadyConnected: true });
  await b.expect('already_bound');
  assert.deepEqual(calls, [raw]);
  assert.deepEqual(log, ['Mask WeChat QR provider=confirmed result=connected',
    'Mask WeChat QR provider=binded_redirect result=already_bound']);
});

test('provider errors are redacted and cannot trigger binding', options, async t => {
  const { open, calls } = await fixture(t);
  const login = await open();
  login.reject(new Error('private-token'));
  await login.expect('failed');
  assert.deepEqual(calls, []);
});

test('a different operator cannot reuse a ticket and a client cannot pick the destination', options, async t => {
  let profileId = 'owner';
  const { open, request, sessions } = await fixture(t, { scope: () => ({
    client: { authenticatedUserProfile: { profileId }, connect: { scopes: ['operator.admin'] } },
    gatewayMethodDispatchAllowed: true,
  }) });
  assert.equal((await request('', { method: 'POST', body: '{"accountId":"old"}' })).status, 400);
  assert.equal(sessions.size, 0);
  const login = await open();
  profileId = 'different';
  assert.equal((await request('/' + login.id, { headers: login.headers })).status, 404);
  login.resolve({ expired: true });
  await login.expect('expired');
});

test('expiry and a disconnected client stop pending logins', options, async t => {
  const expiring = await fixture(t, { ttlMs: 150 });
  const expired = await expiring.open();
  await expired.expect('expired');
  assert.ok(expired.signal.aborted);
  const remaining = await fixture(t);
  const closed = await remaining.open();
  const aborted = once(closed.signal, 'abort', { signal: t.signal });
  await closed.cancel();
  await aborted;
  assert.deepEqual([...remaining.calls, ...expiring.calls], []);
});
