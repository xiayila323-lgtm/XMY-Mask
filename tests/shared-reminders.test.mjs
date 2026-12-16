import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import maskPlugin from '../plugins/xmy-mask-native/index.mjs';
import { consumeSharedReminderPermit, openProactive, openSharedProactive } from '../plugins/xmy-mask-native/proactive.mjs';
import { runReminders } from '../plugins/xmy-mask-native/weixin/reminders.mjs';
import { createSharedWechatResolver } from '../plugins/xmy-mask-native/weixin/shared-identities.mjs';

const now = Date.UTC(2026, 11, 1, 2);
const first = { accountId: 'robot-a', peerId: 'sender-a', principalId: 'principal-a', bindingVersion: 'first' };

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const state = realpathSync(mkdtempSync(join(temp, 'mask-reminders-')));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    assert.match(relative(temp, state), /^mask-reminders-[a-zA-Z0-9]+$/);
    rmSync(state, { recursive: true, force: true });
  });
  const workspace = join(state, 'files');
  mkdirSync(workspace);
  const directory = join(state, 'proactive');
  return {
    state, directory,
    open(binding) {
      const store = openProactive(directory, binding, workspace);
      stores.push(store);
      return store;
    },
    openShared(binding) {
      const store = openSharedProactive(state, { directory }, binding);
      stores.push(store);
      return store;
    },
  };
}

function remind(store, text) {
  store.configure({ enabled: true, quietStart: null, quietEnd: null });
  return store.add({ kind: 'reminder', dueAt: now, text, basis: '授权测试' }, now);
}

test('a reissued binding cannot claim reminders from an earlier binding version', async (t) => {
  const { open } = fixture(t);
  const original = open(first);
  const next = open({ ...first, bindingVersion: 'next' });
  remind(original, '旧版测试');

  next.configure({ enabled: true, quietStart: null, quietEnd: null });
  assert.deepEqual(next.status().events, []);
  const result = await next.tick(now, {
    hasContext: () => true,
    send() { assert.fail('Old reminder reached new binding'); },
  });
  assert.equal(result.status, 'idle');
});

test('reminder storage cannot cross principals even with the same raw transport identifiers', (t) => {
  const { open } = fixture(t);
  const original = open(first);
  const other = open({ ...first, principalId: 'principal-b' });
  const { id } = remind(original, '私人测试');
  assert.equal(other.cancel(id), false);
  assert.deepEqual(other.status().events, []);
  assert.equal(original.status().events[0].status, 'pending');
});

const second = { accountId: 'robot-b', peerId: 'sender-b', principalId: 'principal-b', bindingVersion: 'first' };
const channelId = 'openclaw-weixin';
const buildAgentSessionKey = ({ agentId, channel, accountId, peer }) => `agent:${agentId}:${channel}:${accountId}:direct:${peer.id}`;
function runSharedReminders({ state, cfg, buildAgentSessionKey, resolveAgentRoute, now, transmit, report }) {
  const resolve = createSharedWechatResolver({ stateDirectory: state, buildAgentSessionKey, resolveAgentRoute });
  return runReminders({
    state, cfg, current: () => cfg, resolve, now, report,
    async sendDurableMessageBatch({ channel, accountId, to, payloads }) {
      const receipt = await transmit({ channel, accountId, to, message: payloads[0].text });
      return { status: 'sent', results: [{ channel, ...receipt }] };
    },
  });
}
const json = (file, value) => writeFileSync(file, JSON.stringify(value));

