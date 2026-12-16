import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import maskPlugin, { weixinAdmission, trustedToolContext } from '../plugins/xmy-mask-native/index.mjs';
import { createCompanyClient } from '../plugins/xmy-mask-native/company.mjs';
import { openJournal } from '../plugins/xmy-mask-native/journal.mjs';

const binding = { accountId: 'qa-alpha', peerId: 'qa-owner-alpha', principalId: 'qa-company-alpha' };
const channel = 'openclaw-weixin';
const authorizedTool = { agentId: 'mask', messageChannel: channel, agentAccountId: binding.accountId, requesterSenderId: binding.peerId };

test('only the exact enrolled WeChat account and peer may enter a dedicated Mask gateway', () => {
  const context = { channelId: channel, accountId: binding.accountId, senderId: binding.peerId };
  assert.equal(weixinAdmission({ isGroup: false }, context, binding), undefined);
  assert.deepEqual(weixinAdmission({ isGroup: false }, { ...context, senderId: 'other' }, binding), { handled: true });
  assert.deepEqual(weixinAdmission({ isGroup: true }, context, binding), { handled: true });
  assert.deepEqual(weixinAdmission({}, context, undefined), { handled: true });
  assert.equal(weixinAdmission({}, { channelId: 'webchat' }, binding), undefined);
  assert.equal(trustedToolContext(authorizedTool, binding), true);
  assert.equal(trustedToolContext({ ...authorizedTool, agentId: 'main' }, binding), false);
  assert.equal(trustedToolContext({ ...authorizedTool, agentAccountId: 'other' }, binding), false);
  assert.equal(trustedToolContext({ ...authorizedTool, requesterSenderId: undefined }, binding), false);
});

test('native Gateway can apply an action policy to the WeChat reminder tool', () => {
  const tools = new Map();
  const services = [];
  maskPlugin.register({
    pluginConfig: { binding, proactive: {} },
    on() {},
    registerService(service) { services.push(service); },
    registerTool(factory, { name }) { tools.set(name, factory(authorizedTool)); },
  });
  assert.deepEqual(services.map(service => service.id), ['xmy-mask-reminders']);
  const { required, properties: { action } } = tools.get('xmy_mask_notifications').parameters;
  assert.ok(required.includes('action'));
  assert.equal(action.type, 'string');
  assert.deepEqual(action.enum, ['status', 'configure', 'add', 'cancel']);
});

function company(responses) {
  const calls = [];
  const client = createCompanyClient({
    endpoint: 'https://example.invalid', credential: 'test-scoped-credential', binding,
    fetchImpl: async (url, args) => {
      calls.push({ url, body: JSON.parse(args.body), options: args });
      const data = responses.shift();
      assert.ok(data, 'Unexpected downstream call');
      return new Response(JSON.stringify(data.body ?? data), { status: data.status ?? 200 });
    },
  });
  return { calls, client };
}

test('missing company configuration exposes no capabilities and makes no speculative dispatch', async () => {
  const client = createCompanyClient({ binding, fetchImpl: () => assert.fail('unexpected network use') });
  assert.deepEqual(await client.list(), { status: 'unconfigured', capabilities: [] });
  assert.deepEqual(await client.dispatch('unknown', 'query', 'request-1'), { action: 'unconfigured' });
});

test('professional permission is checked by the server and a level-3 decision can only create a verified handoff', async () => {
  const denied = company([{ action: 'denied' }]);
  assert.deepEqual(await denied.client.dispatch('company-capability', 'request', 'r1'), { action: 'denied' });
  assert.equal(denied.calls.length, 1);
  const allowed = company([{ action: 'invoke', level: 3 }]);
  assert.deepEqual(await allowed.client.dispatch('company-capability', 'request', 'r1'), { action: 'denied' });
  assert.equal(allowed.calls.length, 1);
  const handoff = company([{ action: 'handoff', level: 3 }, { taskId: 'company-task', url: 'https://example.invalid/task' }]);
  assert.deepEqual(await handoff.client.dispatch('company-capability', 'request', 'r1'), {
    action: 'handoff', taskId: 'company-task', url: 'https://example.invalid/task',
  });
  assert.match(handoff.calls[1].url, /miniapp-tasks/);
  assert.equal(handoff.calls[1].body.principalId, binding.principalId);
  assert.equal(handoff.calls[1].body.source, 'wechat');
  assert.equal(handoff.calls[1].options.redirect, 'error');
  const missingReceipt = company([{ action: 'handoff', level: 3 }, {}]);
  assert.deepEqual(await missingReceipt.client.dispatch('company-capability', 'request', 'r1'), { action: 'unavailable' });
});

test('capture deduplicates, survives restart, and refuses to mark an event sent on a different acknowledgment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmy-native-journal-'));
  let journal = openJournal(dir, binding.principalId);
  try {
    const id = journal.record('message.in', 'provider-id', 'password=private-test 手机 13800138000').id;
    assert.equal(journal.record('message.in', 'provider-id', 'different').duplicate, true);
    assert.match(journal.pending()[0].content, /已隐藏/);
    assert.doesNotMatch(journal.pending()[0].content, /private-test|13800138000/);
    journal.close();
    journal = openJournal(dir, binding.principalId);
    assert.equal(journal.pending()[0].id, id);
    assert.deepEqual(await journal.flush(async () => ({ id: 'other' })), { status: 'retry', sent: 0 });
    assert.deepEqual(await journal.flush(async (row) => ({ id: row.id })), { status: 'ok', sent: 1 });
    assert.deepEqual(journal.pending(), []);
    assert.throws(() => openJournal(dir, 'other-principal'), /belongs to another/);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
