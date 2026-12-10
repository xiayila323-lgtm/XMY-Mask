import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import maskPlugin from '../plugins/xmy-mask-native/index.mjs';
import { isTourProductSearch } from '../plugins/xmy-mask-native/columbus.mjs';
import { nativeSessionWorkspace } from '../plugins/xmy-mask-native/weixin/managed-turn.mjs';
import { createSharedWechatResolver, sharedWechatManagesAccount } from '../plugins/xmy-mask-native/weixin/shared-identities.mjs';

const channelId = 'openclaw-weixin';
const buildAgentSessionKey = ({ agentId, channel, accountId, peer }) =>
  ['agent', agentId, channel, accountId, peer.id].join(':');
const a = { channelId, accountId: 'test-a', fromUserId: 'peer-a', principalId: 'principal-a', bindingVersion: 'version-a' };
const b = { channelId, accountId: 'test-b', fromUserId: 'peer-b', principalId: 'principal-b', bindingVersion: 'version-b' };
const key = binding => buildAgentSessionKey({
  agentId: 'mask', channel: channelId, accountId: binding.accountId, peer: { id: binding.fromUserId },
});
const owner = binding => ({ sessionKey: key(binding), principalId: binding.principalId });

test('the native Mask plugin can load from an isolated package snapshot', async t => {
  const temporary = realpathSync(tmpdir());
  const staging = realpathSync(mkdtempSync(join(temporary, 'mask-plugin-package-')));
  t.after(() => {
    if (dirname(staging) === temporary) rmSync(staging, { recursive: true, force: true });
  });
  const packageRoot = fileURLToPath(new URL('../plugins/xmy-mask-native/', import.meta.url));
  const snapshot = join(staging, 'snapshot');
  cpSync(packageRoot, snapshot, { recursive: true });
  const { default: plugin } = await import(pathToFileURL(join(snapshot, 'index.mjs')).href);
  assert.equal(plugin.id, 'xmy-mask-native');
  assert.equal(typeof plugin.register, 'function');
});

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

