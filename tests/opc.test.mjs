import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpcClient } from '../plugins/xmy-mask-native/opc.mjs';

const server = { origin: 'https://testserver-opc.xmy.club', companyId: 'fixture-company' };
const apps = ['copy', 'design'].map(id => ({ id, is_virtual_human: true, name: id, mode: 'agent' }));
const demo = { demo_open: true, captcha_image: false, username: 'example', password: 'fixture' };
const login = { access_token: 'renewed', company_id: server.companyId, username: demo.username };
const stream = () => new Response('event: done\ndata: {"ok":true,"answer":"完成"}\n\n',
  { headers: { 'content-type': 'text/event-stream' } });
const fail = status => new Response(null, { status });

test('concurrent expired OPC calls share one login, preserve identifiers and use in-memory token until rotation', async () => {
  let source = 'expired';
  const requests = [], chats = [];
  const client = createOpcClient(server, () => source, async (url, options) => {
    const path = new URL(url).pathname;
    requests.push(path);
    assert.equal(options.redirect, 'error');
    if (path.endsWith('/demo-config')) return Response.json(demo);
    if (path.endsWith('/login')) {
      assert.deepEqual(JSON.parse(options.body), { username: demo.username, password: demo.password });
      assert.equal(options.headers.Authorization, undefined);
      return Response.json(login);
    }
    if (path.endsWith('/apps')) return Response.json(apps);
    const auth = options.headers.Authorization;
    chats.push({ auth, id: options.headers['X-OPC-Client-Request-ID'], body: options.body });
    return auth === 'Bearer expired' ? fail(401) : stream();
  });
  const list = await client.list();
  assert.equal(list.capabilities.length, 2);
  const call = ({ id }, i) => client.dispatch(id, '需求 ' + i, 'request-' + i, { sessionKey: 'wx' });
  const results = await Promise.all(list.capabilities.map(call));
  assert.deepEqual(results.map(r => r.reply), ['完成', '完成']);
  await call(list.capabilities[0], 2);
  assert.equal(chats.at(-1).auth, 'Bearer renewed');
  for (const path of ['/login', '/demo-config']) assert.equal(requests.filter(p => p.endsWith(path)).length, 1);
  for (const request of chats.filter(c => c.auth === 'Bearer expired')) {
    assert.ok(chats.some(c => c.auth === 'Bearer renewed' && c.id === request.id && c.body === request.body));
  }
  assert.doesNotMatch(JSON.stringify({ list, results }), /renewed|fixture|expired/);
  source = 'manual';
  await call(list.capabilities[1], 3);
  assert.equal(chats.at(-1).auth, 'Bearer manual');
});

test('one refresh for directory 401, no login outside demo or when captcha or tenant changes', async () => {
  for (const [config, advertised, signedIn, expected, calls] of [
    [server, demo, login, 'ok', 4],
    [server, { ...demo, demo_open: false }, login, 'provider_unauthorized', 2],
    [server, { ...demo, captcha_image: true }, login, 'provider_unauthorized', 2],
    [server, demo, { ...login, company_id: 'other' }, 'provider_unauthorized', 3],
    [{ ...server, origin: 'https://other.example.invalid' }, demo, login, 'provider_unauthorized', 1],
  ]) {
    let count = 0;
    const client = createOpcClient(config, () => 'old', async (url, options) => {
      count++;
      if (url.endsWith('/demo-config')) return Response.json(advertised);
      if (url.endsWith('/login')) return Response.json(signedIn);
      return options.headers.Authorization === 'Bearer renewed' ? Response.json(apps) : fail(401);
    });
    assert.equal((await client.list()).status, expected);
    assert.equal(count, calls);
  }
});

test('no second execution on a broken stream, forbidden request or service failure', async () => {
  for (const [response, expected] of [
    [fail(403), 'forbidden'], [fail(503), 'unavailable'],
    [new Response('event: chunk\ndata: {"delta":"partial"}\n\n', { headers: { 'content-type': 'text/event-stream' } }), 'unavailable'],
  ]) {
    const paths = [];
    const client = createOpcClient(server, () => 'token', async url => {
      paths.push(new URL(url).pathname);
      return url.endsWith('/apps') ? Response.json(apps) : response;
    });
    assert.deepEqual(await client.dispatch('opc/copy', '写文案', 'request', { sessionKey: 'wx' }), { action: expected });
    assert.deepEqual(paths, ['/api/v1/studio/apps', '/api/v1/studio/chat/stream']);
  }
});

test('one test-app conversation runs in order and starts fresh when the WeChat owner changes', async () => {
  const fresh = [], first = Promise.withResolvers(), release = Promise.withResolvers();
  const client = createOpcClient(server, () => 'token', async (url, options) => {
    if (url.endsWith('/apps')) return Response.json(apps);
    fresh.push(options.headers['X-OPC-Fresh-Context']);
    if (fresh.length === 1) { first.resolve(); await release.promise; }
    return stream();
  });
  const call = sessionKey => client.dispatch('opc/copy', '再短一点', crypto.randomUUID(), { sessionKey });
  const a = call('a');
  await first.promise;
  const b = call('b');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fresh.length, 1);
  release.resolve();
  await Promise.all([a, b]);
  await call('b');
  await call('a');
  assert.deepEqual(fresh, ['true', 'true', undefined, 'true']);
});
