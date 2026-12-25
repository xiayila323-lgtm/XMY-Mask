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

test('OPC names resolve only against the current virtual directory, sharing its cache and refresh', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const matches = ['旅行产品 哥伦步', '设计师 达纷奇', '资料管理师 备多芬', '活动策划师 丘比特会玩',
    '朋友圈运营 伊莉莎圈', '朋友圈运营 伊莉莎圈', '旅游顾问 小明', '业务方案 旅游 行程'];
  let auth = 'first', requests = 0;
  const client = createOpcClient(server, () => auth, async url => {
    assert.ok(url.endsWith('/apps'));
    requests++;
    const items = matches.map((name, i) => ({ name, id: 'v' + requests + '_' + i, is_virtual_human: true }));
    return Response.json([...items, { name: '哥伦布', id: 'hidden', is_virtual_human: false }]);
  });
  const names = ['哥伦布', '设计师 达纷奇', '贝多芬', '丘比特', '小明'];
  const results = await Promise.all(names.map(name => client.resolveName(name)));
  assert.deepEqual(results.map(r => r.id), ['opc/v1_0', 'opc/v1_1', 'opc/v1_2', 'opc/v1_3', 'opc/v1_6']);
  assert.equal((await client.resolveName('达芬奇')).id, 'opc/v1_1');
  assert.equal((await client.resolveName('旅行产品 哥伦步')).id, 'opc/v1_0');
  assert.equal((await client.resolveName('旅行产品 哥伦布')).id, 'opc/v1_0');
  assert.equal((await client.resolveName('设计师 达芬奇')).id, 'opc/v1_1');
  for (const name of ['朋友圈运营 伊莉莎圈', '伊莉莎圈']) {
    const result = await client.resolveName(name);
    assert.equal(result.action, 'ambiguous_capability');
    assert.equal(result.candidates.length, 2);
  }
  for (const name of ['哥伦', '旅游', '行程', '小', '不存在']) assert.equal((await client.resolveName(name)).action, 'denied');
  assert.equal((await client.list()).capabilities.length, matches.length);
  assert.equal(requests, 1);
  t.mock.timers.tick(60_001);
  assert.equal((await client.resolveName('哥伦布')).id, 'opc/v2_0');
  auth = 'other';
  assert.equal((await client.resolveName('哥伦布')).id, 'opc/v3_0');
  assert.equal(requests, 3);
});

test('a cancelled name lookup or credential change cannot reuse stale directory entries', async () => {
  const first = Promise.withResolvers();
  let auth = 'first';
  const client = createOpcClient(server, () => auth, async (url, init) => {
    assert.ok(url.endsWith('/apps'));
    if (init.headers.Authorization === 'Bearer first') return first.promise;
    return Response.json([{ name: '旅行产品 哥伦步', id: 'current', is_virtual_human: true }]);
  });
  const cancelled = new AbortController();
  const wait = client.resolveName('哥伦布', cancelled.signal);
  const old = client.resolveName('哥伦布');
  cancelled.abort();
  await assert.rejects(wait, { name: 'AbortError' });
  auth = 'new';
  assert.equal((await client.resolveName('哥伦布')).id, 'opc/current');
  first.resolve(Response.json([{ name: '旅行产品 哥伦步', id: 'stale', is_virtual_human: true }]));
  assert.equal((await old).id, undefined);
  assert.equal((await client.resolveName('哥伦布')).id, 'opc/current');
});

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

test('OPC cannot dispatch a partial image set, an unverified original or a stale request', async () => {
  for (const scenario of ['503', 'missing', 'wrong-size', 'stale', 'cancel', 'denied']) {
    const controller = new AbortController();
    const events = [];
    let current = true;
    const client = createOpcClient(server, () => 'token', async url => {
      if (url.endsWith('/apps')) return Response.json(apps);
      if (!url.includes('/uploads/media?')) { events.push('chat'); return stream(); }
      events.push('upload');
      const media = { url: 'https://media.invalid/' + events.length };
      if (events.length === 3) {
        if (scenario === '503') return fail(503);
        if (scenario === 'missing') return Response.json({ media: { preview_url: media.url } });
        if (scenario === 'wrong-size') media.size = 1234;
        if (scenario === 'stale') current = false;
        if (scenario === 'cancel') controller.abort();
      }
      return Response.json({ media }, { status: 201 });
    });
    const request = client.dispatch(scenario === 'denied' ? 'opc/missing' : 'opc/design', '参考第二张改第一张', 'edit', {
      sessionKey: 'one', signal: controller.signal,
      prepareImages() {
        events.push('read');
        return {
          verify() { if (!current) throw Error('stale'); },
          images: [1, 2].map(i => ({ mime: 'image/png', read: () => Buffer.from([i]) })),
        };
      },
    });
    if (scenario === 'cancel') await assert.rejects(request, { name: 'AbortError' });
    else assert.deepEqual(await request, { action: scenario === 'denied' ? 'denied' : 'image_upload_failed' });
    assert.deepEqual(events, scenario === 'denied' ? [] : ['read', 'upload', 'upload']);
  }
});

