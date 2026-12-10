import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deepEqual, equal, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { verifiedSharedWechatIngress } from '../plugins/xmy-mask-native/weixin/experience.mjs';
import {
  guardWechatRequest, runWithVerifiedWechatReminder, runWithWechatAttachment, runWithWechatReply,
  stageWechatRemoteAttachment,
} from '../plugins/xmy-mask-native/weixin/output.mjs';

const accounts = [
  { accountId: 'account-a', fromUserId: 'OpaquePeerA', principalId: 'principal-a', bindingVersion: 1 },
  { accountId: 'account-b', fromUserId: 'OpaquePeerB', principalId: 'principal-b', bindingVersion: 1 },
];
const withSession = binding => ({
  ...binding, sessionKey: 'agent:mask:openclaw-weixin:' + binding.accountId + ':direct:' + binding.fromUserId.toLowerCase(),
});
const resolveIdentity = (_config, input) => {
  const binding = accounts.find(item => item.accountId === input.accountId && item.fromUserId === input.fromUserId);
  if (!binding) return undefined;
  const identity = withSession(binding);
  return input.sessionKey === undefined || input.sessionKey === identity.sessionKey ? identity : undefined;
};

function fixture(t) {
  const state = mkdtempSync(join(tmpdir(), 'mask-shared-transport-'));
  t.after(() => rmSync(state, { force: true, recursive: true }));
  const env = { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(state, 'openclaw.json') };
  const config = {
    agents: { entries: { mask: {} } },
    plugins: { entries: { 'xmy-mask-native': { config: { identityFile: join(state, 'verified-identities.json') } } } },
  };
  const write = (file, data) => writeFileSync(file, JSON.stringify(data));
  write(env.OPENCLAW_CONFIG_PATH, config);
  const provider = join(state, 'openclaw-weixin');
  mkdirSync(join(provider, 'accounts'), { recursive: true });
  write(join(provider, 'accounts.json'), accounts.map(item => item.accountId));
  const packets = accounts.map(({ accountId, fromUserId, principalId }) => {
    const token = 'credential-for-' + accountId;
    const contextToken = 'trusted-context-for-' + accountId;
    write(join(provider, 'accounts', accountId + '.json'), { userId: fromUserId, token });
    write(join(provider, 'accounts', accountId + '.context-tokens.json'), { [fromUserId]: contextToken });
    const directory = join(state, 'xmy-principals', createHash('sha256').update(principalId).digest('hex'), 'files');
    mkdirSync(directory, { recursive: true });
    const filePath = join(directory, 'document.txt');
    writeFileSync(filePath, 'synthetic content');
    return {
      filePath,
      directory,
      to: fromUserId,
      opts: { token, contextToken, accountId },
      request: { accountId, token, body: { msg: { to_user_id: fromUserId, context_token: contextToken, item_list: [
        { type: 1, text_item: { text: '已收到' } },
      ] } } },
    };
  });
  const getContextToken = (accountId, to) => packets.find(packet => packet.opts.accountId === accountId && packet.to === to)?.opts.contextToken;
  const guard = (request, resolver = resolveIdentity) => guardWechatRequest(request, env, resolver, getContextToken);
  const attach = (packet, send = filePath => filePath) => runWithWechatAttachment(packet, send, env, resolveIdentity, getContextToken);
  const as = (accountIndex, work) => runWithWechatReply(withSession(accounts[accountIndex]), work);
  return { state, env, config, packets, guard, attach, getContextToken, as };
}

test('shared inbound trusts the opaque provider sender only after the native Mask route matches', t => {
  const { config } = fixture(t);
  const binding = accounts[0];
  const route = { agentId: 'mask', sessionKey: withSession(binding).sessionKey };
  const input = {
    config, routing: { resolveAgentRoute: () => route }, accountId: binding.accountId,
    full: { from_user_id: binding.fromUserId, context_token: 'actual-provider-context' }, resolveIdentity,
  };
  deepEqual(verifiedSharedWechatIngress(input), { identity: withSession(binding), route });
  equal(verifiedSharedWechatIngress({ ...input, full: { ...input.full, from_user_id: 'opaquepeera' } }), undefined);
  equal(verifiedSharedWechatIngress({ ...input, full: { ...input.full, from_user_id: 'third-user' } }), undefined);
  equal(verifiedSharedWechatIngress({ ...input, full: { ...input.full, context_token: '' } }), undefined);
  equal(verifiedSharedWechatIngress({ ...input, routing: { resolveAgentRoute: () => ({ ...route, agentId: 'main' }) } }), undefined);
  equal(verifiedSharedWechatIngress({ ...input, routing: { resolveAgentRoute: () => ({ ...route, sessionKey: 'agent:mask:main' }) } }), undefined);
});

