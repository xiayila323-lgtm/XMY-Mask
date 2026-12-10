import { deepEqual, equal, match } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { openSharedProactive } from '../plugins/xmy-mask-native/proactive.mjs';
import { createOfficialWechatOutput } from '../plugins/xmy-mask-native/weixin/official-output.mjs';

const channel = 'openclaw-weixin';
const identity = suffix => ({
  channelId: channel, accountId: 'robot-' + suffix, fromUserId: 'sender-' + suffix,
  peerId: 'sender-' + suffix, principalId: 'principal-' + suffix, bindingVersion: 'first',
  sessionKey: 'agent:mask:openclaw-weixin:robot-' + suffix + ':direct:sender-' + suffix,
});
const identities = [identity('a'), identity('b')];
const nativeContext = binding => ({ channelId: channel, accountId: binding.accountId });
const coreContext = binding => ({ ...nativeContext(binding), conversationId: binding.fromUserId, sessionKey: binding.sessionKey });
const token = binding => 'test-context-' + binding.fromUserId;
const message = (binding, content = '正常回复', paths) => ({
  to: binding.fromUserId, content,
  metadata: paths === undefined ? { accountId: binding.accountId } : { accountId: binding.accountId, mediaUrls: paths },
});

function setup(t) {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'mask-official-output-')));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const config = {
    gateway: { auth: { token: 'fixture-gateway-secret' } },
    agents: { entries: { main: {}, mask: {} } },
    plugins: { entries: { 'xmy-mask-native': { config: {
      identityFile: join(state, 'test-identities.json'),
      managedAccountIds: identities.map(id => id.accountId),
    } } } },
  };
  const provider = join(state, channel);
  const nativeAccounts = join(provider, 'accounts');
  mkdirSync(nativeAccounts, { recursive: true });
  const json = (file, value) => writeFileSync(file, JSON.stringify(value));
  json(join(provider, 'accounts.json'), identities.map(id => id.accountId));
  const files = identities.map(binding => {
    json(join(nativeAccounts, binding.accountId + '.json'), { userId: binding.fromUserId, token: 'test-native-' + binding.accountId });
    json(join(nativeAccounts, binding.accountId + '.context-tokens.json'), { [binding.fromUserId]: token(binding) });
    const owner = createHash('sha256').update(binding.principalId).digest('hex');
    const workspace = join(state, 'xmy-native-workspaces', owner);
    const personal = join(state, 'xmy-principals', owner, 'files');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(personal, { recursive: true });
    const report = join(workspace, '文件 report.txt');
    const attachment = join(personal, 'attachment.txt');
    writeFileSync(report, 'synthetic workspace data');
    writeFileSync(attachment, 'synthetic attachment data');
    return { workspace, report, attachment };
  });
  let turn;
  let currentBindings = identities;
  const diagnostics = [];
  const output = createOfficialWechatOutput({
    stateDirectory: state,
    current: () => config,
    resolve: (_config, facts) => currentBindings.find(id =>
      id.accountId === facts.accountId && id.fromUserId === facts.fromUserId &&
      (facts.sessionKey === undefined || id.sessionKey === facts.sessionKey)),
    activeTurn: () => turn,
    report: value => diagnostics.push(value),
  });
  return { ...output, state, nativeAccounts, diagnostics, files,
    activate(index, overrides = {}) {
      turn = { identity: identities[index], workspace: files[index].workspace, ...overrides };
    },
    revoke(index) { currentBindings = currentBindings.filter(id => id !== identities[index]); },
  };
}

test('official reply preparation converts local file URLs and preserves allowed payload flags and media aliases', t => {
  const fixture = setup(t);
  const [a] = identities;
  const [own] = fixture.files;
  const payload = {
    text: '报告已完成', mediaUrl: pathToFileURL(own.report).href,
    mediaUrls: [own.report, pathToFileURL(own.attachment).href],
    attachments: [{ path: own.report, url: pathToFileURL(own.report).href, name: '报告' }],
    replyToId: 'source-42', sensitiveMedia: true,
  };
  deepEqual(fixture.prepare(payload, a), {
    ...payload, mediaUrl: own.report, mediaUrls: [own.report, own.attachment],
    attachments: [{ path: own.report, url: own.report, name: '报告' }],
  });
  match(fixture.prepare({ text: 'fixture-gateway-secret' }, a).text, /整理/u);
  equal(fixture.prepare({ text: '推理', isReasoning: true }, a), null);
});