function sharedFixture(t, { managed = false } = {}) {
  const scope = fixture(t);
  const { state, directory } = scope;
  const native = join(state, channelId);
  const accounts = join(native, 'accounts');
  mkdirSync(accounts, { recursive: true });
  const identityFile = join(state, 'identities.json');
  const cfg = {
    gateway: { bind: 'loopback', port: 21999 }, agents: { entries: managed ? { main: {}, mask: {} } : { mask: {} } },
    session: { dmScope: 'per-account-channel-peer' },
    plugins: { entries: { 'xmy-mask-native': { config: { identityFile, proactive: { directory } } } } },
  };
  if (managed) cfg.plugins.entries['xmy-mask-native'].config.managedAccountIds = [first.accountId, second.accountId];
  json(join(state, 'openclaw.json'), cfg);
  json(join(native, 'accounts.json'), [first.accountId, second.accountId]);
  const all = [first, second].map(({ peerId, ...binding }) => ({ channelId, fromUserId: peerId, ...binding }));
  const sessionOwners = all.map(binding => ({
    sessionKey: buildAgentSessionKey({ agentId: 'mask', channel: channelId, accountId: binding.accountId, peer: { id: binding.fromUserId } }),
    principalId: binding.principalId,
  }));
  function snapshot(bindings, revision) {
    json(identityFile, { revision, expiresAt: Date.now() + 60_000, bindings, sessionOwners });
  }
  snapshot(all, 1);
  for (const { accountId, peerId } of [first, second]) {
    json(join(accounts, accountId + '.json'), { userId: peerId, token: 'fixture-token-' + accountId });
    json(join(accounts, accountId + '.context-tokens.json'), { [peerId]: 'fixture-context-' + peerId });
  }
  return { ...scope, cfg, revokeSecond: () => snapshot(all.slice(0, 1), 2) };
}

function consume(state, identity, { message }, contextToken = 'fixture-context-' + identity.peerId) {
  const binding = {
    ...identity, fromUserId: identity.peerId,
    sessionKey: buildAgentSessionKey({ agentId: 'mask', channel: channelId, accountId: identity.accountId, peer: { id: identity.peerId } }),
  };
  return consumeSharedReminderPermit(state, { binding, contextToken, message });
}

test('the host scheduler uses the stock preflight and final send hook once, even across service reload', async t => {
  const { state, directory, cfg, openShared } = sharedFixture(t, { managed: true });
  const pluginConfig = cfg.plugins.entries['xmy-mask-native'].config;
  const routingSdkPath = join(state, 'routing.cjs');
  writeFileSync(routingSdkPath, [
    'const buildAgentSessionKey = ' + buildAgentSessionKey.toString() + ';',
    'exports.buildAgentSessionKey = buildAgentSessionKey;',
    'exports.resolveAgentRoute = params => ({ agentId: "mask", sessionKey: buildAgentSessionKey({ ...params, agentId: "mask" }) });',
  ].join('\n'));
  const delivery = join(state, 'channel-outbound.js');
  writeFileSync(delivery, 'exports.sendDurableMessageBatch = params => exports.transmit(params);');
  const sdk = (await import(pathToFileURL(delivery).href)).default;
  const stock = process.env.XMY_QR_TENCENT_DIST;
  if (stock) cfg.plugins.load = { paths: [dirname(stock)] };
  Object.assign(pluginConfig, { routingSdkPath, officialTransport: true, publicWorkspace: join(state, 'public') });
  mkdirSync(pluginConfig.publicWorkspace);
  const hooks = new Map();
  const warnings = [];
  const controller = new AbortController();
  function start() {
    let job;
    maskPlugin.register({
      config: cfg, pluginConfig,
      runtime: { state: { resolveStateDir: () => state }, config: { current: () => cfg }, agent: { session: {} } },
      on(name, handler) { hooks.set(name, handler); },
      registerHook() {}, registerTool() {},
      registerService(service) {
        assert.equal(service.apiVersion, 2);
        assert.equal(service.id, 'xmy-mask-reminders');
        service.start({
          config: cfg, stateDir: state, logger: { warn: message => warnings.push(message) },
          scheduler: { now: () => now, signal: controller.signal, schedule(task) { assert.equal(job, undefined); job = task; } },
        });
      },
    });
    assert.equal(job.everyMs, 60_000);
    return job.run;
  }
  const run = start();
  await run();
  assert.equal(existsSync(directory), false);
  const store = openShared(first);
  remind(store, stock ? '##### 本人提醒' : '本人提醒');
  const sent = [];
  sdk.transmit = async params => {
    const { accountId, channel, to, payloads, skipQueue, signal } = params;
    const event = { to, content: payloads[0].text, metadata: { accountId } };
    const sending = hooks.get('message_sending');
    const ctx = { channelId: channel, accountId };
    sent.push({ accountId, channel, to, payloads, skipQueue });
    assert.equal(signal, controller.signal);
    assert.equal(params.session, undefined);
    assert.deepEqual(await sending({ ...event, to: second.peerId }, ctx), { cancel: true });
    assert.equal(await sending(event, { ...ctx, conversationId: to }), undefined);
    assert.equal(await sending(event, ctx), undefined);
    assert.deepEqual(await sending(event, ctx), { cancel: true });
    return { status: 'sent', results: [{ channel, messageId: 'native-receipt' }] };
  };
  await Promise.all([run(), run()]);
  await start()();
  assert.equal(store.status().events[0].status, 'sent');
  assert.deepEqual(sent, [{ accountId: first.accountId, channel: channelId, to: first.peerId,
    payloads: [{ text: '本人提醒' }], skipQueue: true }]);
  assert.deepEqual(warnings, []);
  const pending = openShared(second);
  remind(pending, '停止后不发送');
  controller.abort();
  await run();
  assert.equal(pending.status().events[0].status, 'pending');
  assert.equal(sent.length, 1);
});