test('a native WeChat session sees Columbus without an account pin or a business binding', async t => {
  const { cfg, stateDirectory } = setup(t, { managedAccountIds: [a.accountId, b.accountId] });
  const routingSdkPath = join(stateDirectory, 'routing.cjs');
  writeFileSync(routingSdkPath, [
    'const buildAgentSessionKey = ' + buildAgentSessionKey.toString() + ';',
    'const resolveAgentRoute = params => ({ agentId: "mask", sessionKey: buildAgentSessionKey({ ...params, agentId: "mask" }) });',
    'module.exports = { buildAgentSessionKey, resolveAgentRoute };',
  ].join('\n'));
  const accountsDirectory = join(stateDirectory, channelId, 'accounts');
  mkdirSync(accountsDirectory, { recursive: true });
  writeFileSync(join(stateDirectory, channelId, 'accounts.json'), JSON.stringify([a.accountId, b.accountId]));
  writeFileSync(join(accountsDirectory, b.accountId + '.json'), JSON.stringify({ userId: b.fromUserId, token: 'test-token' }));
  writeFileSync(join(accountsDirectory, b.accountId + '.context-tokens.json'), JSON.stringify({ [b.fromUserId]: 'test-context' }));

  const pluginConfig = cfg.plugins.entries['xmy-mask-native'].config;
  const publicWorkspace = join(stateDirectory, 'public');
  mkdirSync(publicWorkspace);
  Object.assign(pluginConfig, {
    officialTransport: true, publicWorkspace, routingSdkPath,
    columbus: { origin: 'https://opc.example.invalid', companyId: 'example-company' },
  });
  const workspace = nativeSessionWorkspace(cfg, stateDirectory, key(b), true);
  const delivery = [];
  const hooks = new Map();
  let rejectedPoster;
  let factory;
  maskPlugin.register({
    config: cfg, pluginConfig,
    runtime: {
      state: { resolveStateDir: () => stateDirectory },
      agent: { session: {
        async getSessionEntryAsync({ sessionKey }) {
          if (sessionKey === key(b)) return { spawnedCwd: workspace, sessionRoot: workspace, permissionMode: 'workspace' };
        },
      } },
      channel: { media: {
        async readRemoteMediaBuffer({ url }) { return { contentType: 'image/png', buffer: Buffer.from(url) }; },
      } },
    },
    on(name, handler, options) { hooks.set(name, { handler, options }); },
    registerTool(registration) { factory = registration; },
  });
  const context = {
    agentId: 'mask', messageChannel: channelId, agentAccountId: b.accountId,
    requesterSenderId: b.fromUserId, sessionKey: key(b), assertInvocationCurrent() {},
    deliveryContext: { channel: channelId, accountId: b.accountId, to: b.fromUserId },
    delivery: { async send(payload) {
      if (rejectedPoster && payload.mediaUrl && readFileSync(payload.mediaUrl, 'utf8') === rejectedPoster) {
        throw new Error('provider rejected image');
      }
      delivery.push(payload);
    } },
  };
  const calls = [];
  const followUp = '这两个地方能放在同一个团里吗？';
  const resultText = '三亚和万宁五日同游。';
  const sources = ['https://poster.example.invalid/a.png', 'https://poster.example.invalid/b.png', 'https://poster.example.invalid/c.png'];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const summary = body.message === followUp ? 'event: final_summary\ndata: ' + JSON.stringify({
      message_id: 'final', content: resultText, media: sources.map(url => ({ type: 'image', url })),
    }) + '\n\n' : '';
    return new Response(summary + 'event: done\ndata: {"ok":true}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const tools = factory.create(context);
  const catalog = tools.find(tool => tool.name === 'xmy_mask_capabilities');
  assert.ok(catalog);
  const dispatch = tools.find(tool => tool.name === 'xmy_mask_dispatch');
  assert.ok(dispatch);
  assert.deepEqual(JSON.parse((await catalog.execute()).content[0].text).capabilities.map(capability => capability.id), ['columbus.travel-products']);
  assert.equal(factory.create({ ...context, messageChannel: 'webchat' }), null);

  const capabilityId = 'columbus.travel-products';
  const query = '我想要陕西的旅游海报产品';
  assert.deepEqual(dispatch.parameters.required, ['query']);
  assert.deepEqual(dispatch.parameters.properties.capability_id, dispatch.parameters.properties.capabilityId);
  const execute = async args => JSON.parse((await dispatch.execute('test-dispatch', args)).content[0].text);
  for (const args of [{ capability_id: capabilityId, query }, { capabilityId, query }]) {
    const result = await execute(args);
    assert.equal(result.action, 'empty');
    assert.match(result.reply, /无法确认.*匹配产品/u);
  }
  assert.deepEqual(calls.map(call => call.message), [query, query]);
  assert.equal((await execute({ query })).action, 'invalid_arguments');
  assert.equal((await execute({ capabilityId, capability_id: 'other', query })).action, 'invalid_arguments');
  assert.equal(calls.length, 2);

  assert.equal(isTourProductSearch(followUp), false);
  const result = await execute({ capabilityId, query: followUp });
  assert.equal(result.delivery, 'submitted');
  assert.equal(result.postersSubmitted, 3);
  assert.equal('mediaUrls' in result, false);
  assert.deepEqual(delivery[0], { text: resultText });
  const posters = delivery.slice(1);
  assert.deepEqual(posters.map(({ mediaUrl }) => dirname(mediaUrl)), [workspace, workspace, workspace]);
  assert.deepEqual(posters.map(({ mediaUrl }) => readFileSync(mediaUrl, 'utf8')), sources);
  assert.equal(calls.at(-1).message, followUp);
  assert.equal(factory.create({ ...context, deliveryContext: { ...context.deliveryContext, to: a.fromUserId } }), null);

  delivery.length = 0;
  rejectedPoster = sources[1];
  const partial = await execute({ capabilityId, query: followUp });
  assert.equal(partial.delivery, 'submitted');
  assert.equal(partial.postersSubmitted, 2);
  assert.deepEqual(delivery.filter(item => item.mediaUrl).map(item => readFileSync(item.mediaUrl, 'utf8')), [sources[0], sources[2]]);
  assert.match(delivery.at(-1).text, /1 张海报.*发送/u);

  const promptHook = hooks.get('before_prompt_build');
  const promptContext = { agentId: 'mask', channel: channelId, sessionKey: key(b) };
  assert.match(promptHook.handler({}, promptContext).appendSystemContext, /columbus\.travel-products/u);
  assert.equal(promptHook.handler({}, { ...promptContext, agentId: 'main' }), undefined);
  assert.equal(promptHook.handler({}, { ...promptContext, sessionKey: 'agent:mask:dashboard:private' }), undefined);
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