test('shared sends require the exact raw peer, native account credential and current context', t => {
  const { env, guard, getContextToken, as, packets: [a, b] } = fixture(t);
  deepEqual(as(0, () => guard(a.request)), a.request.body);
  deepEqual(as(1, () => guard(b.request)), b.request.body);
  throws(() => guard({ ...a.request, token: b.request.token }), /authorization/i);
  throws(() => guard({
    ...a.request, body: { msg: { ...a.request.body.msg, context_token: b.opts.contextToken } },
  }), /context/i);
  throws(() => guard(a.request, () => undefined), /receiver/i);
  throws(() => guardWechatRequest(a.request, env, undefined, getContextToken), /receiver/i);
  throws(() => runWithWechatReply(withSession(accounts[0]), () => guard(b.request)), /different WeChat reply receiver/i);
  const diagnostic = { ...a.request, body: { msg: {
    ...a.request.body.msg, item_list: [{ type: 1, text_item: { text: 'EPERM Error: C:\\private\\file.txt' } }],
  } } };
  equal(as(0, () => guard(diagnostic)).msg.item_list[0].text_item.text.includes('EPERM'), false);
});

test('outbound attachment allows only an ordinary file below the matching principal directory', t => {
  const { state, guard, attach, as, packets: [a, b] } = fixture(t);
  throws(() => attach(a), /verified WeChat attachment origin/i);
  equal(as(0, () => attach(a)), a.filePath);
  equal(as(1, () => attach(b)), b.filePath);
  const workspaces = accounts.map(({ principalId }) => {
    const workspace = join(state, 'xmy-native-workspaces', createHash('sha256').update(principalId).digest('hex'));
    mkdirSync(workspace, { recursive: true });
    const file = join(workspace, 'report.txt');
    writeFileSync(file, 'synthetic report');
    return file;
  });
  equal(as(0, () => attach({ ...a, filePath: workspaces[0] })), workspaces[0]);
  throws(() => as(0, () => attach({ ...a, filePath: workspaces[1] })), /attachment/i);
  throws(() => as(0, () => attach({ ...a, filePath: b.filePath })), /attachment/i);
  throws(() => as(0, () => attach({ ...a, filePath: a.directory })), /attachment/i);
  throws(() => attach({ ...a, opts: b.opts }), /authorization/i);
  const outside = join(state, 'outside.txt');
  writeFileSync(outside, 'synthetic content');
  const hardlink = join(a.directory, 'hardlink.txt');
  linkSync(outside, hardlink);
  throws(() => as(0, () => attach({ ...a, filePath: hardlink })), /attachment/i);
  const junction = join(a.directory, 'foreign');
  symlinkSync(b.directory, junction, process.platform === 'win32' ? 'junction' : 'dir');
  throws(() => as(0, () => attach({ ...a, filePath: join(junction, 'document.txt') })), /attachment/i);
  const fileRequest = packet => ({ ...packet.request, body: { msg: {
    ...packet.request.body.msg, item_list: [{ type: 4, file_item: { file_name: 'document.txt' } }],
  } } });
  throws(() => as(0, () => guard(fileRequest(a))), /attachment/i);
  deepEqual(as(0, () => attach(a, () => guard(fileRequest(a)))), fileRequest(a).body);
  throws(() => as(0, () => attach(a, () => guard(fileRequest(b)))), /different WeChat reply receiver/i);
});