test('dedicated reminders retain their existing owner, route and completion proof', async t => {
  const { state, directory, cfg, open } = sharedFixture(t);
  const workspace = join(state, 'files');
  const { accountId, peerId } = first;
  const binding = { accountId, peerId };
  cfg.agents.entries.mask.workspace = workspace;
  cfg.plugins.entries['xmy-mask-native'].config = { binding, proactive: { directory, workspace } };
  json(join(state, channelId, 'accounts.json'), [accountId]);
  const store = open(binding);
  store.configure({ enabled: true, quietStart: null, quietEnd: null });
  store.add({ kind: 'completion', dueAt: now, text: '计划', artifact: 'plan.md', basis: '完成后通知' }, now);
  const sent = [];
  const run = () => runReminders({ state, cfg, now, current: () => cfg, async sendDurableMessageBatch(params) {
    sent.push(params.payloads);
    return { status: 'sent', results: [{ channel: channelId, messageId: 'accepted' }] };
  } });
  assert.deepEqual(await run(), []);
  cfg.bindings = [{ agentId: 'mask', match: { channel: channelId, accountId, peer: { kind: 'direct', id: peerId } } }];
  assert.equal((await run())[0].status, 'idle');
  writeFileSync(join(workspace, 'plan.md'), '正文');
  assert.equal((await run())[0].status, 'sent');
  assert.deepEqual(sent, [[{ text: '计划已生成。\n文件 plan.md' }]]);
});

test('ambiguous native results and missing final permits never cause a second attempt', async t => {
  for (const status of ['suppressed', 'failed', 'partial_failed', 'sent']) {
    const { state, cfg, openShared } = sharedFixture(t);
    const store = openShared(first);
    remind(store, '提醒');
    const resolve = createSharedWechatResolver({ stateDirectory: state, buildAgentSessionKey });
    let calls = 0;
    const run = () => runReminders({ state, cfg, current: () => cfg, resolve, now, async sendDurableMessageBatch() {
      calls++;
      if (status !== 'sent') consume(state, first, { message: '提醒' });
      return { status, results: status === 'suppressed' ? [] : [{ channel: channelId, messageId: 'ambiguous' }] };
    } });
    assert.equal((await run())[0].status, 'unconfirmed');
    assert.deepEqual(await run(), []);
    assert.equal(calls, 1);
  }
});

test('shared dispatch pairs separately queued reminders with exact native recipients', async (t) => {
  const { state, cfg, openShared } = sharedFixture(t);
  remind(openShared(first), 'A 的提醒');
  remind(openShared(second), 'B 的提醒');
  const sent = [];
  const results = await runSharedReminders({ state, cfg, buildAgentSessionKey, now, transmit: async payload => {
    const identity = payload.accountId === first.accountId ? first : second;
    assert.equal(consume(state, identity, payload), true);
    sent.push(payload);
    return { messageId: `fixture-${sent.length}` };
  } });
  assert.deepEqual(results.map(result => result.status), ['sent', 'sent']);
  assert.deepEqual(sent.map(({ accountId, to, message }) => [accountId, to, message]), [
    ['robot-a', 'sender-a', 'A 的提醒'], ['robot-b', 'sender-b', 'B 的提醒'],
  ]);
});

