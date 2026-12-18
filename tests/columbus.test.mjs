import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCompanyClient } from '../plugins/xmy-mask-native/company.mjs';
import * as columbusRuntime from '../plugins/xmy-mask-native/columbus.mjs';
import { createOpcClient } from '../plugins/xmy-mask-native/opc.mjs';

const tours = { id: 'app_fixture_tours', name: '哥伦布', is_virtual_human: true };
const capabilityId = 'opc/' + tours.id;
const wechatOwner = { accountId: 'bot', fromUserId: 'wechat-owner', sessionKey: 'agent:mask:wx:bot:direct:wechat-owner' };
const columbus = {
  origin: 'https://opc.example.invalid', companyId: 'example-company',
};
const prompt = '帮我找个长沙出发的云南亲子团，人均 5000 左右';
const poster = 'https://cdn.example.invalid/yunnan.png';

test('Columbus reads a rotated Gateway dotenv token even when the running process inherited the old token', () => {
  const state = mkdtempSync(join(tmpdir(), 'columbus-token-'));
  const envFile = join(state, '.env');
  const startupEnv = { XMY_MASK_OPC_TOKEN: 'fixture-first' };
  try {
    assert.equal(columbusRuntime.readColumbusToken(state, startupEnv), 'fixture-first');
    writeFileSync(envFile, 'XMY_MASK_OPC_TOKEN="fixture-first"\n');
    assert.equal(columbusRuntime.readColumbusToken(state, startupEnv), 'fixture-first');
    writeFileSync(envFile, 'XMY_MASK_OPC_TOKEN="fixture-next"\n');
    assert.equal(columbusRuntime.readColumbusToken(state, startupEnv), 'fixture-next');
    writeFileSync(envFile, 'XMY_MASK_OPC_TOKEN=\n');
    assert.equal(columbusRuntime.readColumbusToken(state, startupEnv), undefined);
    writeFileSync(envFile, 'OTHER_SETTING=unchanged\n');
    assert.equal(columbusRuntime.readColumbusToken(state, startupEnv), 'fixture-first');
  } finally {
    unlinkSync(envFile);
    rmdirSync(state);
  }
});

test('optional DNS-over-HTTPS is used for the configured poster host only and supplies addresses to the native downloader', async () => {
  const host = 'poster.example.invalid';
  const requests = [];
  assert.equal(typeof columbusRuntime.createColumbusPosterLookup, 'function');
  const lookupPoster = columbusRuntime.createColumbusPosterLookup({ host, endpoint: 'https://dns.example.invalid/resolve' }, async (url, options) => {
    requests.push({ url, options });
    return Response.json({ Status: 0, Answer: [{ type: 5, data: 'cdn.example.invalid.' }, { type: 1, data: '203.0.113.7' }] });
  });
  assert.deepEqual(await lookupPoster(host, { all: true }), [{ address: '203.0.113.7', family: 4 }]);
  assert.equal(requests[0].url.searchParams.get('name'), host);
  assert.equal(requests[0].url.searchParams.get('type'), 'A');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(new Headers(requests[0].options.headers).has('authorization'), false);
  assert.ok((await lookupPoster('localhost', { all: true })).length);
  assert.equal(requests.length, 1);
});

function stream(events) {
  const wire = events.map(([name, data]) => `event: ${name}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`).join('');
  const bytes = new TextEncoder().encode(': keep-alive\r\n\r\n' + wire);
  let offset = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + 7));
      offset = Math.min(offset + 7, bytes.length);
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

function company(responses, input = {}) {
  const calls = [];
  const fetchImpl = async (url, request) => {
    const method = request.method ?? 'GET';
    const body = request.body === undefined ? undefined : JSON.parse(request.body);
    calls.push({ url, ...request, method, headers: new Headers(request.headers), body });
    if (method === 'GET' && url === columbus.origin + '/api/v1/studio/apps') {
      return Response.json([tours]);
    }
    assert.ok(responses.length, 'Unexpected downstream call');
    const next = responses.shift();
    return next instanceof Response ? next : Response.json(next);
  };
  const opc = createOpcClient(columbus, () => 'opc-fixture', fetchImpl);
  const client = createCompanyClient({ wechatOwner, opc, fetchImpl, ...input });
  return { calls, client };
}