test('every advertised media field is checked and rejected without publishing its path', t => {
  const fixture = setup(t);
  const [a] = identities;
  const [own, other] = fixture.files;
  const hardlink = join(own.workspace, 'hardlink.txt');
  linkSync(other.report, hardlink);
  const junction = join(own.workspace, 'linked');
  symlinkSync(other.workspace, junction, process.platform === 'win32' ? 'junction' : 'dir');
  for (const payload of [
    { mediaUrl: other.report }, { mediaUrls: [own.report, other.attachment] },
    { attachments: [{ mediaUrl: own.report, filePath: other.report }] },
    { mediaUrls: 'not an array' }, { mediaUrl: 'https://example.com/report.txt' },
    { mediaUrl: hardlink }, { mediaUrl: join(junction, '文件 report.txt') },
    { mediaUrl: './relative.txt' },
  ]) {
    const blocked = fixture.prepare(payload, a);
    equal(Object.keys(blocked).join(','), 'text');
    match(blocked.text, /成果/u);
  }
  equal(fixture.diagnostics.length, 8);
  equal(fixture.diagnostics.every(row => row.code === 'ATTACHMENT_DENIED'), true);
});

test('native send requires the current principal, exact target, and owned absolute files before upload', t => {
  const fixture = setup(t);
  const [a, b] = identities;
  const [own, other] = fixture.files;
  fixture.activate(0);
  equal(fixture.sending(message(a, '', [own.report, own.attachment]), nativeContext(a)), undefined);
  equal(fixture.sending(message(a), coreContext(a)), undefined);
  for (const [event, context] of [
    [message(a, '', [other.attachment]), nativeContext(a)],
    [message(a, '', [pathToFileURL(own.report).href]), nativeContext(a)],
    [message(a, '', ['https://example.com/report.txt']), nativeContext(a)],
    [message(b, '', [other.attachment]), nativeContext(b)],
    [message(a), { ...coreContext(a), sessionKey: b.sessionKey }],
    [message(a), { ...coreContext(a), conversationId: b.fromUserId }],
  ]) deepEqual(fixture.sending(event, context), { cancel: true });
  match(fixture.sending(message(a, token(a)), nativeContext(a)).content, /整理/u);
  fixture.activate(0, { workspace: other.workspace });
  deepEqual(fixture.sending(message(a), nativeContext(a)), { cancel: true });
  fixture.activate(0);
  fixture.revoke(0);
  deepEqual(fixture.sending(message(a), nativeContext(a)), { cancel: true });
});

test('no-turn delivery rejects unclaimed media and consumes a valid reminder only at the native send boundary', async t => {
  const fixture = setup(t);
  const [a, b] = identities;
  equal(fixture.sending({ to: 'unrelated' }, { channelId: channel, accountId: 'unrelated' }), undefined);
  deepEqual(fixture.sending(message(a), nativeContext(a)), { cancel: true });
  deepEqual(fixture.sending(message(a, '', [fixture.files[0].report]), nativeContext(a)), { cancel: true });
  const store = openSharedProactive(fixture.state, { directory: join(fixture.state, 'proactive') }, a);
  try {
    store.configure({ enabled: true, quietStart: null, quietEnd: null });
    const dueAt = Date.now() + 60_000;
    store.add({ kind: 'reminder', text: '经授权的提醒', basis: '用户确认的测试提醒', dueAt });
    const result = await store.tick(dueAt, {
      hasContext: () => true,
      async send(notice) {
        const permit = store.issueDeliveryPermit(notice.id, token(a), notice.text);
        match(permit, /^[a-f0-9]{64}$/u);
        deepEqual(fixture.sending(message(b, notice.text), nativeContext(b)), { cancel: true });
        deepEqual(fixture.sending(message(a, notice.text + '已改动'), coreContext(a)), { cancel: true });
        equal(fixture.sending(message(a, notice.text), coreContext(a)), undefined);
        equal(fixture.sending(message(a, notice.text), nativeContext(a)), undefined);
        deepEqual(fixture.sending(message(a, notice.text), nativeContext(a)), { cancel: true });
        return { messageId: 'synthetic-accepted' };
      },
    });
    equal(result.status, 'sent');
  } finally {
    store.close();
  }
});
