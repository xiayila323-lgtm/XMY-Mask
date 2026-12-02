import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  createPersonalTools, principalFilesDirectory, saveInboundAttachment,
} from '../plugins/xmy-mask-native/personal-data.mjs';

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const dir = realpathSync(mkdtempSync(join(temp, 'xmy-personal-data-')));
  t.after(() => {
    if (dirname(dir) === temp) rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function identity(suffix) {
  return {
    channelId: 'openclaw-weixin',
    accountId: 'qa-' + suffix,
    fromUserId: suffix + '@im.wechat',
    sessionKey: 'agent:mask:qa-' + suffix,
    principalId: 'principal-' + suffix,
    bindingVersion: 'local-1',
  };
}

function context(identity, overrides = {}) {
  return {
    agentId: 'mask',
    messageChannel: identity.channelId,
    agentAccountId: identity.accountId,
    requesterSenderId: identity.fromUserId,
    sessionKey: identity.sessionKey,
    assertInvocationCurrent: () => {},
    deliveryContext: {
      channel: identity.channelId, accountId: identity.accountId, to: identity.fromUserId,
    },
    ...overrides,
  };
}

function attachment(directory, identity, filename, text) {
  const digest = createHash('sha256').update(identity.accountId, 'utf8').digest('hex').slice(0, 16);
  const staging = join(directory, 'media', 'inbound', 'openclaw-weixin-quotes', identity.accountId + '-' + digest);
  mkdirSync(staging, { recursive: true });
  const path = join(staging, filename);
  writeFileSync(path, text);
  return { path, name: filename, contentType: 'text/plain', sourceId: 'test-' + filename };
}

async function call(state, identity, ctx, tool, args) {
  const selected = createPersonalTools(state, identity, ctx).find(item => item.name === 'xmy_mask_' + tool);
  return JSON.parse((await selected.execute('fixture', args)).content[0].text);
}

test('private memory is scoped by the principal from the active channel turn', async t => {
  const state = fixture(t);
  const a = identity('a');
  const b = identity('b');
  const rememberA = (args) => call(state, a, context(a), 'memory', args);
  const rememberB = (args) => call(state, b, context(b), 'memory', args);
  assert.equal((await rememberA({ action: 'save', key: '暗号', text: '红石榴' })).status, 'saved');
  assert.equal((await rememberB({ action: 'get', key: '暗号' })).status, 'not_found');
  assert.equal((await rememberB({ action: 'save', key: '暗号', text: '蓝松塔' })).status, 'saved');
  assert.equal((await rememberA({ action: 'get', key: '暗号' })).memory.text, '红石榴');
  assert.equal((await rememberB({ action: 'get', key: '暗号' })).memory.text, '蓝松塔');
  assert.equal((await rememberA({ action: 'delete', key: '暗号' })).status, 'deleted');
  assert.equal((await rememberB({ action: 'get', key: '暗号' })).memory.text, '蓝松塔');
  assert.deepEqual(createPersonalTools(state, a, context(b)), []);
  assert.deepEqual(createPersonalTools(state, a, context(a, { assertInvocationCurrent: undefined })), []);
  const stale = context(a, { assertInvocationCurrent: () => { throw Error('stale'); } });
  assert.equal((await call(state, a, stale, 'memory', { action: 'save', key: '暗号', text: '不可写' })).status, 'denied');
  let validations = 0;
  const interrupted = context(a, { assertInvocationCurrent: () => { if (++validations === 2) throw Error('stale'); } });
  assert.equal((await call(state, a, interrupted, 'memory', { action: 'save', key: '暗号', text: '不可写' })).status, 'unavailable');
  assert.equal((await rememberA({ action: 'get', key: '暗号' })).status, 'not_found');
});

test('uploaded files are listed, read and delivered only within the current principal', async t => {
  const state = fixture(t);
  const a = identity('a');
  const b = identity('b');
  const source = attachment(state, a, '测试.txt', 'A 私人内容');
  const fileA = saveInboundAttachment(state, a, source);
  assert.equal(saveInboundAttachment(state, a, source).id, fileA.id);
  assert.throws(() => saveInboundAttachment(state, b, source), /附件来源/u);
  const fileB = saveInboundAttachment(state, b, attachment(state, b, '测试.txt', 'B 私人内容'));
  const deliveries = [];
  const ownContext = context(a, { delivery: { send: async payload => { deliveries.push(payload); } } });
  const usingA = args => call(state, a, ownContext, 'files', args);
  assert.deepEqual((await usingA({ action: 'list' })).files.map(row => row.id), [fileA.id]);
  assert.equal((await usingA({ action: 'read', id: fileA.id })).text, 'A 私人内容');
  assert.equal((await usingA({ action: 'read', id: fileB.id })).status, 'not_found');
  assert.equal((await usingA({ action: 'read', id: [fileA.id] })).status, 'denied');
  assert.equal((await usingA({ action: 'send', id: fileB.id })).status, 'not_found');
  assert.equal((await usingA({ action: 'send', id: fileA.id, to: b.fromUserId })).status, 'denied');
  assert.equal(deliveries.length, 0);
  assert.equal((await usingA({ action: 'send', id: fileA.id })).status, 'submitted');
  const fileDirectory = principalFilesDirectory(state, a.principalId);
  assert.deepEqual(deliveries, [{ mediaUrl: join(fileDirectory, fileA.id, '测试.txt') }]);
  const wrongDelivery = { ...ownContext, deliveryContext: { ...ownContext.deliveryContext, to: b.fromUserId } };
  assert.equal((await call(state, a, wrongDelivery, 'files', { action: 'send', id: fileA.id })).status, 'denied');
  assert.equal(deliveries.length, 1);
  linkSync(join(fileDirectory, fileA.id, fileA.name), join(state, 'extra-link.txt'));
  assert.equal((await usingA({ action: 'read', id: fileA.id })).status, 'unavailable');
  assert.equal((await usingA({ action: 'send', id: fileA.id })).status, 'unavailable');
  assert.equal(deliveries.length, 1);
});

test('a host path or junction cannot be substituted for authenticated native staging', async t => {
  const state = fixture(t);
  const a = identity('a');
  const outside = join(state, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'stay private');
  assert.throws(() => saveInboundAttachment(state, a, { path: join(outside, 'secret.txt') }), /附件来源/u);
  const source = attachment(state, a, 'legit.txt', 'A 文件');
  const path = join(dirname(source.path), 'link');
  symlinkSync(outside, path, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => saveInboundAttachment(state, a, { ...source, path: join(path, 'secret.txt') }), /附件来源/u);
});