test('a paired WeChat connection gets the Columbus capability without a company principal binding', async () => {
  const { client, calls } = company([]);
  const result = await client.list();
  assert.equal(result.status, 'ok');
  assert.equal(result.capabilities[0].id, capabilityId);
  assert.equal(result.capabilities[0].name, tours.name);
  assert.equal(result.capabilities[0].delivery, 'wechat');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, columbus.origin + '/api/v1/studio/apps');
  assert.equal(calls[0].headers.get('x-opc-company-id'), columbus.companyId);
  assert.equal(calls[0].headers.get('authorization'), 'Bearer opc-fixture');
  const absent = company([], { wechatOwner: undefined });
  assert.deepEqual((await absent.client.list()).capabilities, []);
  assert.equal(absent.calls.length, 0);
});

test('authorized Columbus dispatch sends the original text and merges only final text and final image media', async () => {
  const content = '云南亲子团 · 1 月 18 日出发 · ￥4980';
  const { client, calls } = company([stream([
    ['status', { content: 'Internal progress' }],
    ['workflow_step', { content: 'Internal result', media: [{ type: 'image', url: 'https://cdn.example.invalid/internal.png' }] }],
    ['final_summary', { message_id: 'final-a', content: '', media: [{ type: 'image', url: poster, mime_type: 'image/png' }] }],
    ['final_summary_chunk', { message_id: 'final-a', delta: '云南亲子团 · ' }],
    ['final_summary_chunk', { message_id: 'final-a', delta: '1 月 18 日出发 · ￥4980' }],
    ['final_summary', { message_id: 'final-a', content, media: [{ type: 'image', url: poster, mime_type: 'image/png' }] }],
    ['final_summary_chunk', { message_id: 'final-a', delta: '￥4980' }],
    ['final_summary', { message_id: 'internal', content: 'Invisible data', data_only: true }],
    ['final_summary_chunk', { message_id: 'internal', delta: 'Still invisible' }],
    ['final_summary', { message_id: 'final-b', content: '儿童价格以库存为准。' }],
    ['done', { ok: true, answer: 'Not customer output', message_id: 'final-b' }],
  ])]);
  const original = '  ' + prompt + '\n';
  assert.deepEqual(await client.dispatch(capabilityId, original, 'turn-1'), {
    action: 'completed', reply: content + '\n\n儿童价格以库存为准。', mediaUrls: [poster],
    mediaHints: new Map([[poster, { source: content }]]),
  });
  assert.equal(calls.length, 2);
  const [catalog, chat] = calls;
  assert.equal(catalog.url, columbus.origin + '/api/v1/studio/apps');
  assert.equal(chat.method, 'POST');
  assert.equal(chat.url, columbus.origin + '/api/v1/studio/chat/stream');
  assert.equal(chat.redirect, 'error');
  assert.equal(chat.headers.get('accept'), 'text/event-stream');
  assert.equal(chat.headers.get('x-opc-company-id'), columbus.companyId);
  assert.equal(chat.headers.get('authorization'), 'Bearer opc-fixture');
  assert.deepEqual(chat.body, { app_id: tours.id, message: original });
});

