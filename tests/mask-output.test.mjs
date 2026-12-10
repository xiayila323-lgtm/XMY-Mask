import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { guardReplyPayload, guardText, guardWechatItems, guardWechatRequest, retryBeforeDelivery, userFailure, wechatOutputHook } from '../plugins/xmy-mask-native/weixin/output.mjs';

const runtimeStack = String.raw`node:fs:561
Error: EPERM: operation not permitted, open 'C:\Users\test\private\file.txt'
    at Object.writeFileSync (node:fs:2436:35)
  errno: -4048, syscall: 'open'`;

test('raw failures, repair commands and private paths produce short Chinese notices', () => {
  const recorded = [];
  const report = (row) => recorded.push(row);
  const text = guardText(runtimeStack, report, 'automation').content;
  assert.match(text, /没能|没有/u);
  assert.doesNotMatch(text, /EPERM|node:fs|Users/u);
  assert.equal(recorded[0].diagnostic, runtimeStack);
  assert.match(guardText('Fix it with openclaw automations enable test-job', report).content, /暂时|还需/u);
  assert.match(guardText(String.raw`另存到 \\host\finance\draft`, report).content, /暂时|还需/u);
  assert.equal(guardText('今晚七点前我可以先把行李清单整理出来。', report).content, '今晚七点前我可以先把行李清单整理出来。');
});

test('the last WeChat item boundary drops diagnostics, partial stack frames and private media labels', () => {
  const items = [
    { type: 1, text_item: { text: '按你的要求，我先整理行程。' } },
    { type: 1, text_item: { text: '    at Object.writeFileSync (node:fs:2436:35)' } },
    { type: 91, thinking_item: { text: 'PRIVATE INTERNAL STEP' } },
  ];
  const received = guardWechatItems(items, () => {});
  assert.equal(received.length, 1);
  assert.doesNotMatch(JSON.stringify(received), /node:fs|PRIVATE/u);
  const blocked = guardWechatItems([{ type: 4, file_item: { file_name: 'runtime.log' } }], () => {});
  assert.equal(blocked[0].type, 1);
});

test('an exact account and receiver rule leaves unrelated agents alone and blocks other peers in its account', () => {
  const bound = { accountId: 'qa-mask-account', peerId: 'qa-owner' };
  const event = { to: 'qa-owner', content: runtimeStack };
  assert.equal(wechatOutputHook(event, { channelId: 'openclaw-weixin', accountId: 'other' }, bound), undefined);
  assert.equal(wechatOutputHook({ ...event, to: 'other-peer' }, { channelId: 'openclaw-weixin', accountId: bound.accountId }, bound).cancel, true);
  assert.doesNotMatch(wechatOutputHook(event, { channelId: 'openclaw-weixin', accountId: bound.accountId }, bound, () => { throw Error('log unavailable'); }).content, /EPERM/u);
});

test('only transient work before delivery is retried, and error phases report different outcomes', async () => {
  let attempts = 0;
  const result = await retryBeforeDelivery(async () => {
    if (++attempts === 1) throw Object.assign(Error('locked'), { code: 'EBUSY' });
    return 'written';
  }, { pause: async () => {} });
  assert.equal(result, 'written');
  assert.equal(attempts, 2);
  attempts = 0;
  await assert.rejects(retryBeforeDelivery(async () => {
    attempts++;
    throw Object.assign(Error('denied'), { code: 'EPERM' });
  }, { pause: async () => {} }), /denied/u);
  assert.equal(attempts, 1);
  assert.match(userFailure({ phase: 'artifact', code: 'EPERM' }), /保存/u);
  assert.match(userFailure({ phase: 'delivery', code: 'UNKNOWN' }), /送达/u);
});

test('runtime failure envelopes and stack continuations do not pass as ordinary chat', () => {
  for (const raw of [
    '⚠️ 消息发送失败：provider returned an opaque diagnostic',
    'Node.js v24.17.0',
    'TypeError [ERR_INVALID_ARG_TYPE]: wrong input',
    'Authorization: Bearer abc.def.ghi',
  ]) {
    assert.equal(guardText(raw).replaced, true);
  }
  assert.match(userFailure({ phase: 'delivery', code: 'EXPIRED_CONTEXT' }), /发一句/u);
});

