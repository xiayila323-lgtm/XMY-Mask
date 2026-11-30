import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin, { readOpcDocs } from '../plugins/xmy-mask-opc-docs/index.mjs';

const expectedUrl = 'https://testserver-opc.xmy.club/knowledge-api-docs';
const html = '<html><head><title>知识库 API 文档 - OPC HUB</title></head><body><main><h1>调用约定</h1><script>ignoreMe()</script><p>知识库 ID &amp; 来源</p></main></body></html>';
const htmlResponse = (text) => new Response(text, { headers: { 'content-type': 'text/html; charset=utf-8' } });

test('the registered tool is optional and is only exposed to mask', () => {
  let factory;
  let metadata;
  plugin.register({ registerTool(value, options) { factory = value; metadata = options; } });
  assert.equal(factory({ agentId: 'main' }), null);
  assert.equal(factory({ agentId: 'developer' }), null);
  assert.equal(factory({}), null);
  assert.equal(factory({ agentId: 'mask' }).name, 'xmy_opc_read_docs');
  assert.equal(metadata.optional, true);
});

test('the reader requests the fixed HTTPS documentation path with redirects disabled', async () => {
  const result = await readOpcDocs({}, async (url, options) => {
    assert.equal(url, expectedUrl);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    assert.equal(Object.keys(options.headers).join(','), 'accept');
    return htmlResponse(html);
  });
  assert.deepEqual(result, {
    status: 'ok',
    source: expectedUrl,
    document: '调用约定\n知识库 ID & 来源',
  });
});

test('arguments that try to supply another target are rejected before network access', async () => {
  for (const args of [{ url: 'https://other.invalid/' }, { path: '/api/v1/knowledge-bases' }, { method: 'POST' }, []]) {
    const result = await readOpcDocs(args, () => assert.fail('network request was attempted'));
    assert.equal(result.status, 'invalid_arguments');
  }
});

test('errors, redirects, wrong pages and oversized responses produce no document', async () => {
  const responses = [
    () => new Response(null, { status: 301 }),
    () => new Response('unauthorized', { status: 403 }),
    () => htmlResponse('<html><title>Sign in</title><main>should stay private</main></html>'),
    () => htmlResponse(html + 'a'.repeat(150000)),
    () => { throw Error('sensitive connection details'); },
  ];
  for (const respond of responses) {
    const result = await readOpcDocs({}, respond);
    assert.deepEqual(result, { status: 'unavailable', source: expectedUrl });
  }
});