test('OPC keeps poster associations across grouped snapshots and never pairs flat images by order', async () => {
  const other = 'https://cdn.example.invalid/second.png';
  const unrelated = 'https://cdn.example.invalid/unknown.png';
  const image = url => ({ type: 'image', url });
  const first = '长沙出发，亲子团 4980 元';
  const second = '杭州出发，双飞 5990 元';
  const { client } = company([stream([
    ['workflow_step', { final_output: true, status: 'completed', role: 'assistant', message_id: 'final',
      content: JSON.stringify([{ text: first, media: [{ ...image(poster), title: '云南亲子' }] }]) }],
    ['final_summary', { message_id: 'final', display_messages: [{ content: first }, { content: second }],
      content_media: [{ content: second, media: [image(other)] }, { content: first, media: [image(poster)] },
        { data_only: true, content: '后台数据', media: [image('https://cdn.example.invalid/hidden')] }],
      media: [image(unrelated)] }],
    ['done', { ok: true, media: [image(poster)] }],
  ])]);
  const result = await client.dispatch(capabilityId, prompt, 'grouped');
  assert.equal(result.reply, first + '\n\n' + second);
  assert.deepEqual(result.mediaUrls, [poster, unrelated, other]);
  assert.deepEqual(result.mediaHints.get(poster), { label: '云南亲子', source: first });
  assert.deepEqual(result.mediaHints.get(other), { source: second });
  assert.equal(result.mediaHints.has(unrelated), false);
});

test('an updated summary cannot relabel a previous product or a shared image', async () => {
  const changed = 'https://cdn.example.invalid/changed.jpg';
  const shared = 'https://cdn.example.invalid/shared.jpg';
  const image = url => ({ type: 'image', url });
  const { client } = company([stream([
    ['final_summary', { message_id: 'route', content: '长沙团', media: [image(poster)] }],
    ['final_summary', { message_id: 'route', content: '杭州团', media: [image(changed)] }],
    ['final_summary', { message_id: 'more', display_messages: [
      { content: '昆明团', media: [{ ...image(shared), title: '昆明' }] },
      { content: '丽江团', media: [image(shared)] },
    ] }],
    ['done', { ok: true }],
  ])]);
  const result = await client.dispatch(capabilityId, prompt, 'replacement');
  assert.equal(result.reply, '杭州团\n\n昆明团\n\n丽江团');
  assert.deepEqual(result.mediaUrls, [changed]);
  assert.deepEqual(result.viewOnly, [{ url: shared, image: true }]);
  assert.deepEqual(result.mediaHints.get(changed), { source: '杭州团' });
});

test('Columbus uses the completed marked workflow output when the stream omits a final summary', async () => {
  const internal = 'https://cdn.example.invalid/internal.png';
  const visible = ['workflow_step', {
    role: 'assistant', status: 'completed', final_output: true, message_id: 'visible',
    node_type: 'knowledge',
    content: JSON.stringify([{ text: '陕西两日游，可查询团期。', attachments: [{ kind: 'image', src: poster }] }]), media: [],
    customer: { input: 'private input' }, data: { other_media: [{ type: 'image', url: internal }] },
  }];
  const events = [
    ['workflow_step', { role: 'assistant', status: 'completed', message_id: 'internal', content: '内部节点' }],
    ['workflow_step', { role: 'assistant', status: 'processing', final_output: true, message_id: 'running', content: '生成中' }],
    visible,
  ];
  const fallback = company([stream([...events, ['done', { ok: true }]])]);
  assert.deepEqual(await fallback.client.dispatch(capabilityId, prompt, 'workflow-final'), {
    action: 'completed', reply: '陕西两日游，可查询团期。', mediaUrls: [poster],
  });
  const primary = company([stream([
    ...events,
    ['final_summary', { message_id: 'authoritative', content: '以最终确认的陕西线路为准。' }],
    ['done', { ok: true }],
  ])]);
  assert.deepEqual(await primary.client.dispatch(capabilityId, prompt, 'primary-final'), {
    action: 'completed', reply: '以最终确认的陕西线路为准。',
  });
  const failed = company([stream([...events, ['done', { ok: false }]])]);
  assert.deepEqual(await failed.client.dispatch(capabilityId, prompt, 'workflow-failed'), { action: 'unavailable' });
});

