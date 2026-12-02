import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import maskPlugin from '../plugins/xmy-mask-native/index.mjs';
import { createSharedWechatResolver, sharedWechatManagesAccount } from '../services/mask-weixin/shared-identities.mjs';

const channelId = 'openclaw-weixin';
const buildAgentSessionKey = ({ agentId, channel, accountId, peer }) =>
  ['agent', agentId, channel, accountId, peer.id].join(':');
const a = { channelId, accountId: 'test-a', fromUserId: 'peer-a', principalId: 'principal-a', bindingVersion: 'version-a' };
const b = { channelId, accountId: 'test-b', fromUserId: 'peer-b', principalId: 'principal-b', bindingVersion: 'version-b' };
const key = binding => buildAgentSessionKey({
  agentId: 'mask', channel: channelId, accountId: binding.accountId, peer: { id: binding.fromUserId },
});
const owner = binding => ({ sessionKey: key(binding), principalId: binding.principalId });

function setup(t, { managedAccountIds, routeFor } = {}) {
  const temp = realpathSync(tmpdir());
  const stateDirectory = realpathSync(mkdtempSync(join(temp, 'mask-session-owners-')));
  t.after(() => {
    if (dirname(stateDirectory) === temp) rmSync(stateDirectory, { recursive: true, force: true });
  });
  const identityFile = join(stateDirectory, 'shared-identities.json');
  const cfg = {
    plugins: { entries: { 'xmy-mask-native': { config: {
      identityFile, ...(managedAccountIds === undefined ? {} : { managedAccountIds }),
    } } } },
    gateway: { bind: 'loopback' },
    agents: { entries: managedAccountIds === undefined ? { mask: {} } : { main: {}, developer: {}, mask: {} } },
    session: { dmScope: 'per-account-channel-peer' },
  };
  return {
    stateDirectory,
    cfg,
    setSnapshot(revision, bindings, sessionOwners = bindings.map(owner)) {
      writeFileSync(identityFile, JSON.stringify({ revision, expiresAt: Date.now() + 60_000, bindings, sessionOwners }));
    },
    start() {
      const resolve = createSharedWechatResolver({ stateDirectory, buildAgentSessionKey, resolveAgentRoute: routeFor });
      return (binding, sessionKey = key(binding)) => resolve(cfg, { ...binding, sessionKey });
    },
  };
}

test('shared historical session ownership survives snapshot omission and resolver restart', t => {
  const { setSnapshot, start } = setup(t);
  const resolve = start();
  setSnapshot(1, [a, b]);
  assert.equal(resolve(a)?.principalId, a.principalId);
  assert.equal(resolve(b)?.principalId, b.principalId);
  setSnapshot(2, [b]);
  assert.equal(resolve(a), undefined);
  assert.equal(resolve(b)?.principalId, b.principalId);

  const reassigned = { ...a, principalId: b.principalId, bindingVersion: 'version-new' };
  setSnapshot(3, [reassigned, b]);
  assert.equal(resolve(reassigned), undefined);
  assert.equal(start()(reassigned), undefined);

  setSnapshot(4, [a, b]);
  assert.equal(start()(a)?.principalId, a.principalId);
});

test('shared identity restrictions cover only managed accounts and require their actual Mask route', t => {
  let remapped = false;
  const { cfg, setSnapshot, start } = setup(t, {
    managedAccountIds: [a.accountId, b.accountId],
    routeFor({ channel, accountId, peer }) {
      const agentId = remapped ? 'main' : 'mask';
      return { agentId, sessionKey: buildAgentSessionKey({ agentId, channel, accountId, peer }) };
    },
  });
  setSnapshot(1, [a]);
  assert.equal(sharedWechatManagesAccount(cfg, a.accountId), true);
  assert.equal(sharedWechatManagesAccount(cfg, b.accountId), true);
  assert.equal(sharedWechatManagesAccount(cfg, 'legacy-mask-account'), false);
  const resolve = start();
  assert.equal(resolve(a)?.principalId, a.principalId);
  assert.equal(resolve(b), undefined);
  remapped = true;
  assert.equal(resolve(a), undefined);
});

test('a snapshot cannot enroll an account outside the configured managed scope', t => {
  const { cfg, setSnapshot, start } = setup(t, {
    managedAccountIds: [a.accountId],
    routeFor({ channel, accountId, peer }) {
      return { agentId: 'mask', sessionKey: buildAgentSessionKey({ agentId: 'mask', channel, accountId, peer }) };
    },
  });
  setSnapshot(1, [a, b]);
  assert.equal(start()(a), undefined);
  const options = cfg.plugins.entries['xmy-mask-native'].config;
  options.managedAccountIds.push(a.accountId);
  assert.throws(() => sharedWechatManagesAccount(cfg, a.accountId), /Invalid shared Mask account scope/u);
});