test('raw failure and tooling lanes cannot be delivered as model replies or attach files', () => {
  assert.equal(guardReplyPayload({ isReasoning: true, text: 'backend reasoning' }, {}), null);
  assert.equal(guardReplyPayload({ isCommentary: true, text: 'backend progress' }, {}), null);
  const opaqueError = 'internal opaque reason';
  const failed = guardReplyPayload({ isError: true, text: opaqueError, mediaUrl: 'debug.log' }, {});
  assert.match(failed.text, /没完成/u);
  assert.doesNotMatch(failed.text, /internal/u);
  assert.equal(failed.mediaUrl, undefined);
  assert.deepEqual(guardReplyPayload({ text: '你看下这个版本。', mediaUrl: 'proposal.pdf' }, {}), {
    text: '你看下这个版本。', mediaUrl: 'proposal.pdf',
  });
});

test('Windows Node SQLite lock errors are bounded and systemic failures are not retried', async () => {
  let calls = 0;
  await assert.rejects(retryBeforeDelivery(() => {
    calls++;
    throw Object.assign(new Error('SQLite is busy'), { code: 'ERR_SQLITE_ERROR', errcode: 261 });
  }, { pause: async () => {} }), /SQLite is busy/u);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retryBeforeDelivery(() => {
    calls++;
    throw Object.assign(new Error('SQLite is readonly'), { code: 'ERR_SQLITE_ERROR', errcode: 8 });
  }, { pause: async () => {} }), /readonly/u);
  assert.equal(calls, 1);
});

test('all native provider sends go through the exact enrollment and redact known credentials at the wire', (t) => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'mask-output-')));
  t.after(() => rmSync(state, { force: true, recursive: true }));
  const config = join(state, 'openclaw.json');
  const native = join(state, 'openclaw-weixin');
  const binding = { accountId: 'test-account', peerId: 'test-peer' };
  const fakeCredential = ['fixture', 'not', 'a', 'real', 'credential'].join('-');
  const environment = { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config };
  mkdirSync(join(native, 'accounts'), { recursive: true });
  writeFileSync(config, JSON.stringify({
    agents: { entries: { mask: {} } },
    plugins: { entries: { 'xmy-mask-native': { config: { binding } } } },
  }));
  writeFileSync(join(native, 'accounts.json'), JSON.stringify([binding.accountId]));
  writeFileSync(join(native, 'accounts', binding.accountId + '.json'), JSON.stringify({
    userId: binding.peerId, token: fakeCredential,
  }));
  const message = (content, overrides) => ({
    token: fakeCredential,
    body: { msg: { to_user_id: binding.peerId, context_token: 'fixture-context', item_list: [
      { type: 1, text_item: { text: content } },
    ], ...overrides } },
  });

  assert.equal(guardWechatRequest(message('行程准备好了'), environment).msg.item_list[0].text_item.text, '行程准备好了');
  for (const raw of [
    runtimeStack,
    '⚠️ 消息发送失败：temporary reply handler issue',
    '内部环境参数 ' + fakeCredential,
  ]) {
    const outgoing = guardWechatRequest(message(raw), environment).msg.item_list[0].text_item.text;
    assert.notEqual(outgoing, raw);
    assert.doesNotMatch(outgoing, /EPERM|reply handler|fixture-not/u);
  }
  assert.throws(() => guardWechatRequest(message('提醒', { to_user_id: 'another-peer' }), environment), /receiver/u);
  assert.throws(() => guardWechatRequest(message('提醒', { context_token: '' }), environment), /context/u);
  assert.throws(() => guardWechatRequest({ ...message('提醒'), token: 'different' }, environment), /authorization/u);
  const logfile = readFileSync(join(state, 'private-output', 'mask-exceptions.jsonl'), 'utf8');
  assert.match(logfile, /writeFileSync/u);
  assert.doesNotMatch(logfile, /fixture-not/u);
});