test('shared dispatch reloads authorization before delivering the next user reminder', async (t) => {
  const { state, cfg, openShared, revokeSecond } = sharedFixture(t);
  remind(openShared(first), 'A 的提醒');
  const secondStore = openShared(second);
  remind(secondStore, 'B 的提醒');
  const sent = [];
  await runSharedReminders({ state, cfg, buildAgentSessionKey, now, transmit: async payload => {
    assert.equal(consume(state, first, payload), true);
    sent.push(payload.to);
    revokeSecond();
    return { messageId: 'fixture' };
  } });
  assert.deepEqual(sent, [first.peerId]);
  assert.equal(secondStore.status().events[0].status, 'pending');
});

test('managed reminder delivery rechecks the native route on the same multi-agent Gateway', async t => {
  const { state, cfg, openShared } = sharedFixture(t, { managed: true });
  remind(openShared(first), 'A 的提醒');
  const secondStore = openShared(second);
  remind(secondStore, 'B 的提醒');
  let secondMoved = false;
  const sent = [];
  const outcomes = await runSharedReminders({
    state, cfg, buildAgentSessionKey, now,
    resolveAgentRoute({ channel, accountId, peer }) {
      const agentId = secondMoved && accountId === second.accountId ? 'main' : 'mask';
      return { agentId, sessionKey: buildAgentSessionKey({ agentId, channel, accountId, peer }) };
    },
    transmit: async payload => {
      assert.equal(consume(state, first, payload), true);
      sent.push(payload.to);
      secondMoved = true;
      return { messageId: 'first-only' };
    },
  });
  assert.deepEqual(sent, [first.peerId]);
  assert.deepEqual(outcomes.map(result => result.status), ['sent', 'no-context']);
  assert.equal(secondStore.status().events[0].status, 'pending');
});

test('shared dispatch leaves a reminder pending when the native context changes after claim', async (t) => {
  const { state, cfg, openShared } = sharedFixture(t);
  const store = openShared(first);
  remind(store, 'Error: EPERM（验收测试）');
  const file = join(state, channelId, 'accounts', first.accountId + '.context-tokens.json');
  let sends = 0;
  const options = { state, cfg, buildAgentSessionKey, now, transmit: async payload => {
    assert.equal(consume(state, first, payload, 'fresh-context'), true);
    sends++;
    return { messageId: 'fixture' };
  } };
  const skipped = await runSharedReminders({ ...options, report: () => json(file, { [first.peerId]: 'fresh-context' }) });
  assert.equal(skipped[0].status, 'no-context');
  assert.equal(sends, 0);
  assert.equal(store.status().events[0].status, 'pending');

  const retried = await runSharedReminders(options);
  assert.equal(retried[0].status, 'sent');
  assert.equal(sends, 1);
});

test('shared reminder permit must match the claimed body, binding and context and can be redeemed once', async (t) => {
  const { state, cfg, openShared } = sharedFixture(t);
  remind(openShared(first), 'A 的提醒');
  assert.equal(consume(state, first, { message: 'A 的提醒' }), false);
  const results = await runSharedReminders({ state, cfg, buildAgentSessionKey, now, transmit: async payload => {
    assert.equal(consume(state, first, { message: '不同的提醒' }), false);
    assert.equal(consume(state, { ...first, bindingVersion: 'next' }, payload), false);
    assert.equal(consume(state, first, payload, 'stale-context'), false);
    assert.equal(consume(state, second, payload), false);
    assert.equal(consume(state, first, payload), true);
    assert.equal(consume(state, first, payload), false);
    return { messageId: 'fixture' };
  } });
  assert.equal(results[0].status, 'sent');
});