test('the shared plugin preserves other agents and the separate legacy Mask binding', t => {
  const { cfg, setSnapshot, stateDirectory } = setup(t, { managedAccountIds: [a.accountId, b.accountId] });
  setSnapshot(1, [a]);
  const runtime = join(stateDirectory, 'routing.cjs');
  writeFileSync(runtime, [
    'const buildAgentSessionKey = ' + buildAgentSessionKey.toString() + ';',
    'function resolveAgentRoute(params) {',
    '  const agentId = "mask";',
    '  return { agentId, sessionKey: buildAgentSessionKey({ ...params, agentId }) };',
    '}',
    'module.exports = { buildAgentSessionKey, resolveAgentRoute };',
  ].join('\n'));
  const pluginConfig = cfg.plugins.entries['xmy-mask-native'].config;
  pluginConfig.routingSdkPath = runtime;
  pluginConfig.publicWorkspace = stateDirectory;
  pluginConfig.publicSkills = ['xmy-office'];
  pluginConfig.binding = { accountId: 'legacy-mask', peerId: 'legacy-peer', principalId: 'legacy-principal' };
  const hooks = new Map();
  let factory;
  maskPlugin.register({
    config: cfg, pluginConfig,
    runtime: { state: { resolveStateDir: () => stateDirectory } },
    on(name, handler) {
      if (!hooks.has(name)) hooks.set(name, []);
      hooks.get(name).push(handler);
    },
    registerTool(registration) { factory = registration; },
  });
  const admit = (accountId, senderId, sessionKey) =>
    !hooks.get('before_dispatch').some(handler => handler({}, { channelId, accountId, senderId, sessionKey })?.handled);
  const legacy = pluginConfig.binding;
  assert.equal(admit(a.accountId, a.fromUserId, key(a)), true);
  assert.equal(admit(b.accountId, b.fromUserId, key(b)), false);
  assert.equal(admit('other-agent-account', 'other-peer', 'agent:main:dm'), true);
  assert.equal(admit(legacy.accountId, legacy.peerId, 'agent:mask:legacy'), true);
  assert.equal(admit(legacy.accountId, 'other-peer', 'agent:mask:legacy'), false);
  const context = {
    agentId: 'mask', messageChannel: channelId, agentAccountId: a.accountId,
    requesterSenderId: a.fromUserId, sessionKey: key(a), assertInvocationCurrent() {},
  };
  assert.ok(factory.create(context).some(tool => tool.name === 'xmy_mask_memory'));
  assert.equal(factory.create({ ...context, agentId: 'main' }), null);
  assert.equal(factory.create({ ...context, agentAccountId: b.accountId, requesterSenderId: b.fromUserId, sessionKey: key(b) }), null);
  const legacyTools = factory.create({ ...context, agentAccountId: legacy.accountId, requesterSenderId: legacy.peerId })
    .map(tool => tool.name);
  assert.deepEqual(legacyTools, ['xmy_mask_capabilities', 'xmy_mask_dispatch']);

  // An operator can reopen that same session without becoming its WeChat owner.
  // Native tools use OpenClaw's current authority. Mask's personal tools still require WeChat identity.
  assert.equal(hooks.has('before_prompt_build'), false);
  assert.equal(hooks.has('before_tool_call'), false);
  assert.equal(factory.create({ ...context, messageChannel: 'webchat' }), null);
});

test('an invalid snapshot cannot reserve historical ownership of an unused session', t => {
  const { setSnapshot, start } = setup(t);
  const resolve = start();
  const invalid = { ...b, principalId: a.principalId };
  setSnapshot(1, [invalid, invalid], [owner(invalid)]);
  assert.equal(resolve(invalid), undefined);
  setSnapshot(2, [b]);
  assert.equal(resolve(b)?.principalId, b.principalId);
});

test('shared historical storage refuses a junction or symbolic link instead of its owned directory', t => {
  const { setSnapshot, start, stateDirectory } = setup(t);
  const unrelated = join(stateDirectory, 'unrelated');
  mkdirSync(unrelated);
  symlinkSync(unrelated, join(stateDirectory, 'xmy-session-owners'), process.platform === 'win32' ? 'junction' : 'dir');
  setSnapshot(1, [a]);
  assert.equal(start()(a), undefined);
});