test('only the active reply can send the exact file staged by native remote media storage', async t => {
  const { state, attach, as, packets: [a, b] } = fixture(t);
  const url = 'https://example.com/report.pdf';
  const owner = createHash('sha256').update(accounts[0].principalId).digest('hex');
  const directory = join(state, 'media', 'outbound', 'weixin', owner);
  const downloaded = join(directory, 'report.pdf');
  const unrelated = join(directory, 'unrelated.pdf');
  mkdirSync(directory, { recursive: true });
  writeFileSync(unrelated, 'other download');
  let fetches = 0;
  const saveMediaSource = async (source, headers, subdir, maxBytes) => {
    fetches++;
    deepEqual([source, headers, subdir, maxBytes], [url, undefined, 'outbound/weixin/' + owner, 100 * 1024 * 1024]);
    writeFileSync(downloaded, 'native download');
    return { path: downloaded };
  };
  const packet = { ...a, filePath: downloaded };
  await rejects(stageWechatRemoteAttachment(url, saveMediaSource), /verified WeChat attachment origin/i);
  await as(0, async () => {
    await rejects(stageWechatRemoteAttachment('file:///report.pdf', saveMediaSource), /HTTP\(S\)/i);
    equal(await stageWechatRemoteAttachment(url, saveMediaSource), downloaded);
    equal(attach(packet), downloaded);
    throws(() => attach({ ...a, filePath: unrelated }), /attachment/i);
    throws(() => as(1, () => attach({ ...b, filePath: downloaded })), /attachment/i);
    throws(() => as(0, () => attach(packet)), /attachment/i);
    writeFileSync(downloaded, 'bytes changed after staging');
    throws(() => attach(packet), /attachment/i);
  });
  equal(fetches, 1);
});

test('a background WeChat send requires an exactly matched single-use reminder permit', t => {
  const { env, guard, attach, getContextToken, packets: [a, b] } = fixture(t);
  const submit = (packet, verifyPermit, send) => runWithVerifiedWechatReminder({
    ...packet.opts, to: packet.to, message: '**已收到**',
  }, send, env, resolveIdentity, getContextToken, verifyPermit);
  const checks = [];
  function verifyPermit(_state, permit) {
    checks.push(permit);
    return checks.length === 1 && permit.binding.principalId === accounts[0].principalId && permit.message === '**已收到**';
  }
  throws(() => guard(a.request), /verified.*origin/i);
  throws(() => submit(b, () => false, () => guard(b.request)), /verified.*origin/i);
  const imageRequest = { ...a.request, body: { msg: {
    ...a.request.body.msg, item_list: [{ type: 2, image_item: {} }],
  } } };
  submit(a, verifyPermit, () => {
    throws(() => guard(imageRequest), /verified.*origin/i);
    throws(() => attach(a), /verified WeChat attachment origin/i);
    throws(() => guard(b.request), /verified.*origin/i);
    deepEqual(guard(a.request), a.request.body);
    throws(() => guard(a.request), /verified.*origin/i);
  });
  deepEqual(checks[0], { binding: withSession(accounts[0]), contextToken: a.opts.contextToken, message: '**已收到**' });
  throws(() => submit(a, verifyPermit, () => guard(a.request)), /verified.*origin/i);
});

test('explicit managed account selection preserves native traffic for existing accounts', t => {
  const { env, config, guard, attach, as, getContextToken, packets: [managed, existing] } = fixture(t);
  config.agents.entries.main = {};
  const plugin = config.plugins.entries['xmy-mask-native'].config;
  plugin.managedAccountIds = [managed.opts.accountId];
  writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config));
  const { accountId, contextToken, token } = existing.opts;
  const raw = {
    ...existing.request, body: { msg: { ...existing.request.body.msg, item_list: [
      { type: 1, text_item: { text: 'Error: native message content' } },
    ] } },
  };
  deepEqual(guard(raw), raw.body);
  equal(attach(existing), existing.filePath);
  equal(runWithVerifiedWechatReminder({ accountId, to: existing.to, contextToken, token }, () => 'native',
    env, resolveIdentity, getContextToken), 'native');
  throws(() => guard(managed.request), /verified.*origin/i);
  throws(() => as(0, () => guard(raw)), /managed.*route/i);
  throws(() => as(0, () => attach(existing)), /managed.*route/i);
  throws(() => guard({ ...raw, accountId: undefined }), /account/i);
  plugin.managedAccountIds = [''];
  writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config));
  throws(() => guard(raw), /account scope/i);
});