test('Columbus joins a starting summary with new deltas and forwards a requested follow-up question', async () => {
  const { client } = company([stream([
    ['final_summary', { message_id: 'result', content: '目前可以查' }],
    ['final_summary_chunk', { message_id: 'result', delta: '寒假档期。' }],
    ['workflow_pending_input', { question: '孩子几岁，预计哪天出发？' }],
    ['done', { ok: true }],
  ])]);
  assert.deepEqual(await client.dispatch(capabilityId, prompt, 'turn-2'), {
    action: 'needs_input', reply: '目前可以查寒假档期。\n\n孩子几岁，预计哪天出发？',
  });
});

test('a text-only Columbus summary keeps the completed poster from the same final message', async () => {
  const { client } = company([stream([
    ['workflow_step', { role: 'assistant', status: 'completed', final_output: true,
      message_id: 'final', media: [{ type: 'image', url: poster }] }],
    ['final_summary', { message_id: 'final', content: '云南亲子团，4980 元。', media: [] }],
    ['done', { ok: true }],
  ])]);
  assert.deepEqual(await client.dispatch(capabilityId, prompt, 'turn-matching-poster'), {
    action: 'completed', reply: '云南亲子团，4980 元。', mediaUrls: [poster],
  });
});

test('Columbus preserves an explicit no-match answer and rejects failed or unfinished streams', async () => {
  const noMatch = '没有找到符合这个预算的团期。';
  const summary = ['final_summary', { message_id: 'final', content: noMatch }];
  const { client } = company([stream([summary, ['done', { ok: true }]])]);
  assert.deepEqual(await client.dispatch(capabilityId, prompt, 'turn-3'), { action: 'completed', reply: noMatch });
  for (const events of [[summary], [summary, ['error', { message: 'stack: internal' }], ['done', { ok: false }]]]) {
    const bad = company([stream(events)]);
    assert.deepEqual(await bad.client.dispatch(capabilityId, prompt, 'turn-4'), { action: 'unavailable' });
  }
});

test('another paired WeChat connection can use the same configured Columbus capability', async () => {
  const other = company([stream([
    ['final_summary', { message_id: 'final', content: '云南亲子团，4980 元。' }],
    ['done', { ok: true }],
  ])], {
    wechatOwner: { accountId: 'other-bot', fromUserId: 'other-peer', sessionKey: 'agent:mask:wx:other-bot:direct:other-peer' },
  });
  assert.equal((await other.client.list()).capabilities[0].id, capabilityId);
  assert.deepEqual(await other.client.dispatch(capabilityId, prompt, 'turn-5'), {
    action: 'completed', reply: '云南亲子团，4980 元。',
  });
  assert.equal(other.calls.length, 2);
  assert.deepEqual(other.calls[1].body, { app_id: tours.id, message: prompt });
});

test('Columbus reports an OPC credential failure independently of WeChat pairing', async () => {
  const { client } = company([Response.json({ detail: 'Unauthorized' }, { status: 401 })]);
  assert.deepEqual(await client.dispatch(capabilityId, prompt, 'turn-6'), { action: 'provider_unauthorized' });
});

test('another authorized company ability still uses the existing JSON invoke contract', async () => {
  const binding = { principalId: 'company-owner', accountId: 'bot', peerId: 'wechat-owner' };
  const { client, calls } = company([{ action: 'invoke', level: 2 }, { reply: '文件摘要' }], {
    endpoint: 'https://auth.example.invalid', credential: 'authorization-service-fixture', binding,
  });
  assert.deepEqual(await client.dispatch('document-summary', '总结文档', 'turn-7'), {
    action: 'completed', reply: '文件摘要',
  });
  assert.equal(calls[1].url, 'https://auth.example.invalid/v1/mask/professional:invoke');
  assert.equal(calls[1].headers.get('x-opc-company-id'), null);
  assert.equal(calls[1].body.context, '总结文档');
});