test('OPC revalidates ownership on upload login renewal and never offers an echoed input as a result', async () => {
  for (const stale of [false, true]) {
    const calls = [];
    let renewed = false;
    const client = createOpcClient(server, () => 'old', async (url, options) => {
      if (url.endsWith('/apps')) return Response.json(apps);
      if (url.endsWith('/demo-config')) return Response.json(demo);
      if (url.endsWith('/login')) { renewed = true; return Response.json(login); }
      if (url.includes('/uploads/media?')) {
        calls.push(options.headers.Authorization);
        return renewed ? Response.json({ media: { url: 'https://media.invalid/source' } }) : fail(401);
      }
      calls.push('chat');
      return new Response('event: done\ndata: {"ok":true,"media":[{"type":"image","url":"https://media.invalid/source"}]}\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    });
    const result = await client.dispatch('opc/design', '修图', 'edit', { sessionKey: 'wx',
      prepareImages: () => ({
        images: [{ mime: 'image/png', read: () => Buffer.from('fixture') }],
        verify() { if (stale && renewed) throw Error('owner changed'); },
      }),
    });
    assert.deepEqual(calls, stale ? ['Bearer old'] : ['Bearer old', 'Bearer renewed', 'chat']);
    assert.deepEqual(result, { action: stale ? 'image_upload_failed' : 'empty' });
  }
});

test('company facts are read from one configured OPC collection without login or Studio headers', async () => {
  const settings = { ...server, knowledgeBaseId: '42' };
  const requests = [];
  const client = createOpcClient(settings, () => assert.fail('unexpected credential access'), async (url, options) => {
    requests.push({ url, ...options, body: JSON.parse(options.body) });
    return Response.json({ dataset_id: '42', records: [
      { document_name: '平台概况', content: ' 一段有来源的说明 ', media: ['private'], retrieval_trace: 'private' },
      { title: '条款', content: '长'.repeat(1700) }, ...Array(4).fill({ content: '其他' }),
    ] });
  });
  for (const query of ['', '客户 13800000000', '客户 138 0000 0000', 'a@example.org',
    '订单号 XMY2026122112349 结算', '订单号：ABC123', 'api_key=example_test 主理人权益', '对话\n第二行', 'https://example.org', 'x'.repeat(181)]) {
    assert.equal((await client.searchKnowledge(query)).status, 'invalid_query');
  }
  assert.equal(requests.length, 0);
  const result = await client.searchKnowledge(' 享梦游是什么 ');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, server.origin + '/api/v1/knowledge-bases/42/search');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].redirect, 'error');
  assert.deepEqual(requests[0].headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(requests[0].body, { query: '享梦游是什么', top_k: 4 });
  assert.equal(result.status, 'ok');
  assert.equal(result.sources.length, 4);
  assert.deepEqual(result.sources[0], { title: '平台概况', text: '一段有来源的说明' });
  assert.equal(result.sources[1].truncated, true);
  assert.equal(result.sources[1].text.length, 1600);
});

test('knowledge search distinguishes missing configuration, empty matches, failure and cancellation', async () => {
  for (const knowledgeBaseId of [undefined, '', '0', '42/../43', '-1']) {
    assert.equal(createOpcClient({ ...server, knowledgeBaseId }).searchKnowledge, undefined);
  }
  const settings = { ...server, knowledgeBaseId: '42' };
  for (const [response, status] of [
    [Response.json({ dataset_id: 42, records: [] }), 'no_match'],
    [Response.json({ dataset_id: 43, records: [{ content: 'foreign' }] }), 'unavailable'],
    [Response.json({ dataset_id: 42, records: [{}] }), 'unavailable'],
    [new Response('internal', { status: 403 }), 'forbidden'],
    [new Response('internal', { status: 502 }), 'unavailable'],
    [new Response('not JSON'), 'unavailable'],
  ]) {
    const client = createOpcClient(settings, undefined, async () => response);
    assert.deepEqual(await client.searchKnowledge('主理人权益'), { status });
  }
  const stop = new AbortController();
  const client = createOpcClient(settings, undefined, async () => {
    stop.abort();
    return Response.json({ dataset_id: 42, records: [{ content: 'cancelled' }] });
  });
  await assert.rejects(client.searchKnowledge('结算', stop.signal), { name: 'AbortError' });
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

test('OPC includes queue time in its deadline and cannot submit an expired order later', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const chats = [];
  const client = createOpcClient(server, () => 'token', async (url, { headers }) => {
    if (url.endsWith('/apps')) return Response.json(apps);
    const id = headers['X-OPC-Client-Request-ID'];
    chats.push(id);
    if (id === 'first') await first.promise;
    if (id === 'second') await second.promise;
    return stream();
  });
  const call = id => client.dispatch('opc/copy', '需求', id, { sessionKey: id });
  const a = call('first'), b = call('second'), c = call('expired');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(chats, ['first']);
  t.mock.timers.tick(240_000);
  first.resolve();
  assert.equal((await a).action, 'completed');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(chats, ['first', 'second']);
  t.mock.timers.tick(240_000);
  assert.deepEqual(await b, { action: 'timeout', timeoutPhase: 'total' });
  assert.deepEqual(await c, { action: 'timeout', timeoutPhase: 'queue' });
  assert.equal((await call('fresh')).action, 'completed');
  second.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(chats, ['first', 'second', 'fresh']);
});
