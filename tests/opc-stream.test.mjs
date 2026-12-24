import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { readOpcResult } from '../plugins/xmy-mask-native/columbus.mjs';
import { createCompanyClient } from '../plugins/xmy-mask-native/company.mjs';
import { createOpcClient } from '../plugins/xmy-mask-native/opc.mjs';

const image = { type: 'image', url: 'https://cdn.example.invalid/photo.png' };
const doc = { type: 'file', name: '介绍.pptx', url: 'https://cdn.example.invalid/intro.pptx' };
const final = { message_id: 'one', role: 'assistant', status: 'completed', final_output: true };
const done = ['done', { ok: true }];
const parse = (...events) => readOpcResult(new Response(events.map(([name, data]) =>
  `event: ${name}\ndata: ${JSON.stringify(data)}`).join('\n\n')).body);

function streamingClient(t, { waitForHeaders = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const server = { origin: 'https://opc.example.invalid', companyId: 'company' };
  const client = createOpcClient(server, () => 'fixture', async (url, { signal, headers }) => {
    if (url.endsWith('/apps')) return Response.json([{ id: 'app', is_virtual_human: true, name: 'app' }]);
    const request = { signal, fresh: headers['X-OPC-Fresh-Context'] };
    requests.push(request);
    if (waitForHeaders) return new Promise((_, reject) => {
      request.fail = reject;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const body = new ReadableStream({
      start(controller) {
        request.emit = block => controller.enqueue(new TextEncoder().encode(block + '\n\n'));
        request.fail = error => controller.error(error);
      },
      cancel() { request.cancelled = true; },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  const call = (signal, options) => client.dispatch('opc/app', '需求', crypto.randomUUID(), { sessionKey: 'wx', signal, ...options });
  return { call, requests };
}

function imageDispatch(fetchImpl, options) {
  const opc = createOpcClient({ origin: 'https://opc.example.invalid', companyId: 'company' },
    () => 'fixture', (url, init) => url.endsWith('/apps')
      ? Response.json([{ id: 'app', is_virtual_human: true, name: 'app' }]) : fetchImpl(url, init));
  const wechatOwner = { sessionKey: 'wx', accountId: 'one', fromUserId: 'peer' };
  return createCompanyClient({ opc, wechatOwner }).dispatch('opc/app', '修图', 'edit', {
    prepareImages: () => ({
      images: [{ mime: 'image/png', read: () => Buffer.from('fixture') }],
      verify: options.assertCurrent ?? (() => {}),
    }),
    ...options,
  });
}

test('OPC marks only the verified chat POST and hands off a live stream before reading the final result', async () => {
  const events = [];
  let source, released = false;
  const body = new ReadableStream({ start(controller) { source = controller; } });
  const result = imageDispatch(url => {
    if (url.includes('/uploads/media?')) {
      events.push('upload');
      return Response.json({ media: { url: 'https://media.invalid/source' } });
    }
    events.push('post');
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  }, {
    assertCurrent() {
      if (released) throw Error('tool invocation expired');
      events.push('verify');
    },
    onSubmit() { events.push('submit'); },
    onStreaming() {
      events.push('stream');
      released = true;
      return async () => {
        await setImmediate();
        events.push('verify owner');
      };
    },
  });
  await setImmediate();
  assert.deepEqual(events.filter(e => e !== 'verify'), ['upload', 'submit', 'post', 'stream']);
  assert.equal(events[events.indexOf('submit') - 1], 'verify');
  source.enqueue(new TextEncoder().encode('event: done\ndata: {"ok":true,"answer":"完成"}\n\n'));
  assert.deepEqual(await result, { action: 'completed', reply: '完成', submittedImageCount: 1 });
  assert.deepEqual(events.slice(-2), ['stream', 'verify owner']);
});

test('OPC distinguishes failed uploads, rejected chat requests and invalid response streams', async () => {
  for (const [phase, response, action] of [
    ['upload', new Response(null, { status: 503 }), 'image_upload_failed'],
    ['stale', null, 'image_upload_failed'],
    ['chat', new Response(null, { status: 401 }), 'provider_unauthorized'],
    ['chat', new Response(null, { status: 503 }), 'unavailable'],
    ['chat', Response.json({ ok: true }), 'unavailable'],
    ['chat', new Response(null, { headers: { 'content-type': 'text/event-stream' } }), 'unavailable'],
  ]) {
    const events = [];
    const result = await imageDispatch(url => {
      if (url.includes('/uploads/media?')) {
        events.push('upload');
        return phase === 'upload' ? response : Response.json({ media: { url: 'https://media.invalid/source' } });
      }
      events.push('post');
      return response;
    }, {
      assertCurrent() { if (phase === 'stale' && events.length) throw Error('ownership changed'); },
      onSubmit() { events.push('submit'); },
      onStreaming() { events.push('stream'); },
    });
    assert.deepEqual(result, { action });
    assert.deepEqual(events, phase === 'chat' ? ['upload', 'submit', 'post'] : ['upload']);
  }
});

test('OPC rejects stale results after either a handoff or a callback without a new verifier', async () => {
  for (const handoff of [true, false]) {
    let streaming = false, checked = false;
    const result = await imageDispatch(url => url.includes('/uploads/media?')
      ? Response.json({ media: { url: 'https://media.invalid/source' } })
      : new Response('event: done\ndata: {"ok":true,"answer":"完成"}\n\n',
        { headers: { 'content-type': 'text/event-stream' } }), {
      assertCurrent() {
        if (streaming) { checked = 'current'; throw Error('expired'); }
      },
      onStreaming() {
        streaming = true;
        if (handoff) return async () => { await setImmediate(); checked = 'owner'; throw Error('changed'); };
      },
    });
    assert.deepEqual(result, { action: 'unavailable' });
    assert.equal(checked, handoff ? 'owner' : 'current');
  }
});

test('cancelling the asynchronous result check releases the OPC queue without retaining the old owner', async t => {
  const { call, requests } = streamingClient(t);
  const controller = new AbortController();
  let checking = false;
  const first = call(controller.signal, {
    onStreaming: () => () => { checking = true; return new Promise(() => {}); },
  });
  await setImmediate();
  requests[0].emit('event: done\ndata: {"ok":true,"answer":"旧结果"}');
  const second = call();
  await setImmediate();
  assert.equal(checking, true);
  assert.equal(requests.length, 1);
  controller.abort(new Error('stopped'));
  await assert.rejects(first, controller.signal.reason);
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].fresh, 'true');
  requests[1].emit('event: done\ndata: {"ok":true,"answer":"新结果"}');
  assert.deepEqual(await second, { action: 'completed', reply: '新结果' });
});

test('OPC keeps a single stream beyond two minutes while workflow and agent events arrive', async t => {
  const { call, requests } = streamingClient(t);
  for (const event of ['workflow_route', 'workflow_step_chunk', 'chunk']) {
    const result = call();
    await setImmediate();
    const request = requests.at(-1);
    t.mock.timers.tick(180_000);
    request.emit(`event: ${event}\ndata: {"delta":"生成中"}`);
    await setImmediate();
    t.mock.timers.tick(180_000);
    assert.equal(request.signal.aborted, false);
    request.emit('event: done\ndata: {"ok":true,"answer":"完成"}');
    assert.deepEqual(await result, { action: 'completed', reply: '完成' });
  }
  t.mock.timers.tick(8 * 60_000);
  assert.deepEqual(requests.map(r => r.signal.aborted), [false, false, false]);
});

test('OPC bounds connection and empty streams without replaying either POST', async t => {
  for (const phase of ['connect', 'idle']) {
    const { call, requests } = streamingClient(t, { waitForHeaders: phase === 'connect' });
    const result = call();
    await setImmediate();
    t.mock.timers.tick(299_999);
    assert.equal(requests[0].signal.aborted, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await result, { action: 'timeout', timeoutPhase: phase });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, true);
    if (phase === 'idle') assert.equal(requests[0].cancelled, true);
    t.mock.timers.reset();
  }
});

test('OPC identifies native fetch timeouts before the local timer fires', async t => {
  for (const [phase, code] of [['connect', 'UND_ERR_HEADERS_TIMEOUT'], ['idle', 'UND_ERR_BODY_TIMEOUT']]) {
    const { call, requests } = streamingClient(t, { waitForHeaders: phase === 'connect' });
    const result = call();
    await setImmediate();
    requests[0].fail(new TypeError('fetch failed', { cause: { code } }));
    assert.deepEqual(await result, { action: 'timeout', timeoutPhase: phase });
    assert.equal(requests.length, 1);
    t.mock.timers.reset();
  }
});

test('OPC heartbeats cannot keep a stalled job alive or expose unfinished output', async t => {
  const { call, requests } = streamingClient(t);
  const result = call();
  await setImmediate();
  t.mock.timers.tick(90_000);
  requests[0].emit('event: chunk\ndata: {"delta":"未完成"}');
  await setImmediate();
  t.mock.timers.tick(240_000);
  requests[0].emit(': keepalive\n\nevent: ping\ndata: {}');
  await setImmediate();
  t.mock.timers.tick(60_000);
  assert.deepEqual(await result, { action: 'timeout', timeoutPhase: 'idle' });
  assert.equal(requests[0].cancelled, true);
  assert.equal(requests.length, 1);
});

test('OPC stops an endless event stream at the absolute limit', async t => {
  const { call, requests } = streamingClient(t);
  const result = call();
  await setImmediate();
  for (let i = 1; i < 8; i++) {
    t.mock.timers.tick(60_000);
    requests[0].emit('event: chunk\ndata: {"delta":"继续"}');
    await setImmediate();
  }
  t.mock.timers.tick(60_000);
  assert.deepEqual(await result, { action: 'timeout', timeoutPhase: 'total' });
  assert.equal(requests[0].cancelled, true);
  assert.equal(requests.length, 1);
});

test('cancelling queued or streaming OPC work preserves the same-app lock and caller abort reason', async t => {
  const { call, requests } = streamingClient(t);
  const active = new AbortController(), queued = new AbortController();
  const first = call(active.signal);
  await setImmediate();
  const second = call(queued.signal);
  await setImmediate();
  queued.abort(new Error('skip queued'));
  await assert.rejects(second, queued.signal.reason);
  const third = call();
  await setImmediate();
  assert.equal(requests.length, 1);
  active.abort(new Error('stop active'));
  await assert.rejects(first, active.signal.reason);
  await setImmediate();
  assert.equal(requests[0].cancelled, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].fresh, 'true');
  requests[1].emit('event: done\ndata: {"ok":true,"answer":"完成"}');
  assert.deepEqual(await third, { action: 'completed', reply: '完成' });
});

test('OPC agent text uses the completed response without echoing the streamed fragments', async () => {
  const chunks = [['chunk', { delta: '周末' }], ['chunk', { content: '看湘江' }]];
  assert.deepEqual(await parse(...chunks, done), { action: 'completed', reply: '周末看湘江' });
  assert.deepEqual(await parse(...chunks, ['done', { ok: true, answer: '周末看湘江落日。' }]),
    { action: 'completed', reply: '周末看湘江落日。' });
  assert.deepEqual(await parse(...chunks, ['workflow_step', { ...final, content: '最终稿' }], done),
    { action: 'completed', reply: '最终稿' });
  assert.deepEqual(await parse(...chunks), { action: 'unavailable' });
  assert.deepEqual(await parse(...chunks, ['done', { finished: true }]), { action: 'cancelled' });
});

test('OPC keeps files and images from the matching final workflow step and deduplicates media', async () => {
  const content = JSON.stringify([{ content: '演示稿已生成', media: [doc, image, doc] }]);
  const events = [
    ['workflow_step', { ...final, content, media: [image, { type: 'file', url: 'file:///private' }] }],
    ['workflow_step', { ...final, message_id: 'other', data_only: true, content: '内部信息' }],
  ];
  const media = { mediaUrls: [image.url], files: [{ name: doc.name, url: doc.url, mime: '' }] };
  assert.deepEqual(await parse(...events, done), { action: 'completed', reply: '演示稿已生成', ...media });
  assert.deepEqual(await parse(...events, ['final_summary', { message_id: 'one', content: '请查收' }], done),
    { action: 'completed', reply: '请查收', ...media });
  assert.deepEqual(await parse(...events, ['final_summary', { message_id: 'one', content: '请查收', media: [image] }], done),
    { action: 'completed', reply: '请查收', ...media });
});

test('OPC agent final display messages support nested output, file-only replies and questions', async () => {
  const completion = { ok: true, display_messages: [
    { role: 'user', content: '输入' }, { data_only: true, content: '内部数据' },
    { content: JSON.stringify([{ content: '结果', media: [image] }]) },
  ], content_media: [{ content: '备用文本', attachments: [doc] }], usage: { answer: '元数据' } };
  assert.deepEqual(await parse(['done', completion]), {
    action: 'completed', reply: '结果', mediaUrls: [image.url], files: [{ name: doc.name, url: doc.url, mime: '' }],
  });
  assert.deepEqual(await parse(['done', { ok: true, media: [doc] }]),
    { action: 'completed', files: [{ name: doc.name, url: doc.url, mime: '' }] });
  assert.deepEqual(await parse(['chunk', { media: [image] }], ['done', { ok: true, content: '请查收' }]),
    { action: 'completed', reply: '请查收', mediaUrls: [image.url] });
  assert.deepEqual(await parse(['workflow_pending_input', { question: '出发地？' }], ['done', { ok: true, question: '出发地？' }]),
    { action: 'needs_input', reply: '出发地？' });
});

test('OPC joins media split across summary deltas and done without copying internal data', async () => {
  const events = [
    ['final_summary', { message_id: 'one', content: '行程' }],
    ['final_summary_chunk', { message_id: 'one', delta: '详情', media: [image] }],
    ['final_summary_chunk', { message_id: 'one', media: [image] }],
  ];
  const output = { action: 'completed', reply: '行程详情', mediaUrls: [image.url] };
  const files = [{ url: doc.url, name: doc.name, mime: '' }];
  const meta = { media: [{ ...image, url: 'https://cdn.example.invalid/internal.png' }] };
  assert.deepEqual(await parse(...events, ['done', { ok: true, media: [doc], answer: '内部', meta }]),
    { ...output, files });
  assert.deepEqual(await parse(...events, ['done', { ok: true, message_id: 'one', media: [image, doc], meta }]),
    { ...output, files });
  assert.deepEqual(await parse(...events, ['done', { ok: true, message_id: 'other', media: [doc] }]), output);
  assert.deepEqual(await parse(...events, ['done', { ok: true, data_only: true, message_id: 'one', media: [doc] }]), output);
});

test('OPC falls back to the visible workflow text for the same attachment-only message', async () => {
  const step = ['workflow_step', { ...final, content: '最终稿' }];
  const summary = ['final_summary', { message_id: 'one', content: '', media: [image] }];
  const output = { action: 'completed', mediaUrls: [image.url] };
  assert.deepEqual(await parse(step, summary, done), { ...output, reply: '最终稿' });
  for (const attrs of [{ message_id: 'other' }, { status: 'processing' }, { final_output: false }]) {
    assert.deepEqual(await parse(['workflow_step', { ...step[1], ...attrs }], summary, done), output);
  }
});

test('visible attachments include named documents, text, audio and video without treating arbitrary links as files', async () => {
  const url = 'https://cdn.example.invalid/';
  const answer = await parse(['done', { ok: true, attachments: [
    { download_url: url + '1', file_name: '策划.docx' },
    { url: url + '2', mime: 'text/csv' },
    { url: url + 'clip.mp4', type: 'video' },
    { url: url + 'speech.mp3', kind: 'audio' },
    { url: url + 'homepage', type: 'link' },
    { url: url + 'hidden.docx', data_only: true },
  ] }]);
  assert.deepEqual(answer.files.map(x => x.name), ['策划.docx', '2', 'clip.mp4', 'speech.mp3']);
});

test('OPC hidden or unfinished results cannot leak via partial chunks or completion metadata', async () => {
  const partial = ['chunk', { delta: '内部数据' }];
  for (const event of [
    ['workflow_step', { ...final, final_output: false, content: '中间节点' }],
    ['final_summary', { message_id: 'one', data_only: true, content: '不可见' }],
  ]) {
    assert.deepEqual(await parse(partial, event, ['done', { ok: true, answer: '内部数据' }]), { action: 'empty' });
  }
  assert.deepEqual(await parse(['done', { ok: true, media: [
    { ...image, url: 'data:image/png,invalid' }, { ...doc, url: 'https://user:pw@cdn.example.invalid/private' },
  ] }]), { action: 'empty' });
});
