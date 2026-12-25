import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import { runOffice } from '../plugins/xmy-mask-native/office/tool.mjs';
import { createOfficialWechatTurn } from '../plugins/xmy-mask-native/weixin/official-turn.mjs';
import { createWechatTyping } from '../plugins/xmy-mask-native/weixin/typing.mjs';
import { openWorkbench } from '../plugins/xmy-mask-native/weixin/workbench.mjs';
import { createPersonalTools, nativeStagingRoot } from '../plugins/xmy-mask-native/personal-data.mjs';

const channel = 'openclaw-weixin';
const quotaAllowed = { ok: true, billing_enabled: true, can_continue: true, remaining_points: 1, message: '积分充足' };
const key = (account, sender) => ['agent', 'mask', channel, account, 'direct', sender].join(':');

function fixture(renderWechatText, {
  opc, report, workbench, vision, runtime, send, resolve = () => undefined, state = mkdtempSync(join(tmpdir(), 'mask-native-chat-')),
} = {}) {
  const publicWorkspace = join(state, 'public');
  mkdirSync(publicWorkspace);
  writeFileSync(join(publicWorkspace, 'IDENTITY.md'), '共享身份');
  mkdirSync(join(publicWorkspace, 'skills'));
  const saved = new Map();
  const replies = new Map();
  const accounts = ['one', 'two'];
  mkdirSync(join(state, channel, 'accounts'), {recursive:true});
  const json = (file, value) => writeFileSync(join(state, channel, file), JSON.stringify(value));
  json('accounts.json', accounts);
  for (const id of accounts) {
    json('accounts/' + id + '.json', { userId: 'peer-' + id, token: 'placeholder-' + id, savedAt: '2026-12-01T09:00:00.000Z' });
    json('accounts/' + id + '.context-tokens.json', { ['peer-' + id]: 'context-placeholder-' + id });
    saved.set(key(id, 'peer-' + id), { sessionId: 'session-' + id });
  }
  const cfg = {gateway: {bind:'loopback'}, session: { dmScope:'per-account-channel-peer' },
    agents:{entries:{mask:{}, main:{}}}, plugins:{entries:{'xmy-mask-native':{hooks:{allowConversationAccess:true},
    config:{identityFile:join(state,'business.json'), publicWorkspace, managedAccountIds:accounts}}}}};
  let edits = 0;
  const session = {
    async getSessionEntryAsync({sessionKey}) { return saved.get(sessionKey); },
    async prepareSessionEntryPatch({sessionKey,prepare}) {
      const row=saved.get(sessionKey);
      if (!row) return null;
      const patch=await prepare(row,{existingEntry:row});
      if (patch) { Object.assign(row,patch); edits++; }
      return row;
    },
  };
  const hooks=createOfficialWechatTurn({stateDirectory:state,current:()=>cfg,session,
    route:({accountId,peer})=>({agentId:'mask',sessionKey:key(accountId,peer.id)}),
    resolve, report, renderWechatText, opc, workbench, vision, runtime, send});
  const incoming=(id,overrides={},runId,observe)=>{
    const sender='peer-'+id;
    const ctx={AccountId:id,From:sender,To:sender,OriginatingTo:sender,OriginatingChannel:channel,
      Provider:channel,ChatType:'direct',SessionKey:key(id,sender),Body:'你好',...overrides};
    observe?.(ctx);
    return hooks.reply({ctx,sessionKey:ctx.SessionKey,sendPolicy:'allow',runId}, {
      cfg,dispatcher:{
        getQueuedCounts:()=>({final:replies.get(id)?.length ?? 0}),
        sendFinalReply(payload){
          if (!replies.has(id)) replies.set(id, []);
          replies.get(id).push(payload);
          return true;
        },
      },recordProcessed(){},
      turnAdoption:{adopt(){throw Error('the model must receive the original input');},assertCurrent(){}},
    });
  };
  const deliver = (id, result, overrides = {}) => {
    const sender = 'peer-' + id;
    const context = {
      agentId: 'mask', messageChannel: channel, agentAccountId: id, requesterSenderId: sender,
      sessionKey: key(id, sender), deliveryContext: { channel, accountId:id, to:sender },
      delivery: { async send(payload) {
        if (!replies.has(id)) replies.set(id, []);
        replies.get(id).push(payload);
      } },
    };
    const owner = hooks.memoryOwner(context);
    const media = [...(result.mediaUrls ?? []).map(url => ({ url, image: true })), ...(result.files ?? [])];
    return hooks.deliverOpcMedia(media, owner, { ...context, ...overrides }, () => {
      assert.equal(hooks.memoryOwner(context)?.sessionKey, context.sessionKey);
    });
  };
  return {hooks,state,cfg,saved,replies,incoming,deliver,json,edits:()=>edits};
}

test('only raw private input and its own attachment URLs reach the workbench without confirmed reply usage', async () => {
  const messages = [];
  const f = fixture(undefined, {
    workbench: { userMessage(owner, data) { messages.push({ owner, data }); } },
    opc: { async readMedia() { return { contentType: 'image/png', buffer: Buffer.from('fixture') }; } },
  });
  await f.incoming('one', { Provider: 'webchat' });
  await f.incoming('one', { ChatType: 'group' });
  await f.incoming('one', { SessionKey: key('two', 'peer-two') });
  assert.equal(messages.length, 0);
  const time = 1797100000123;
  const raw = '  找云南团\n亲子游  ';
  await f.incoming('one', { MessageSidFull: '微信-1', MessageSid: 'fallback', CommandBody: raw.trim(), RawBody: raw,
    BodyForAgent: 'hidden', ReplyToIsQuote: true, ReplyToBody: 'history', Timestamp: time, context_token: 'placeholder',
    media: [{ url: 'https://cdn.example.invalid/quoted.png' }] });
  assert.deepEqual(messages, [{
    owner: { channelId: channel, accountId: 'one', fromUserId: 'peer-one', sessionKey: key('one', 'peer-one'), savedAt: '2026-12-01T09:00:00.000Z' },
    data: { content: raw, id: '微信-1', time },
  }]);
  const url = 'https://cdn.example.invalid/';
  const media = [{ contentType: 'image/png', url: url + 'photo' }, { contentType: 'application/pdf', url: url + 'itinerary' }];
  await f.incoming('two', { MessageSidFull: '微信-2', Body: '附件说明', media });
  const [, photo, file] = messages;
  assert.equal(photo.owner.accountId, 'two');
  assert.equal(photo.data.type, 'image');
  assert.equal(photo.data.content, '附件说明');
  assert.equal(photo.data.mediaUrl, media[0].url);
  assert.notEqual(photo.data.id, file.data.id);
  assert.equal(file.data.mediaUrl, media[1].url);
  assert.equal(file.data.type, 'file');
  await f.incoming('two', { Body: '[图片]', media: [{ path: 'private-path', contentType: 'image/png' }] });
  assert.doesNotMatch(JSON.stringify(messages), /private-path|\[图片\]|hidden|history|quoted|placeholder/u);
  const count = messages.length;
  await f.deliver('one', { mediaUrls: [url + 'poster.png'] });
  const transport = { channelId: channel, accountId: 'one' };
  const runId = '7bb2583f-b2b1-4621-a63a-ed62a984d280';
  for (const mediaUrls of [[], [f.replies.get('one')[0].mediaUrl]]) {
    const out = { to: 'peer-one', content: '机器人回复' };
    assert.equal(await f.hooks.sending({ ...out, metadata: { runId, channel, mediaUrls } }, transport), undefined);
    f.hooks.sent({ ...out, runId, success: true }, { ...transport, conversationId: out.to, runId });
  }
  assert.equal(messages.length, count);
});

test('identical WeChat replies use their own turn totals only after a matching successful receipt', async () => {
  const replies = [];
  const f = fixture(undefined, {
    workbench: { userMessage() {}, assistantMessage(owner, item) { replies.push([owner.accountId, item]); } },
  });
  const content = '收到';
  const first = '7bb2583f-b2b1-4621-a63a-ed62a984d280', second = '7bb2583f-b2b1-4621-a63a-ed62a984d281';
  const transport = accountId => ({ accountId, channelId: channel });
  const sending = (id, runId) => f.hooks.sending({ to: 'peer-' + id, content, metadata: { channel, runId } }, transport(id));
  const sent = (id, runId, success = true) =>
    f.hooks.sent({ to: 'peer-' + id, runId, success, content }, transport(id));
  const capture = (id, usage, kind = 'final') => f.hooks.normalizeReplyMedia({
    channel, sessionKey: key(id, 'peer-' + id), runId: 'model-' + id, kind, payload: { text: content },
    usageState: { usage, lastUsage: { input: 1, output: 1 }, contextUsedTokens: 999 },
  }, transport(id));
  await Promise.all([f.incoming('one'), f.incoming('two')]);
  const usage = { input: 31, output: 8 };
  capture('one', usage);
  capture('two', { input: 82, output: 4 });
  await sending('one', first);
  await sending('two', second);
  sent('one', second);
  sent('two', first);
  sent('two', second, false);
  sent('two', second);
  assert.deepEqual(replies, []);
  sent('one', first);
  sent('one', first);
  await f.incoming('two');
  capture('two', usage, 'tool');
  await sending('two', second);
  sent('two', second);
  assert.deepEqual(replies, [['one', { id: 'model-one', content, usage }]]);
});

test('same-session replies keep their own usage across out-of-order sends and queued delivery', async () => {
  const rows = [];
  const f = fixture(undefined, { workbench: { userMessage() {}, assistantMessage(_owner, item) { rows.push(item); } } });
  const transport = { channelId: channel, accountId: 'one' };
  const sessionKey = key('one', 'peer-one');
  const message = { to: 'peer-one', content: '收到' };
  const ids = ['7bb2583f-b2b1-4621-a63a-ed62a984d280', '7bb2583f-b2b1-4621-a63a-ed62a984d281'];
  for (const runId of ids) await f.incoming('one', {}, runId);
  function output(runId, input) {
    f.hooks.modelOutput({ runId, sessionId: 'session-one', assistantTexts: [message.content], usage: { input, output: 2 } },
      { channel, sessionKey });
  }
  output(ids[1], 20);
  output(ids[0], 10);
  for (const runId of ids) await f.hooks.sending({ ...message, metadata: { channel, runId } }, transport);
  for (const runId of ids.toReversed()) f.hooks.sent({ ...message, runId, success: true }, transport);
  assert.deepEqual(rows.map(row => [row.id, row.usage.input]), [[ids[1], 20], [ids[0], 10]]);
  await f.incoming('one', {}, 'queued');
  output('queued', 30);
  await f.hooks.sending(message, { ...transport, sessionKey, conversationId: message.to, runId: 'queued' });
  assert.equal(await f.hooks.sending(message, transport), undefined);
  f.hooks.sent({ ...message, success: true }, transport);
  assert.deepEqual(rows[2], { id: 'queued', content: message.content, usage: { input: 30, output: 2 } });
});

test('WeChat direct and queued replies retain only public text with the exact confirmed usage', async t => {
  const rows = [], reports = [];
  const f = fixture(undefined, {
    report: row => reports.push(row),
    workbench: { assistantMessage(_owner, row) { rows.push(row); } },
  });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const to = 'peer-one', sessionKey = key('one', to);
  const transport = { channelId: channel, accountId: 'one' };
  const hidden = /TEST_HIDDEN|TEST_MODEL|think_never_used|User is asking|Current model identity|volcengine|doubao-seed/iu;
  for (const queued of [false, true]) {
    for (const text of [
      'TEST_HIDDEN_A</think_never_used_123456>\n\n周六九点见。',
      'User is asking: TEST_HIDDEN_B.\nCurrent model identity: TEST_MODEL_B.',
      '我当前使用的模型是 volcengine/doubao-seed-2-0-mini-000000。',
    ]) {
      const runId = crypto.randomUUID(), usage = { input: rows.length + 1, output: 4 };
      await f.incoming('one', {}, runId);
      let content = text;
      if (queued) {
        const normalized = f.hooks.normalizeReplyMedia({ channel, sessionKey, runId, kind: 'final',
          payload: { text }, usageState: { sessionId: 'session-one', usage } }, transport);
        assert.ok(!normalized?.cancel);
        const core = await f.hooks.sending({ to, content: normalized?.payload?.text ?? text },
          { ...transport, sessionKey, conversationId: to, runId });
        assert.ok(!core?.cancel);
        content = core?.content ?? normalized?.payload?.text ?? text;
      } else {
        // Tencent can skip the final payload hook on the native path.
        f.hooks.modelOutput({ runId, sessionId: 'session-one', assistantTexts: [text], usage }, { channel, sessionKey });
      }
      const provider = await f.hooks.sending({ to, content, metadata: queued ? { channel } : { channel, runId } }, transport);
      assert.ok(!provider?.cancel);
      content = provider?.content ?? content;
      assert.ok(content.trim());
      assert.doesNotMatch(content, hidden);
      if (text.startsWith('TEST_HIDDEN_A')) assert.equal(content, '周六九点见。');
      const before = rows.length;
      const receipt = { to, content, success: true, runId: queued ? undefined : runId };
      f.hooks.sent(receipt, transport);
      f.hooks.sent(receipt, transport);
      assert.deepEqual(rows.slice(before), [{ id: runId, content, usage }]);
    }
  }
  assert.doesNotMatch(JSON.stringify(reports), hidden);
});

test('normal English, model comparisons and an owned file pass through WeChat unchanged', async t => {
  const f = fixture();
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const to = 'peer-one', sessionKey = key('one', to);
  const transport = { channelId: channel, accountId: 'one' };
  await f.incoming('one');
  const file = join(f.saved.get(sessionKey).spawnedCwd, 'Analysis.txt');
  const english = 'Market analysis: A three-day trip to Paris.\nDay 1: Visit the Louvre.';
  writeFileSync(file, english);
  for (const content of [english, '豆包和 DeepSeek 各有什么优势？这是两款模型的公开对比。']) {
    assert.equal(await f.hooks.sending({ to, content, metadata: { channel, runId: crypto.randomUUID() } }, transport), undefined);
    const event = { to, content, metadata: { channel, accountId: 'one', mediaUrls: [file] } };
    assert.equal(await f.hooks.sending(event, { ...transport, sessionKey, conversationId: to }), undefined);
    assert.equal(await f.hooks.sending(event, transport), undefined);
  }
  assert.equal(readFileSync(file, 'utf8'), english);
});

test('workbench errors never interrupt WeChat or include raw data in diagnostics', async () => {
  const reports = [];
  const f = fixture(undefined, {
    report: row => reports.push(row),
    workbench: {
      userMessage() { throw new Error('sensitive failure'); },
      assistantMessage() { throw new Error('sensitive failure'); },
    },
  });
  assert.equal(await f.incoming('one'), undefined);
  const context = { channelId: channel, accountId: 'one' };
  const runId = '7bb2583f-b2b1-4621-a63a-ed62a984d280';
  const out = { to: 'peer-one', content: '你好' };
  f.hooks.modelOutput({ runId: 'model', sessionId: 'session-one', assistantTexts: [out.content], usage: { input: 5, output: 2 } },
    { channel, sessionKey: key('one', out.to) });
  assert.equal(await f.hooks.sending({ ...out, metadata: { channel, runId } }, context), undefined);
  f.hooks.sent({ ...out, runId, success: true }, context);
  assert.deepEqual(reports.map(row => row.source), ['workbench-message', 'workbench-message']);
  assert.doesNotMatch(JSON.stringify(reports), /sensitive failure/u);
});

if (process.env.XMY_QR_ROUTING_SDK && process.env.XMY_QR_TENCENT_DIST) {
  test('installed Tencent and OpenClaw hooks preserve the workbench message boundary offline', async t => {
    const rows = [];
    const state = mkdtempSync(join(tmpdir(), 'mask-workbench-hooks-'));
    const workbench = openWorkbench({ stateDirectory: state, origin: 'https://workbench.example.invalid', token: 'fixture',
      now: () => 1797100000123,
      async request(url, init) {
        if (url.endsWith('/quota')) return Response.json(quotaAllowed);
        if (url.endsWith('/message')) rows.push(JSON.parse(init.body));
        return Response.json({ ok: true, applied: true });
      } });
    t.after(() => { workbench.close(); rmSync(state, { recursive: true, force: true }); });
    workbench.bound({ accountId: 'one', senderId: 'peer-one', savedAt: '2026-12-01T09:00:00.000Z', mobile: '139' + '0'.repeat(8) });
    await workbench.flush();
    const before = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = state;
    t.after(() => {
      if (before === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = before;
    });
    const sdk = name => import(pathToFileURL(join(dirname(process.env.XMY_QR_ROUTING_SDK), name)));
    const stock = name => import(pathToFileURL(join(process.env.XMY_QR_TENCENT_DIST, 'src/messaging', name)));
    const { initializeGlobalHookRunner, resetGlobalHookRunner } = await sdk('hook-runtime.js');
    const { getGlobalHookRunner } = await sdk('plugin-runtime.js');
    const { StreamingMarkdownFilter } = await stock('markdown-filter.js');
    const render = text => {
      const filter = new StreamingMarkdownFilter();
      return filter.feed(text) + filter.flush();
    };
    const f = fixture(render, { state, workbench });
    const { finalizeInboundContext } = await sdk('reply-dispatch-runtime.js');
    const { weixinMessageToMsgContext } = await stock('inbound.js');
    const { applyWeixinMessageSendingHook, emitWeixinMessageSent } = await stock('outbound-hooks.js');
    const typedHooks = [['session_start', f.hooks.resumeWorkspace], ['llm_output', f.hooks.modelOutput],
      ['message_sending', f.hooks.sending], ['message_sent', f.hooks.sent]]
      .map(([hookName, handler]) => ({ pluginId: 'xmy-mask-native', hookName, handler }));
    initializeGlobalHookRunner({ hooks: [], plugins: [], typedHooks });
    t.after(() => resetGlobalHookRunner());
    const incoming = weixinMessageToMsgContext({ from_user_id: 'peer-one', message_id: 'provider-1',
      create_time_ms: 1797100000123, item_list: [{ type: 1, text_item: { text: '你好' } }] }, 'one');
    await f.incoming('one', finalizeInboundContext(incoming));
    const sessionKey = key('one', 'peer-one');
    const { sessionId, sessionRoot } = f.saved.get(sessionKey);
    f.saved.set(sessionKey, { sessionId });
    await getGlobalHookRunner().runSessionStart({ sessionKey, sessionId, resumedFrom: sessionId },
      { agentId: 'mask', sessionKey, sessionId });
    assert.equal(f.saved.get(sessionKey).sessionRoot, sessionRoot);
    const send = { accountId: 'one', to: 'peer-one', runId: '7bb2583f-b2b1-4621-a63a-ed62a984d280' };
    const answer = '*你好呀*';
    await getGlobalHookRunner().runLlmOutput({ runId: 'model-run', sessionId: 'session-one',
      assistantTexts: ['内部过程', answer], usage: { input: 95, output: 20, cacheRead: 5, total: 120 } },
      { agentId: 'mask', channel, sessionKey: key('one', 'peer-one'), accountId: 'one' });
    const { text, cancelled } = await applyWeixinMessageSendingHook({ ...send, text: render(answer) });
    assert.equal(cancelled, false);
    await workbench.flush();
    assert.equal(rows.length, 1);
    emitWeixinMessageSent({ ...send, content: text, success: true });
    await new Promise(resolve => setImmediate(resolve));
    await workbench.flush();
    assert.deepEqual(rows.map(row => [row.role, row.content]), [['user', '你好'], ['assistant', '你好呀']]);
    assert.equal(rows[0].message_time, 1797100000123);
    assert.equal(rows[0].conversation_id, rows[1].conversation_id);
    assert.equal(rows[0].usage, undefined);
    assert.deepEqual(rows[1].usage, { input_tokens: 100, output_tokens: 20, total_tokens: 120 });

    const inquiry = weixinMessageToMsgContext({ from_user_id: 'peer-one', message_id: 'provider-2',
      create_time_ms: 1797100000123, item_list: [{ type: 1, text_item: { text: '我现在还剩下多少积分' } }] }, 'one');
    const lookup = { ...send, runId: '7bb2583f-b2b1-4621-a63a-ed62a984d281' };
    const decision = await f.incoming('one', finalizeInboundContext(inquiry), lookup.runId);
    assert.equal(decision.queuedFinal, true);
    const balance = render(f.replies.get('one').at(-1).text);
    assert.match(balance, /工作台 AI 助理.*1 积分/u);
    const confirmed = await applyWeixinMessageSendingHook({ ...lookup, text: balance });
    assert.equal(confirmed.cancelled, false);
    emitWeixinMessageSent({ ...lookup, content: confirmed.text, success: true });
    await new Promise(resolve => setImmediate(resolve));
    await workbench.flush();
    assert.deepEqual(rows.slice(2).map(r => [r.role, r.content, r.usage]),
      [['user', '我现在还剩下多少积分', undefined], ['assistant', balance, undefined]]);
    const question = '那刚才这个数是哪来的？';
    const followup = weixinMessageToMsgContext({ from_user_id: 'peer-one', message_id: 'provider-3',
      create_time_ms: 1797100000124, item_list: [{ type: 1, text_item: { text: question } }] }, 'one');
    let forwarded;
    await f.incoming('one', finalizeInboundContext(followup), undefined, ctx => { forwarded = ctx; });
    const final = finalizeInboundContext(forwarded);
    assert.equal(final.agentText, question);
    assert.match(final.ChannelPromptContext.join(''), /工作台 AI 助理.*1 积分/u);
    await workbench.flush();
    assert.equal(rows.at(-1).content, question);
  });
}

test('Mask receives every original query and OPC attachments stay in the originating WeChat session', async () => {
  const body = '帮我找个长沙出发的云南亲子团，人均 5000 左右';
  const posterQuery = '我想要陕西的旅游海报产品';
  const resultText = '云南亲子团，1 月 18 日出发，4980 元。';
  const poster = 'https://cdn.example.invalid/poster.png';
  const image = Buffer.from('poster fixture');
  const downloads = [];
  const f = fixture(undefined, {
    resolve() { throw new Error('OPC must not depend on a business principal'); },
    opc: {
      async readMedia({ url }) {
        downloads.push(url);
        return { buffer: image, contentType: 'image/png' };
      },
    },
  });

  for (const ordinary of [
    '帮我整理这份会议纪要', '云南有哪些地方适合亲子玩？', '帮我写一段云南亲子团的推广文案',
    '查一下跟团游有哪些注意事项', '推荐一条长沙三日旅游线路', '帮我做一张陕西旅游海报',
    '帮我设计一个陕西旅游海报产品的封面', '帮我规划三亚和万宁都去的行程',
    '三亚和万宁都去的行程怎么规划', '预算 3000 元，三亚行程怎么规划', '给我写一段朋友圈文案',
  ]) {
    assert.equal(await f.incoming('one', { Body: ordinary }), undefined);
  }
  assert.equal(await f.incoming('one', { Body: body, BodyForAgent: 'wrapper text' }), undefined);
  assert.deepEqual(downloads, []);
  assert.equal(f.replies.size, 0);
  const result = { action: 'completed', reply: resultText, mediaUrls: [poster] };
  assert.deepEqual(await f.deliver('one', result), { mediaAvailable:1, mediaSubmitted:1 });
  const [media] = f.replies.get('one');
  assert.equal(f.replies.get('one').length, 1);
  const sessionKey = key('one', 'peer-one');
  assert.equal(dirname(media.mediaUrl), f.saved.get(sessionKey).spawnedCwd);
  assert.deepEqual(readFileSync(media.mediaUrl), image);
  const outbound = { to: 'peer-one', content: '', metadata: { channel, accountId: 'one', mediaUrls: [media.mediaUrl] } };
  assert.equal(await f.hooks.sending(outbound, { channelId: channel, accountId: 'one', sessionKey, conversationId: 'peer-one' }), undefined);
  assert.deepEqual(await f.hooks.sending({ ...outbound, to: 'peer-two' }, { channelId: channel, accountId: 'two' }), { cancel: true });
  assert.equal(f.replies.has('two'), false);
  assert.equal(await f.incoming('two', { Body: posterQuery }), undefined);
  assert.equal((await f.deliver('two', result)).mediaSubmitted, 1);
  assert.deepEqual(downloads, [poster, poster]);
  const [secondMedia] = f.replies.get('two');
  assert.equal(f.replies.get('two').length, 1);
  const secondSessionKey = key('two', 'peer-two');
  assert.equal(dirname(secondMedia.mediaUrl), f.saved.get(secondSessionKey).spawnedCwd);
  assert.notEqual(dirname(secondMedia.mediaUrl), dirname(media.mediaUrl));
  assert.deepEqual(readFileSync(secondMedia.mediaUrl), image);
});

test('OPC document attachments retain office extensions and bytes without trusting paths or forwarding credentials', async () => {
  const remote = 'https://cdn.example.invalid/asset';
  const contents = Buffer.from('PK\u0003\u0004 fixture');
  const called = [];
  const f = fixture(undefined, { opc: {
    async readMedia(options) {
      called.push(options);
      return { buffer: contents, contentType: 'application/octet-stream' };
    },
  } });
  await f.incoming('one');
  const file = { url: remote, name: '../../逃逸/稿件.docx', mime: '' };
  const result = { files: [
    file, { ...file, name: '备份.exe', mime: 'application/pdf' },
    { ...file, url: 'file:///tmp/confidential' }, { ...file, url: 'https://user:secret@example.invalid/a' },
  ] };
  const mismatch = await f.deliver('one', result, {deliveryContext:{ channel, accountId:'two', to:'peer-two' }});
  assert.equal(mismatch.mediaSubmitted, 0);
  assert.match(mismatch.mediaNotice, /无法.*提交/u);
  assert.equal(called.length, 0);
  const receipt = await f.deliver('one', result);
  assert.equal(receipt.mediaAvailable, 4);
  assert.equal(receipt.mediaSubmitted, 2);
  assert.equal(called.length, 2);
  for (const request of called) {
    assert.equal(request.url, remote);
    assert.equal(request.requestInit.headers, undefined);
    assert.equal(request.maxBytes, undefined, 'respect OpenClaw media size handling');
    assert.equal(request.timeoutMs, undefined, 'keep the native download timeout');
  }
  const [doc, pdf] = f.replies.get('one');
  assert.equal(f.replies.get('one').length, 2);
  assert.match(doc.mediaUrl, /opc-[a-f0-9-]+\.docx$/u);
  assert.match(pdf.mediaUrl, /opc-[a-f0-9-]+\.pdf$/u);
  assert.match(receipt.mediaNotice, /2 个附件.*无法读取/u);
  assert.equal(dirname(doc.mediaUrl), f.saved.get(key('one', 'peer-one')).spawnedCwd);
  assert.deepEqual(readFileSync(doc.mediaUrl), contents);
  assert.equal(f.replies.has('two'),false);
});

test('OPC rejects login pages and JSON errors without dropping valid documents', async () => {
  const samples = [
    ['text/html; charset=utf-8', '<form>登录</form>'],
    ['application/json', '{"error":"expired"}'],
    ['application/problem+json', '{"detail":"not found"}'],
    ['application/octet-stream', '\ufeff  <!DOCTYPE html><html>登录</html>'],
    ['application/pdf', '  {"error":"invalid signature"}'],
    ['application/pdf', '%PDF-1.7\noriginal'],
  ];
  const f = fixture(undefined, { opc: {
    async readMedia({ url }) {
      const [contentType, body] = samples[Number(new URL(url).pathname.slice(1))];
      return { buffer: Buffer.from(body), contentType };
    },
  } });
  await f.incoming('one');
  const files = samples.map((_, i) => ({ url: 'https://cdn.example.invalid/' + i, name: '稿件.pdf', mime: 'application/pdf' }));
  const result = await f.deliver('one', { reply: '请查收', files });
  assert.equal(result.mediaAvailable, 6);
  assert.equal(result.mediaSubmitted, 1);
  const [pdf] = f.replies.get('one');
  assert.equal(f.replies.get('one').length, 1);
  assert.match(pdf.mediaUrl, /\.pdf$/u);
  assert.deepEqual(readFileSync(pdf.mediaUrl), Buffer.from(samples.at(-1)[1]));
  assert.match(result.mediaNotice, /5 个附件.*无法读取/u);
});

test('OPC media download errors exclude signed URLs from diagnostics and WeChat', async () => {
  const diagnostics = [];
  const f = fixture(undefined, {
    report: row => diagnostics.push(row),
    opc: { async readMedia({ url }) { throw Object.assign(new Error('Failed: ' + url), { code: url, stderr: url }); } },
  });
  await f.incoming('one');
  const result = await f.deliver('one', { mediaUrls: ['https://cdn.example.invalid/image?signature=private-value'] });
  assert.equal(result.mediaSubmitted, 0);
  assert.equal(diagnostics[0].source, 'opc-media');
  assert.doesNotMatch(JSON.stringify([diagnostics, result, f.replies.get('one')]), /cdn\.example|private-value/u);
});

test('dynamically refreshed OPC credentials stay out of WeChat replies and diagnostics', async () => {
  const secret = 'dummy-rotated-value';
  const diagnostics = [];
  const f = fixture(undefined, { report: row => diagnostics.push(row), opc: { currentToken: () => secret } });
  await f.incoming('one');
  const event = { to: 'peer-one', content: 'text ' + secret, metadata: { channel, accountId: 'one' } };
  const preflight = { channelId: channel, accountId:'one', sessionKey:key('one','peer-one'), conversationId:'peer-one' };
  const safe = await f.hooks.sending(event, preflight);
  assert.ok(safe.content && !safe.content.includes(secret));
  assert.ok(diagnostics.length && !JSON.stringify(diagnostics).includes(secret));
});

test('seven posters are delivered in one WeChat turn without forwarding the raw itinerary', async () => {
  const query = '我想要三亚和万宁都去的行程';
  const reply = '三亚加万宁双地行程，可查询团期。';
  const urls = Array.from({ length: 7 }, (_, index) => 'https://cdn.example.invalid/poster-' + (index + 1) + '.png');
  const downloads = [];
  const downloading = Promise.withResolvers();
  const fifth = Promise.withResolvers();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const image = label => ({ buffer: Buffer.from(label), contentType: 'image/png' });
  const f = fixture(undefined, {
    opc: {
      readMedia({ url }) {
        downloads.push(url);
        downloading.resolve();
        const index = urls.indexOf(url);
        if (index === 4) fifth.resolve();
        if (index === 0) return first.promise;
        if (index === 1) return second.promise;
        return Promise.resolve(image(String(index + 1)));
      },
    },
  });
  assert.equal(await f.incoming('one', { Body: query }), undefined);
  const pending = f.deliver('one', { action: 'completed', reply, mediaUrls: urls });
  try {
    const beganBeforeCompletion = await Promise.race([
      downloading.promise.then(() => true),
      pending.then(() => false),
    ]);
    assert.equal(beganBeforeCompletion, true);
    assert.equal(f.replies.size, 0);
    assert.deepEqual(downloads.slice(0, 4), urls.slice(0, 4));
    let timer;
    try {
      const started = await Promise.race([
        fifth.promise.then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), 1_000); }),
      ]);
      assert.equal(started, true, 'download the fifth poster while the first two are still pending');
      assert.equal(f.replies.size, 0);
    } finally {
      clearTimeout(timer);
    }
    second.resolve(image('2'));
    first.resolve(image('1'));
    assert.deepEqual(await pending, { mediaAvailable: 7, mediaSubmitted: 7 });
    const posters = f.replies.get('one');
    assert.deepEqual(downloads, urls);
    assert.ok(posters.every(item => Object.keys(item).length === 1 && item.mediaUrl.endsWith('.png')));
    assert.deepEqual(posters.map(item => readFileSync(item.mediaUrl)), ['1', '2', '3', '4', '5', '6', '7'].map(label => image(label).buffer));
  } finally {
    first.resolve(image('1'));
    second.resolve(image('2'));
    await pending;
  }
});

test('paired WeChat users keep the original dispatch and separate native workspaces without business bindings', async()=>{
  const f=fixture();
  assert.deepEqual(await Promise.all([f.incoming('one'),f.incoming('two')]),[undefined,undefined]);
  const [a,b]=[...f.saved.values()];
  assert.notEqual(a.spawnedCwd,b.spawnedCwd);
  assert.equal(a.sessionRoot,a.spawnedCwd);
  assert.equal(a.permissionMode,'workspace');
  assert.equal(existsSync(join(a.spawnedCwd,'IDENTITY.md')),false);
  assert.equal(existsSync(join(a.spawnedCwd,'skills')),false);
  assert.equal('principalId' in a,false);
  assert.equal(await f.incoming('one'),undefined);
  assert.equal(f.edits(),2);
});

test('foreign, desktop and stale senders cannot acquire a WeChat workspace', async()=>{
  const f=fixture();
  for(const changes of [{From:'peer-two'}, {To:'peer-two'}, {OriginatingChannel:'webchat'},
    {SessionKey:key('two','peer-two')}, {ChatType:'group'}]){
    assert.equal((await f.incoming('one',changes)).handled,true);
  }
  assert.equal(f.edits(),0);
  assert.equal(await f.incoming('one', {Provider:'webchat',OriginatingChannel:'webchat'}), undefined);
  assert.equal(f.edits(),0);
});

test('native WeChat turns use personal memory without a business identifier', async () => {
  const f = fixture();
  const runtime = (account, peer, sessionKey = key(account, peer)) => ({
    agentId: 'mask', messageChannel: channel, agentAccountId: account, requesterSenderId: peer, sessionKey,
    assertInvocationCurrent() {},
  });
  const ownMemory = (account, peer) => {
    const context = runtime(account, peer);
    const owner = f.hooks.memoryOwner(context);
    assert.ok(owner);
    const tools = createPersonalTools(f.state, owner, context);
    assert.deepEqual(tools.map(tool => tool.name), ['xmy_mask_memory']);
    return async args => JSON.parse((await tools[0].execute('memory', args)).content[0].text);
  };
  const alice = ownMemory('one', 'peer-one');
  const bob = ownMemory('two', 'peer-two');
  assert.equal((await alice({ action: 'save', key: 'test', text: 'sample one' })).status, 'saved');
  assert.equal((await bob({ action: 'get', key: 'test' })).status, 'not_found');
  assert.equal((await bob({ action: 'save', key: 'test', text: 'sample two' })).status, 'saved');
  assert.equal((await alice({ action: 'get', key: 'test' })).memory.text, 'sample one');
  assert.equal((await bob({ action: 'get', key: 'test' })).memory.text, 'sample two');
  assert.equal(f.hooks.memoryOwner(runtime('one', 'peer-one', key('two', 'peer-two'))), undefined);
});

function reconnectFixture(t) {
  const state = mkdtempSync(join(tmpdir(), 'mask-reconnect-'));
  const callbacks = [];
  const wb = openWorkbench({
    stateDirectory: state, origin: 'https://workbench.example.invalid', token: 'fixture-only',
    request: async (url, init) => {
      if (url.endsWith('/quota')) return Response.json(quotaAllowed);
      callbacks.push(JSON.parse(init.body));
      return Response.json({ ok: true, applied: true });
    },
  });
  t.after(() => {
    wb.close();
    if (state.startsWith(join(tmpdir(), 'mask-reconnect-'))) rmSync(state, { recursive: true, force: true });
  });
  const f = fixture(undefined, { state, workbench: wb });
  const sender = 'peer-one@im.wechat';
  let stamp = Date.parse('2026-12-01T09:00:00Z');
  async function connect(id, mobile, { beforeConfirmation, send = true } = {}) {
    const savedAt = new Date(++stamp).toISOString();
    const sessionKey = key(id, sender);
    f.json('accounts.json', ['two', id]);
    f.json('accounts/' + id + '.json', { userId: sender, token: 'placeholder-' + stamp, savedAt });
    f.json('accounts/' + id + '.context-tokens.json', { [sender]: 'context-' + stamp });
    if (!f.saved.has(sessionKey)) f.saved.set(sessionKey, { sessionId: 'session-' + id });
    if (mobile) {
      wb.bound({ accountId: id, senderId: sender, savedAt, mobile });
      if (beforeConfirmation) await beforeConfirmation(access(id, sender));
      await wb.flush();
    }
    if (!send) return;
    const response = await f.incoming(id, { From: sender, To: sender, OriginatingTo: sender, SessionKey: sessionKey });
    if (mobile) assert.equal(response, undefined);
    else {
      // A legacy workspace still exists for migration, even though generation now requires a binding.
      assert.equal(response.queuedFinal, true);
      assert.match(f.replies.get(id)[0].text, /工作台绑定/u);
    }
    return access(id, sender);
  }
  function access(id, peer) {
    const sessionKey = key(id, peer);
    const context = { agentId: 'mask', messageChannel: channel, agentAccountId: id,
      requesterSenderId: peer, sessionKey, assertInvocationCurrent() {} };
    const owner = f.hooks.memoryOwner(context);
    assert.equal(owner?.sessionKey, sessionKey);
    const [memory] = createPersonalTools(state, owner, context);
    return {
      root: f.saved.get(sessionKey).sessionRoot,
      call: async args => JSON.parse((await memory.execute('memory', args)).content[0].text),
      send: path => f.hooks.sending({ to: peer, content: '文件', metadata: { channel, accountId: id, mediaUrls: [path] } },
        { channelId: channel, accountId: id, conversationId: peer, sessionKey }),
    };
  }
  return { f, wb, connect, access, sender, callbacks };
}

if (process.env.XMY_QR_ROUTING_SDK) test('only WeChat idles after 15 minutes of actual inactivity', async () => {
  const { resolveChannelResetConfig, resolveSessionResetPolicy, evaluateSessionFreshness } =
    await import(pathToFileURL(join(dirname(process.env.XMY_QR_ROUTING_SDK), 'session-store-runtime.js')));
  const { session: sessionCfg } = JSON.parse(readFileSync(new URL('../configs/mask-wechat-session.json', import.meta.url)));
  const resetOverride = resolveChannelResetConfig({ sessionCfg, channel });
  const policy = resolveSessionResetPolicy({ sessionCfg, resetType: 'direct', resetOverride });
  assert.equal(resolveChannelResetConfig({ sessionCfg, channel: 'webchat' }), undefined);
  const status = (now, lastInteractionAt = 1000000) => evaluateSessionFreshness({
    sessionStartedAt: 900000, updatedAt: now, lastInteractionAt, now, policy,
  });
  assert.equal(status(1900000).fresh, true);
  assert.equal(status(1900001).staleReason, 'idle');
  assert.equal(status(1900001, 1800000).fresh, true);
});

test('native WeChat rollover restores only the original owner workspace and keeps personal memory', async t => {
  const { f, connect, access, sender } = reconnectFixture(t);
  const account = 'one', sessionKey = key(account, sender);
  const primary = await connect(account, '139' + '0'.repeat(8));
  const get = { action: 'get', key: 'nickname' };
  assert.equal((await primary.call({ ...get, action: 'save', text: '志远' })).status, 'saved');
  writeFileSync(join(primary.root, 'plan.txt'), '云南亲子团');
  const { sessionId } = f.saved.get(sessionKey);
  const ctx = { agentId: 'mask', sessionKey, sessionId };
  const event = { sessionKey, sessionId, resumedFrom: sessionId };
  const edits = f.edits();
  f.saved.set(sessionKey, { sessionId, permissionMode: 'read-only' });
  await f.hooks.resumeWorkspace({ ...event, resumedFrom: undefined }, ctx);
  await f.hooks.resumeWorkspace({ ...event, sessionId: 'old', resumedFrom: 'old' }, ctx);
  await f.hooks.resumeWorkspace(event, { ...ctx, agentId: 'main' });
  assert.equal(f.edits(), edits);
  await f.hooks.resumeWorkspace(event, ctx);
  await f.hooks.resumeWorkspace(event, ctx);
  assert.equal(f.edits(), edits + 1);
  assert.equal(f.saved.get(sessionKey).permissionMode, 'read-only');
  const after = access(account, sender);
  assert.equal(after.root, primary.root);
  assert.equal((await after.call(get)).memory.text, '志远');
  assert.equal(readFileSync(join(after.root, 'plan.txt'), 'utf8'), '云南亲子团');
  await f.incoming('two');
  assert.equal((await access('two', 'peer-two').call(get)).status, 'not_found');
});

test('explicit unbind keeps private memory and files for the verified phone even after a robot ID change', async t => {
  const { wb, connect, callbacks } = reconnectFixture(t);
  const mobile = '139' + '0'.repeat(8);
  const original = await connect('first-im-bot', mobile);
  const get = { action: 'get', key: 'nickname' };
  assert.equal((await original.call({ ...get, action: 'save', text: 'initial' })).status, 'saved');
  writeFileSync(join(original.root, 'private.txt'), 'keep');
  const first = callbacks[0];
  wb.unbound({ mobile, robot_id: first.robot_id, binding_event_id: first.event_id });
  await wb.flush();
  const other = await connect('other-im-bot', '138' + '0'.repeat(8));
  assert.notEqual(other.root, original.root);
  assert.equal((await other.call(get)).status, 'not_found');
  const back = await connect('next-im-bot', '0086' + mobile);
  assert.equal(back.root, original.root);
  assert.equal((await back.call(get)).memory.text, 'initial');
  assert.equal(readFileSync(join(back.root, 'private.txt'), 'utf8'), 'keep');
});

test('verified workbench reconnect retains legacy memory and files but sends only through the new bot', async t => {
  const { f, wb, connect, access, sender } = reconnectFixture(t);
  const mobile = '139' + '0'.repeat(7) + '1';
  const old = await connect('legacy-im-bot');
  const file = join(old.root, 'note.txt');
  writeFileSync(file, 'private');
  const get = { action: 'get', key: 'nickname' };
  assert.equal((await old.call({ ...get, action: 'save', text: 'original' })).status, 'saved');
  const current = await connect('renewed-im-bot', mobile);
  assert.equal((await current.call(get)).memory?.text, 'original');
  assert.equal(current.root, old.root);
  assert.equal(readFileSync(join(current.root, 'note.txt'), 'utf8'), 'private');
  assert.equal(await current.send(file), undefined);
  assert.deepEqual(await old.send(file), { cancel: true });
  const sent = [];
  const writer = office(f, 'renewed-im-bot', async ({ mediaUrl }) => sent.push(mediaUrl), sender);
  const note = (await writer.read({})).files.find(item => item.name === 'note.txt');
  assert.equal((await writer.read({ id: note.id })).text, 'private');
  const receipt = await writer.write({ format: 'txt', title: '更新', sections: [{ heading: '记录', text: '已重连' }] });
  assert.equal(receipt.delivery, 'submitted');
  assert.deepEqual(sent, [join(old.root, receipt.filename)]);
  await f.incoming('two');
  const other = access('two', 'peer-two');
  assert.equal((await other.call(get)).status, 'not_found');
  assert.deepEqual(await other.send(file), { cancel: true });
  assert.equal((await current.call({ ...get, action: 'save', text: 'updated' })).status, 'saved');
  for (const id of ['legacy-im-bot', 'renewed-im-bot']) {
    unlinkSync(join(f.state, channel, 'accounts', id + '.json'));
  }
  f.json('accounts.json', ['two']);
  await wb.reconcile();
  const next = await connect('again-im-bot', '+86' + mobile);
  assert.equal((await next.call(get)).memory?.text, 'updated');
  assert.equal(next.root, old.root);
  assert.equal(await next.send(file), undefined);
  assert.equal((await office(f, 'again-im-bot', undefined, sender).read({ id: note.id })).text, 'private');
  assert.equal((await writer.read({ id: note.id })).status, 'unavailable');
});

test('upgrade restores a verified workspace before any new chat, without re-sending old messages', async t => {
  const { f, wb, connect, access, sender } = reconnectFixture(t);
  const mobile = '139' + '0'.repeat(7) + '1';
  const old = await connect('legacy-im-bot');
  const save = { action: 'save', key: 'nickname', text: 'private' };
  await old.call(save);
  await connect('next-im-bot', mobile, {
    send: false,
    async beforeConfirmation(pending) {
      assert.equal((await pending.call(save)).status, 'pending');
      assert.equal((await pending.call({action: 'list'})).status, 'pending');
    },
  });
  await wb.restoreSpaces(f.hooks.restoreWorkspace);
  const next = access('next-im-bot', sender);
  assert.equal(next.root, old.root);
  assert.equal((await next.call({action: 'list'})).memories.length, 1);
  assert.deepEqual([...f.replies.keys()], ['legacy-im-bot']);
  const edits = f.edits();
  await wb.restoreSpaces(f.hooks.restoreWorkspace);
  assert.equal(f.edits(), edits);
});

test('ambiguous retired senders do not cause automatic takeover', async t => {
  const { connect } = reconnectFixture(t);
  const first = await connect('first-im-bot');
  await first.call({action: 'save', key: 'alias', text: 'one'});
  const second = await connect('second-im-bot');
  const next = await connect('third-im-bot', '139' + '0'.repeat(7) + '3');
  assert.notEqual(next.root, first.root);
  assert.notEqual(next.root, second.root);
  assert.deepEqual((await next.call({action: 'list'})).memories, []);
});

test('rebinding the same bot to another phone does not transfer private data', async t => {
  const { connect } = reconnectFixture(t);
  const prefix = '139' + '0'.repeat(7);
  const first = await connect('same-im-bot', prefix + '1');
  assert.equal((await first.call({ action: 'save', key: 'nickname', text: 'private' })).status, 'saved');
  const file = join(first.root, 'private.txt');
  writeFileSync(file, 'private');
  const second = await connect('same-im-bot', prefix + '2');
  assert.equal((await second.call({ action: 'get', key: 'nickname' })).status, 'not_found');
  assert.notEqual(second.root, first.root);
  assert.deepEqual(await second.send(file), { cancel: true });
});

test('a queued reply authorized by the native session can complete Tencent delivery once', async () => {
  const f = fixture();
  const context = { channelId:channel, accountId:'one', conversationId:'peer-one', sessionKey:key('one','peer-one') };
  const transport = { channelId:channel, accountId:'one' };
  const message = { to:'peer-one', content:'你的个人记忆已读回。', metadata:{channel,accountId:'one'} };
  assert.deepEqual(await f.hooks.sending(message, transport), { cancel:true });
  assert.equal(await f.hooks.sending(message, context), undefined);
  const wrongRecipient = { ...message, to:'peer-two', metadata:{channel,accountId:'two'} };
  assert.deepEqual(await f.hooks.sending(wrongRecipient, {channelId:channel, accountId:'two'}), { cancel:true });
  assert.equal(await f.hooks.sending(message, transport), undefined);
  assert.deepEqual(await f.hooks.sending(message, transport), { cancel:true });
  assert.deepEqual(await f.hooks.sending(message, {...context,sessionKey:key('two','peer-two')}), { cancel:true });
});

test('the native reply attachment stays inside its verified session workspace', async () => {
  const f = fixture();
  await f.incoming('one');
  await f.incoming('two');
  const a = join(f.saved.get(key('one','peer-one')).spawnedCwd,'own.txt');
  const b = join(f.saved.get(key('two','peer-two')).spawnedCwd,'other.txt');
  writeFileSync(a,'owned by one');
  writeFileSync(b,'owned by two');
  const outbound = { to:'peer-one', content:'文件', metadata:{ channel, accountId:'one',
    runId:'7bb2583f-b2b1-4621-a63a-ed62a984d280' } };
  const send = media => f.hooks.sending({
    ...outbound,metadata:{...outbound.metadata,mediaUrls:[media]},
  }, {channelId:channel,accountId:'one'});
  assert.equal(await send(a),undefined);
  assert.deepEqual(await send(b),{cancel:true});
  assert.deepEqual(await send('https://example.test/raw-url'),{cancel:true});
});

test('queued media uses the original caption through Tencent sendMedia', async () => {
  const f = fixture(text => text.replaceAll('**', ''));
  await f.incoming('one');
  const path = join(f.saved.get(key('one', 'peer-one')).spawnedCwd, 'owned.txt');
  writeFileSync(path, 'owned by one');
  const final = { channelId: channel, accountId: 'one' };
  const preflight = { ...final, conversationId: 'peer-one', sessionKey: key('one', 'peer-one') };
  const event = { to: 'peer-one', content: '**文件**', metadata: { channel, accountId: 'one', mediaUrls: [path] } };
  assert.equal(await f.hooks.sending(event, preflight), undefined);
  assert.equal(await f.hooks.sending(event, final), undefined);
  assert.deepEqual(await f.hooks.sending(event, final), { cancel: true });
});

test('a queued attachment list permits each Tencent media unit with its own caption', async () => {
  const f = fixture();
  await f.incoming('one');
  const workspace = f.saved.get(key('one', 'peer-one')).spawnedCwd;
  const paths = [join(workspace, 'first.txt'), join(workspace, 'second.txt')];
  for (const path of paths) writeFileSync(path, 'owned by one');
  const final = { channelId: channel, accountId: 'one' };
  const preflight = { ...final, conversationId: 'peer-one', sessionKey: key('one', 'peer-one') };
  const event = (content, mediaUrls) => ({ to: 'peer-one', content, metadata: { channel, accountId: 'one', mediaUrls } });
  assert.equal(await f.hooks.sending(event('**文件**', [paths[0], paths[1], paths[1]]), preflight), undefined);
  assert.deepEqual(await f.hooks.sending(event('**文件**', [paths[1]]), final), { cancel: true });
  assert.equal(await f.hooks.sending(event('**文件**', [paths[0]]), final), undefined);
  assert.equal(await f.hooks.sending(event('', [paths[1]]), final), undefined);
  assert.equal(await f.hooks.sending(event('', [paths[1]]), final), undefined);
  assert.deepEqual(await f.hooks.sending(event('', [paths[1]]), final), { cancel: true });
});

function office(f, id, send, sender = 'peer-' + id) {
  const context = {
    agentId: 'mask', messageChannel: channel, agentAccountId: id, requesterSenderId: sender,
    sessionKey: key(id, sender), sessionId: 'session-' + id,
    deliveryContext: { channel, accountId: id, to: sender }, delivery: { send },
  };
  const owner = f.hooks.memoryOwner(context);
  const [writer, reader] = f.hooks.officeTools(owner, context, () => {
    assert.equal(f.hooks.memoryOwner(context)?.sessionKey, owner.sessionKey);
  });
  const call = tool => async args => JSON.parse((await tool.execute('office', args)).content[0].text);
  return { write: call(writer), read: call(reader), context };
}

test('unbound native WeChat users get their own office files, without shared access or a second send', async () => {
  const f = fixture();
  await Promise.all([f.incoming('one'), f.incoming('two')]);
  const sent = [];
  const a = office(f, 'one', async ({ mediaUrl }) => { sent.push(mediaUrl); });
  const b = office(f, 'two', async () => { throw new Error('no receipt'); });
  const args = { format: 'docx', title: '客户计划', sections: [{ heading: '进展', text: '本周六出发' }] };
  const receipt = await a.write(args);
  assert.equal(receipt.delivery, 'submitted');
  assert.equal(sent.length, 1);
  const entryA = f.saved.get(a.context.sessionKey);
  assert.equal(sent[0], join(entryA.sessionRoot, receipt.filename));
  const preflight = async ({ context }) => {
    const { sessionKey, agentAccountId: accountId, requesterSenderId: to } = context;
    return f.hooks.sending({ to, content: '', metadata: { channel, accountId, mediaUrls: sent } },
      { channelId: channel, sessionKey, accountId, conversationId: to });
  };
  assert.equal(await preflight(a), undefined);
  assert.deepEqual(await preflight(b), { cancel: true });
  assert.equal((await b.write({ ...args, format: 'txt' })).delivery, 'unconfirmed');
  a.context.deliveryContext.to = 'peer-two';
  assert.equal((await a.write(args)).delivery, 'not_submitted');
  a.context.deliveryContext.to = 'peer-one';
  entryA.permissionMode = 'read-only';
  assert.equal((await a.write(args)).delivery, 'not_submitted');
  assert.equal(sent.length, 1);
});

test('office lists its own drafts alongside verified WeChat uploads and paginates both', async t => {
  const f = fixture();
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  await Promise.all([f.incoming('one'), f.incoming('two')]);
  let data;
  const a = office(f, 'one', async ({ mediaUrl }) => { data = readFileSync(mediaUrl); });
  const b = office(f, 'two', async () => {});
  const digest = createHash('sha256').update('one').digest('hex').slice(0, 16);
  const staging = join(f.state, 'media', 'inbound', 'openclaw-weixin-quotes', 'one-' + digest);
  mkdirSync(staging, { recursive: true });
  const path = join(staging, '周报---d54626e4-59e8-43e1-bc18-8e24a78f17f7.docx');
  await a.write({ format: 'docx', title: '回顾', sections: [{ heading: '第一周', text: '甲'.repeat(12400) + '末行' }] });
  writeFileSync(path, data);
  await f.incoming('one', { media: [{ path }] });
  await f.incoming('one', { Body: '帮我复盘周报' });
  const { files } = await a.read({});
  assert.equal(files.length, 2);
  const { id } = files.find(file => file.name === '周报.docx');
  const draft = files.find(file => file.name.startsWith('回顾'));
  assert.notEqual(id, draft.id);
  const page = await a.read({ id });
  assert.match(page.text, /第一周/u);
  assert.equal(page.nextOffset, 12000);
  const tail = await a.read({ id, offset: page.nextOffset });
  assert.match(tail.text, /末行/u);
  assert.equal(tail.nextOffset, null);
  const draftTail = await a.read({ id: draft.id, offset: page.nextOffset });
  assert.equal(draftTail.text, tail.text);
  assert.equal(draftTail.nextOffset, null);
  assert.deepEqual(await b.read({}), { files: [] });
  assert.equal((await b.read({ id })).status, 'unavailable');
  assert.equal((await b.read({ id: draft.id })).status, 'unavailable');
  assert.equal((await b.read({ path })).status, 'unavailable');
  await f.incoming('two', { media: [{ path }] });
  assert.deepEqual(await b.read({}), { files: [] });
  f.saved.get(a.context.sessionKey).sessionId = 'next-session';
  assert.equal((await a.read({ id })).status, 'unavailable');
  assert.equal((await a.read({ id: draft.id })).status, 'unavailable');
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const detectMime = async ({ buffer }) => buffer.subarray(0, png.length).equals(png) ? 'image/png' : undefined;

// Tencent awaits each ingress. Advance the SDK's quiet window explicitly so
// tests can place another message on either side of a model submission.
function buffered(t, { generate = async () => ({ text: '处理完了' }), delivery = 'sent', quota, opc } = {}) {
  const runs = [], sent = [], input = [], output = [], reports = [], outcomes = [], waiting = new Map();
  let debouncer;
  const runtime = {
    debounce: { createInboundDebouncer(options) {
      debouncer = {
        enqueue(item) {
          const k = options.buildKey(item);
          const rows = waiting.get(k) ?? [];
          if (rows.length && !options.canAppend(item, rows)) throw Error('Different session');
          rows.push(item);
          waiting.set(k, rows);
        },
        cancelKey(k) { waiting.delete(k); },
        detach(k) {
          const rows = waiting.get(k);
          waiting.delete(k);
          return async () => {
            if (!rows) return;
            const { completion } = options.onFlush(rows, ({ dispatch }) => ({ completion: dispatch() }));
            await completion.catch(options.onError);
          };
        },
      };
      return debouncer;
    } },
    reply: { async dispatchReplyWithBufferedBlockDispatcher({ ctx, dispatcherOptions, replyOptions }) {
      const { runId } = replyOptions;
      assert.equal(replyOptions.disableBlockStreaming, true);
      assert.equal(replyOptions.suppressToolProgressMessages, true);
      if (await f.incoming(ctx.AccountId, ctx, runId)) throw Error('Unexpected batch rejection');
      runs.push(ctx);
      const payload = await generate(ctx, runs.length, async (kind, notice) => {
        const info = { kind };
        const prepared = await dispatcherOptions.beforeDeliver(notice, info);
        outcomes.push(await dispatcherOptions.deliver(prepared, info));
      }, replyOptions.abortSignal);
      f.hooks.modelOutput({
        runId, sessionId: f.saved.get(ctx.SessionKey).sessionId, assistantTexts: [payload.text],
        lastAssistant: replyOptions.abortSignal.aborted ? { stopReason: 'aborted' } :
          payload.terminated ? { stopReason: 'toolUse' } : undefined,
        usage: { input: 36, cacheRead: 4, output: 10 },
      }, { channel, sessionKey: ctx.SessionKey });
      if (payload.terminated) return;
      const info = { kind: 'final' };
      const prepared = await dispatcherOptions.beforeDeliver(payload, info);
      if (!prepared) return;
      f.hooks.normalizeReplyMedia({ channel, runId, kind: info.kind, sessionKey: ctx.SessionKey,
        payload, usageState: { usage: { input: 40, output: 10 } } }, {});
      outcomes.push(await dispatcherOptions.deliver(prepared, info));
    } },
  };
  const f = fixture(undefined, {
    runtime, opc, vision: { detectMime }, report: row => reports.push(row),
    workbench: {
      quota,
      userMessage(_owner, row) { input.push(row); },
      assistantMessage(owner, row) { output.push({ ...row, accountId: owner.accountId }); },
    },
    async send({ accountId, to, session, payloads: [payload] }) {
      const context = { channelId: channel, accountId, conversationId: to };
      const event = { to, content: payload.text };
      const core = await f.hooks.sending(event, { ...context, sessionKey: session.key });
      const provider = await f.hooks.sending(event, context);
      if (core?.cancel || provider?.cancel) throw Error('Not authorized');
      sent.push({ accountId, to, payload });
      f.hooks.sent({ ...event, success: delivery === 'sent' }, context);
      return { status: delivery };
    },
  });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  let n = 0;
  function receive(Body, id = 'one', extra = {}) {
    return f.incoming(id, { MessageSid: 'in-' + ++n, Body, ...extra });
  }
  async function upload(name, id = 'one') {
    const dir = nativeStagingRoot(f.state, id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    const image = name.endsWith('.png');
    writeFileSync(path, image ? png : '本周报价');
    assert.equal((await receive(image ? '[图片]' : '[文件]', id, {
      MediaPath: path, MediaType: image ? 'image/*' : 'text/plain',
    })).handled, true);
    return path;
  }
  const detach = (id = 'one') => debouncer.detach(key(id, 'peer-' + id));
  return { ...f, runs, sent, input, output, reports, outcomes, receive, upload, detach, flush: id => detach(id)() };
}

test('personal balance questions use one fresh workbench result per owner without model usage', async t => {
  const checks = [];
  const balances = { one: 17.654327, two: 36.25 };
  const f = buffered(t, { quota: async ({ accountId }) => {
    checks.push(accountId);
    return { status: 'allow', billingEnabled: balances[accountId] > 0, remainingPoints: balances[accountId] };
  } });
  await f.receive('我现在还剩下多少积分');
  await f.receive('查一下工作台 AI 助理的余额', 'two');
  await Promise.all([f.flush(), f.flush('two')]);
  balances.one = 0;
  await f.receive('我的积分还有多少？');
  await f.flush();
  assert.deepEqual(checks.sort(), ['one', 'one', 'two']);
  assert.equal(f.runs.length, 0);
  assert.equal(f.sent.length, 3);
  const balancesSent = account => f.sent.filter(s => s.to === 'peer-' + account)
    .map(s => s.payload.text.match(/\d+(?:\.\d+)?/gu)?.map(Number));
  assert.deepEqual(balancesSent('one'), [[17.654327], [0]]);
  assert.deepEqual(balancesSent('two'), [[36.25]]);
  assert.doesNotMatch(f.sent[2].payload.text, /充值/u);
  assert.ok(f.sent.every(s => s.to === 'peer-' + s.accountId));
  assert.deepEqual(f.output.map(r => [r.accountId, r.content, r.usage]).sort(),
    f.sent.map(s => [s.accountId, s.payload.text, undefined]).sort());
  assert.equal(new Set(f.output.map(r => r.id)).size, 3);
});

test('only the confirmed balance and the current pre-reply figure accompany follow-ups in this chat', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let remainingPoints = 3.215331;
  const f = buffered(t, { quota: async () => ({ status: 'allow', remainingPoints }) });
  await f.receive('现在多少积分');
  await f.flush();
  assert.match(f.sent[0].payload.text, /工作台 AI 助理.*3\.215331 积分/u);
  remainingPoints = 3.18;
  await f.receive('不对啊，小程序上看是3.228');
  await f.flush();
  await f.receive('那你这个积分哪里来的');
  await f.flush();
  assert.equal(f.runs.length, 2);
  for (const ctx of f.runs) {
    assert.match(ctx.ChannelPromptContext.join(''), /工作台 AI 助理.*3\.215331.*本轮.*3\.18/u);
    assert.doesNotMatch(ctx.Body, /3\.215331|3\.18/u);
  }
  assert.deepEqual(f.input.map(row => row.content), ['现在多少积分', '不对啊，小程序上看是3.228', '那你这个积分哪里来的']);
  await f.receive('那你这个积分哪里来的', 'two');
  await f.flush('two');
  assert.doesNotMatch(JSON.stringify(f.runs.at(-1)), /3\.215331|3\.18/u);
  t.mock.timers.tick(15 * 60_000);
  await f.receive('你好');
  await f.flush();
  assert.doesNotMatch(JSON.stringify(f.runs.at(-1)), /3\.215331|3\.18/u);
});

test('a new session or replacement grant cannot inherit an old balance receipt', async t => {
  const f = buffered(t, { quota: async () => ({ status: 'allow', remainingPoints: 7.345 }) });
  await f.receive('积分余额');
  await f.flush();
  f.saved.get(key('one', 'peer-one')).sessionId = 'new-chat';
  await f.receive('你刚才说了什么');
  await f.flush();
  assert.doesNotMatch(JSON.stringify(f.runs.at(-1)), /7\.345/u);
  await f.receive('积分余额');
  await f.flush();
  f.json('accounts/one.json', { userId: 'peer-one', token: 'updated', savedAt: '2026-12-02T09:00:00.000Z' });
  await f.receive('你刚才说了什么');
  await f.flush();
  assert.equal(f.runs.length, 2);
  assert.doesNotMatch(JSON.stringify(f.runs.at(-1)), /7\.345/u);
});

test('balance delivery requires confirmation and an exhausted grant keeps the workbench notice', async t => {
  const failed = buffered(t, { delivery: 'failed', quota: async () =>
    ({ status: 'allow', billingEnabled: true, remainingPoints: 8.25 }) });
  await failed.receive('查积分');
  await failed.flush();
  assert.match(failed.sent[0].payload.text, /8\.25/u);
  assert.equal(failed.output.length, 0);
  assert.equal(failed.runs.length, 0);
  await failed.receive('你上次给我的数字是什么');
  await failed.flush();
  assert.equal(failed.runs[0].ChannelPromptContext, undefined);
  const empty = buffered(t, { quota: async () =>
    ({ status: 'deny', billingEnabled: true, remainingPoints: 0, message: '本月积分已用完，请充值。' }) });
  await empty.receive('查积分');
  await empty.flush();
  assert.match(empty.sent[0].payload.text, /0 积分/u);
  assert.match(empty.sent[0].payload.text, /本月积分已用完，请充值。/u);
  assert.equal(empty.runs.length, 0);
});

test('balance lookup preserves pending files and ignores quoted balance requests', async t => {
  const f = buffered(t, { quota: async () => ({ status: 'allow', remainingPoints: 1.000001 }) });
  const path = await f.upload('pending.png');
  await f.receive('帮我看看我的剩余积分');
  await f.flush();
  assert.match(f.sent[0].payload.text, /1\.000001 积分/u);
  assert.equal(f.runs.length, 0);
  await f.receive('图里是什么');
  await f.flush();
  assert.equal(f.runs[0].media[0].path, path);
  assert.equal(await f.receive('查积分', 'one', {
    ReplyToIsQuote: true, ReplyToBody: '查积分', CommandBody: '这句话什么意思',
  }), undefined);
});

test('personal balance handling leaves other accounts, points rules and mixed requests to Mask', async t => {
  const f = buffered(t, { quota: async () => ({ status: 'allow', billingEnabled: true, remainingPoints: 29.125 }) });
  const other = ['帮我查一下小王还有多少积分', '查一下银行卡余额', '积分怎么算？', '把“查积分”翻译成英文'];
  for (const text of other) {
    await f.receive(text);
    await f.flush();
  }
  await f.receive('帮我写一段文案');
  await f.receive('查积分');
  await f.flush();
  assert.deepEqual(f.runs.map(r => r.Body), [...other, '帮我写一段文案\n查积分']);
  assert.doesNotMatch(JSON.stringify(f.runs.slice(0, other.length)), /29\.125/u);
});

test('a correction arriving during a balance check supersedes the unsent answer', async t => {
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const f = buffered(t, { quota: async () => {
    started.resolve();
    await pending.promise;
    return { status: 'allow', billingEnabled: true, remainingPoints: 7.125 };
  } });
  await f.receive('查积分');
  const run = f.flush();
  await started.promise;
  await f.receive('算了，改成帮我写个标题');
  pending.resolve();
  await run;
  await f.flush();
  assert.deepEqual(f.runs.map(r => r.Body), ['查积分\n算了，改成帮我写个标题']);
  assert.deepEqual(f.sent.map(s => s.payload.text), ['处理完了']);
  assert.deepEqual(f.output.map(r => r.content), ['处理完了']);
});

test('workbench checks the merged turn once before inference, preserves uploads and rechecks after recharge', async t => {
  const checks = [];
  const f = buffered(t, { quota: async owner => {
    checks.push(owner.accountId);
    return checks.length === 1 ? { status: 'deny', message: '请先补充积分' } : { status: 'allow' };
  } });
  const path = await f.upload('first.png');
  assert.equal(checks.length, 0);
  await f.receive('看这张');
  await f.receive('颜色怎么调');
  await f.flush();
  assert.deepEqual(checks, ['one']);
  assert.equal(f.input.length, 3);
  assert.equal(f.runs.length, 0);
  assert.deepEqual(f.sent.map(s => s.payload.text), ['请先补充积分']);
  assert.equal(f.output.length, 0);
  await f.receive('再看下颜色');
  await f.flush();
  assert.deepEqual(checks, ['one', 'one']);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].Body, '再看下颜色');
  assert.equal(f.runs[0].media[0].path, path);
  assert.equal(f.output.length, 1);
  assert.deepEqual(f.output[0].usage, { input: 40, output: 10 });
  assert.deepEqual(f.reports, []);
});

test('corrections during the quota call never emit a stale reply or an extra refusal', async t => {
  const pending = Promise.withResolvers(), first = Promise.withResolvers();
  const f = buffered(t, { quota: async () => {
    first.resolve();
    await pending.promise;
    return { status: 'deny', message: '余额不足' };
  } });
  await f.receive('帮我看下');
  const run = f.flush();
  await first.promise;
  await f.receive('看下标题');
  pending.resolve();
  await run;
  await f.flush();
  assert.equal(f.runs.length, 0);
  assert.deepEqual(f.sent.map(s => s.payload.text), ['余额不足']);
});

test('a terminal result replaces model prose and carries the first turn usage only once', async t => {
  const f = buffered(t, {
    opc: { material: ({ result }) => ({ sourceText: result.reply }) },
    generate: async (ctx, n, emit) => {
      const owner = f.hooks.memoryOwner({ agentId: 'mask', messageChannel: channel,
        agentAccountId: ctx.AccountId, sessionKey: ctx.SessionKey, requesterSenderId: ctx.From });
      const turn = f.hooks.intake.turnFor(owner, f.saved.get(ctx.SessionKey).sessionId);
      if (n === 1) {
        await f.receive('一月份');
        return { text: '未发草稿' };
      }
      turn.direct.push({ result: { reply: '一月欧洲团 9800 元' } }, { result: { reply: '第二项委托的原文' } });
      await emit('final', { text: 'No answer was returned. Ask again if you still need one.', isStatusNotice: true, isError: true });
      return { terminated: true };
    },
  });
  await f.receive('查询欧洲团');
  await f.flush();
  await f.flush();
  assert.deepEqual(f.sent.map(r => r.payload.text), ['一月欧洲团 9800 元', '第二项委托的原文']);
  assert.deepEqual(f.output.map(r => r.usage), [{ input: 80, output: 20, total: 100 }, undefined]);
  assert.equal(new Set(f.output.map(r => r.id)).size, 2);
  assert.deepEqual(f.reports, []);
});

test('a direct background result uses no new inference or repeated charge and respects changed grants', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers();
  let checks = 0;
  const f = buffered(t, {
    quota: async () => { checks++; return { status: 'allow' }; },
    opc: { material: ({ result }) => ({ sourceText: result.reply }) },
    generate: async ctx => {
      const owner = f.hooks.memoryOwner({ agentId: 'mask', messageChannel: channel,
        agentAccountId: ctx.AccountId, sessionKey: ctx.SessionKey, requesterSenderId: ctx.From });
      const turn = f.hooks.intake.turnFor(owner, f.saved.get(ctx.SessionKey).sessionId);
      const job = turn.dispatch('opc/plan', ctx.Body, () => ready.promise);
      t.mock.timers.tick(20_000);
      turn.status = (await job).localNotice.action;
      return { terminated: true };
    },
  });
  for (const id of ['one', 'two']) {
    await f.receive('给个计划', id);
    await f.flush(id);
  }
  ready.resolve({ action: 'completed', reply: '计划正文' });
  await new Promise(resolve => setImmediate(resolve));
  f.saved.get(key('two', 'peer-two')).sessionId = 'replacement';
  await f.flush('two');
  await f.flush('one');
  assert.equal(checks, 2);
  assert.equal(f.runs.length, 2);
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.sent.filter(x => x.payload.text === '计划正文').map(x => x.accountId), ['one']);
  assert.deepEqual(f.output.map(x => x.usage?.total), [50, 50, undefined]);
  assert.equal(f.reports.length, 1);
});

test('an interrupting message keeps its own usage separate from a silent deferred order', async t => {
  const ready = Promise.withResolvers();
  const f = buffered(t, {
    opc: { material: ({ result }) => ({ sourceText: result.reply }) },
    generate: async (ctx, n) => {
      if (n === 2) return { text: '新话题的回答' };
      const owner = f.hooks.memoryOwner({ agentId: 'mask', messageChannel: channel,
        agentAccountId: ctx.AccountId, sessionKey: ctx.SessionKey, requesterSenderId: ctx.From });
      const turn = f.hooks.intake.turnFor(owner, f.saved.get(ctx.SessionKey).sessionId);
      const job = turn.dispatch('opc/design', ctx.Body, () => ready.promise);
      await f.receive('换个话题');
      turn.status = (await job).localNotice.action;
      return { terminated: true };
    },
  });
  await f.receive('海报设计');
  await f.flush();
  assert.equal(f.sent.length, 0);
  await f.flush();
  ready.resolve({ action: 'completed', reply: '原任务结果' });
  await new Promise(resolve => setImmediate(resolve));
  await f.flush();
  assert.deepEqual(f.output.map(x => [x.content, x.usage?.total ?? x.usage.input + x.usage.output]),
    [['新话题的回答', 50], ['原任务结果', 50]]);
  assert.deepEqual(f.reports, []);
});

test('a late result requiring composition stays available without an unpaid follow-up model run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers(), retained = [];
  let checks = 0;
  const f = buffered(t, {
    quota: async () => ({ status: ++checks === 1 ? 'allow' : 'deny', message: '请充值' }),
    opc: { material: ({ result }) => retained.push(result.reply) },
    generate: async ctx => {
      const owner = f.hooks.memoryOwner({ agentId: 'mask', messageChannel: channel,
        agentAccountId: ctx.AccountId, sessionKey: ctx.SessionKey, requesterSenderId: ctx.From });
      const turn = f.hooks.intake.turnFor(owner, f.saved.get(ctx.SessionKey).sessionId);
      const job = turn.dispatch('opc/design', ctx.Body, () => ready.promise, undefined, 'compose');
      t.mock.timers.tick(20_000);
      await job;
      return { text: '正在处理' };
    },
  });
  await f.receive('做海报');
  await f.flush();
  ready.resolve({ action: 'completed', reply: '原本的结果' });
  await new Promise(resolve => setImmediate(resolve));
  await f.flush();
  assert.deepEqual(retained, ['原本的结果']);
  assert.equal(f.runs.length, 1);
  assert.equal(f.output.length, 1);
  assert.match(f.sent.at(-1).payload.text, /委托已返回.*请充值/u);
});

test('quota faults stop either route without exposing errors or blocking another account', async t => {
  const f = buffered(t, { quota: async owner => {
    if (owner.accountId === 'one') throw Error('private data');
    return { status: 'allow' };
  } });
  await f.receive('你好');
  await f.receive('你好', 'two');
  await Promise.all([f.flush(), f.flush('two')]);
  assert.deepEqual(f.runs.map(x => x.AccountId), ['two']);
  assert.match(f.sent.find(s => s.accountId === 'one').payload.text, /稍后再试/u);
  const result = await f.receive('引用的消息', 'one', { ReplyToIsQuote: true });
  assert.equal(result.queuedFinal, true);
  assert.match(f.replies.get('one')[0].text, /稍后再试/u);
  assert.equal(f.output.length, 1);
  assert.doesNotMatch(JSON.stringify(f.reports), /private data/u);
});

test('a revoked grant cannot use a late allow response or receive a late balance notice', async t => {
  const active = Promise.withResolvers(), done = Promise.withResolvers();
  const f = buffered(t, { quota: async owner => { active.resolve(owner); return done.promise; } });
  await f.receive('hi');
  const pending = f.flush();
  const owner = await active.promise;
  await f.hooks.balanceNotice(owner);
  assert.match(f.sent[0].payload.text, /下次.*充值/u);
  assert.equal(f.output.length, 0);
  f.json('accounts/one.json', { userId: owner.fromUserId, token: 'other', savedAt: '2026-12-02T09:00:00.000Z' });
  done.resolve({ status: 'allow' });
  await pending;
  await f.hooks.balanceNotice(owner);
  assert.equal(f.sent.length, 1);
  assert.equal(f.runs.length, 0);
});

test('serial WeChat input joins text first, multiple images, a document and corrections before one model call', async t => {
  const f = buffered(t);
  assert.equal((await f.receive('对比一下')).handled, true);
  const first = await f.upload('one.png');
  await f.upload('brief.txt');
  await f.receive('两大一小');
  const second = await f.upload('two.png');
  await f.receive('预算一万五');
  assert.equal(f.runs.length, 0);
  await f.flush();
  assert.deepEqual(f.reports, []);
  assert.equal(f.runs.length, 1);
  const [ctx] = f.runs;
  assert.equal(ctx.Body, '对比一下\n两大一小\n预算一万五');
  assert.equal(ctx.SuppressMessageReceivedHooks, true);
  assert.deepEqual(ctx.media.map(x => x.path), [first, second]);
  assert.match(ctx.ChannelPromptContext.join(''), /本周报价/u);
  assert.deepEqual(f.input.map(row => row.content), ['对比一下', undefined, undefined, '两大一小', undefined, '预算一万五']);
  assert.equal(f.sent.length, 1);
  assert.equal(f.output.length, 1);
  assert.equal(f.output[0].content, '处理完了');
  assert.deepEqual(f.output[0].usage, { input: 40, output: 10 });
  await f.receive('你好');
  await f.flush();
  assert.equal(f.runs[1].media, undefined);
  assert.equal(f.runs[1].ChannelPromptContext, undefined);
});

test('upload during generation withholds the private draft and uses the late original without another user prompt', async t => {
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  const f = buffered(t, { generate: async (_, count) => {
    if (count === 1) { started.resolve(); await done.promise; return { text: '还没收到图片' }; }
    return { text: '结合图片的结果' };
  } });
  await f.receive('帮我看看');
  const running = f.flush();
  await started.promise;
  const picture = await f.upload('late.png');
  done.resolve();
  await running;
  assert.equal(f.sent.length, 0);
  await f.flush();
  assert.deepEqual(f.reports, []);
  assert.equal(f.runs[1].media[0].path, picture);
  assert.equal(f.runs[1].Body, '帮我看看');
  assert.match(f.runs[1].ChannelPromptContext.join(''), /上一轮/u);
  assert.deepEqual(f.sent.map(x => x.payload.text), ['结合图片的结果']);
  assert.equal(f.output.length, 1);
  assert.deepEqual(f.output[0].usage, { input: 80, output: 20, total: 100 });
  assert.equal(f.input.length, 2);
});

test('successive in-flight amendments preserve the initial request and only deliver the last result', async t => {
  const f = buffered(t, { generate: async (_, count) => {
    if (count === 1) await f.receive('只选亲子团');
    if (count === 2) await f.upload('budget.png');
    return { text: '结果' + count };
  } });
  await f.receive('比较这几条路线');
  await f.flush();
  await f.flush();
  await f.flush();
  assert.deepEqual(f.reports, []);
  assert.equal(f.runs[1].Body, '比较这几条路线\n只选亲子团');
  assert.equal(f.runs[2].Body, '比较这几条路线\n只选亲子团');
  assert.equal(f.runs[2].media.length, 1);
  assert.deepEqual(f.sent.map(x => x.payload.text), ['结果3']);
  assert.equal(f.output.length, 1);
  assert.deepEqual(f.output[0].usage, { input: 120, output: 30, total: 150 });
});

test('multiple closed windows behind a slow run share one correction with every original', async t => {
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  const f = buffered(t, { generate: async (_, count) => {
    if (count === 1) { started.resolve(); await done.promise; }
    return { text: '结果' + count };
  } });
  const first = await f.upload('a.png');
  await f.receive('分析报价');
  const running = f.flush();
  await started.promise;
  const second = await f.upload('b.png');
  const images = f.detach();
  await f.upload('details.txt');
  const files = f.detach();
  await f.receive('一万五以内');
  done.resolve();
  await running;
  await images();
  await files();
  await f.flush();
  assert.deepEqual(f.reports, []);
  assert.equal(f.runs.length, 2);
  const next = f.runs[1];
  assert.equal(next.Body, '分析报价\n一万五以内');
  assert.equal(next.ReplyToBody, undefined);
  assert.deepEqual(next.media.map(i => i.path), [first, second]);
  assert.match(next.ChannelPromptContext.join(''), /本周报价/u);
  assert.deepEqual(f.sent.map(x => x.payload.text), ['结果2']);
  assert.equal(f.input.length, 5);
});

test('silent uploads, stops and different WeChat accounts never borrow another turn', async t => {
  const f = buffered(t);
  await f.receive('这份怎么改');
  const picture = await f.upload('private.png', 'two');
  await f.flush('two');
  assert.equal(f.runs.length, 0);
  await f.receive('给点建议', 'two');
  await f.flush();
  await f.flush('two');
  assert.equal(f.runs[0].media, undefined);
  assert.equal(f.runs[1].media[0].path, picture);
  assert.deepEqual(f.sent.map(x => x.to), ['peer-one', 'peer-two']);
  await f.receive('取消测试');
  f.hooks.intake.stopped({ sessions: [{ agentId: 'mask', sessionKey: key('one', 'peer-one') }] });
  await f.flush();
  assert.equal(f.runs.length, 2);
  assert.equal(await f.receive('/status'), undefined);
  assert.equal(await f.receive('引用', 'one', { ReplyToIsQuote: true }), undefined);
  assert.equal(await f.receive('语音', 'one', { Transcript: '语音' }), undefined);
  assert.deepEqual(f.reports, []);
});

test('two files and late nudges report channel suppression, never cancellation or a visible draft', async t => {
  const f = buffered(t, { generate: async (ctx, n) => {
    if (n === 1) await f.receive('开始处理');
    if (n === 2) await f.receive('人呢');
    return { text: n === 3 ? '两份内容总结' : '尚未发送的草稿' };
  } });
  await f.upload('first.txt');
  await f.upload('second.txt');
  await f.receive('用大白话解释两个文件');
  for (let i = 0; i < 3; i++) await f.flush();
  const suppressed = { visibleReplySent: false, suppression: { reason: 'channel_transform' } };
  assert.deepEqual(f.outcomes, [suppressed, suppressed, undefined]);
  assert.equal(f.runs[2].Body, '用大白话解释两个文件\n开始处理\n人呢');
  assert.equal(f.runs[2].ChannelPromptContext.join('').match(/本周报价/gu).length, 2);
  assert.deepEqual(f.sent.map(r => r.payload.text), ['两份内容总结']);
  assert.deepEqual(f.output.map(r => r.content), ['两份内容总结']);
  assert.deepEqual(f.output[0].usage, { input: 120, output: 30, total: 150 });
  assert.deepEqual(f.reports, []);
});

test('progress and queue notices never appear or consume the request before the final answer', async t => {
  const f = buffered(t, { generate: async (_, n, emit) => {
    await emit('block', { text: '正在整理' });
    await emit('tool', { text: '已读取' });
    await emit('final', { text: 'Your followup has started.', isStatusNotice: true });
    await emit('final', { text: '分析中', isReasoning: true });
    await emit('final', { text: '进度', isCommentary: true });
    if (n === 1) {
      await f.receive('用大白话');
      await emit('final', { text: 'No answer was returned. Ask again if you still need one.',
        isStatusNotice: true, isError: true });
    }
    return { text: n === 1 ? '草稿' : '最终总结' };
  } });
  await f.receive('总结两份文件');
  await f.flush();
  await f.flush();
  assert.equal(f.runs[1].Body, '总结两份文件\n用大白话');
  assert.deepEqual(f.sent.map(r => r.payload.text), ['最终总结']);
  assert.deepEqual(f.output.map(r => r.content), ['最终总结']);
  assert.equal(f.outcomes.filter(r => r?.suppression?.reason === 'channel_transform').length, 12);
  assert.deepEqual(f.reports, []);
});

test('late text starts a new ordinary task instead of repeatedly withdrawing an older answer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = buffered(t, { generate: async (ctx, n) => {
    if (n === 1) {
      t.mock.timers.tick(4800);
      await f.receive('查三亚海报');
    }
    return { text: '已答复' + n };
  } });
  await f.receive('整理报价');
  await f.flush();
  await f.flush();
  assert.deepEqual(f.runs.map(x => x.Body), ['整理报价', '查三亚海报']);
  assert.deepEqual(f.sent.map(x => x.payload.text), ['已答复1', '已答复2']);
  assert.deepEqual(f.reports, []);
});

test('a superseded unsent dispatch stops the draft model loop without aborting the merged turn', async t => {
  const signals = [], submissions = [], actions = [];
  const f = buffered(t, { generate: async (ctx, n, emit, signal) => {
    signals.push(signal);
    if (n === 1) await f.receive('顺时针');
    const owner = f.hooks.memoryOwner({ agentId: 'mask', messageChannel: channel,
      agentAccountId: ctx.AccountId, sessionKey: ctx.SessionKey, requesterSenderId: ctx.From });
    const turn = f.hooks.intake.turnFor(owner, f.saved.get(ctx.SessionKey).sessionId);
    const result = await turn.dispatch('opc/design', ctx.Body, ({ onSubmit }) => {
      onSubmit();
      submissions.push(ctx.Body);
      return { action: 'completed' };
    }, signal);
    actions.push(result.localNotice?.action ?? result.action);
    if (signal.aborted) return { text: 'Aborted', isError: true };
    return { text: '已按最终要求处理' };
  } });
  await f.receive('把三碗菜换个顺序');
  await f.flush();
  await f.flush();
  assert.deepEqual(signals.map(s => s.aborted), [true, false]);
  assert.deepEqual(actions, ['superseded', 'completed']);
  assert.deepEqual(submissions, ['把三碗菜换个顺序\n顺时针']);
  assert.deepEqual(f.sent.map(m => m.payload.text), ['已按最终要求处理']);
  assert.equal(f.output.length, 1);
  assert.deepEqual(f.output[0].usage, { input: 80, output: 20, total: 100 });
  assert.deepEqual(f.reports, []);
});

test('a long task can acknowledge once and the next progress question cannot submit the edit again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = Promise.withResolvers();
  let calls = 0;
  const f = buffered(t, { generate: async (ctx, n) => {
    const owner = f.hooks.memoryOwner({ agentId: 'mask', messageChannel: channel,
      agentAccountId: ctx.AccountId, sessionKey: ctx.SessionKey, requesterSenderId: ctx.From });
    const turn = f.hooks.intake.turnFor(owner, f.saved.get(ctx.SessionKey).sessionId);
    const pending = turn.dispatch('opc/design', ctx.Body, ({ onSubmit }) => {
      onSubmit();
      calls++;
      return result.promise;
    });
    if (n === 1) t.mock.timers.tick(20_000);
    assert.equal((await pending).localNotice.action, 'pending');
    return { text: n === 1 ? '正在处理，做好后发你。' : '还在等修图结果。' };
  } });
  await f.receive('把这两碗粉对调一下');
  await f.flush();
  await f.receive('处理了吗');
  await f.flush();
  assert.deepEqual(f.runs.map(x => x.Body), ['把这两碗粉对调一下', '处理了吗']);
  assert.deepEqual(f.sent.map(x => x.payload.text), ['正在处理，做好后发你。', '还在等修图结果。']);
  assert.equal(calls, 1);
  f.hooks.intake.stopped({ sessions: [{ agentId: 'mask', sessionKey: key('one', 'peer-one') }] });
  result.resolve({ action: 'completed' });
  assert.deepEqual(f.reports, []);
});

test('an actionable error is not a withdrawn draft and does not replay an earlier request', async t => {
  const f = buffered(t, { generate: async (_, n) => {
    if (n === 1) {
      await f.receive('核对状态');
      return { text: '提交状态不确定，请核对。', isError: true };
    }
    return { text: '核对结果' };
  } });
  await f.receive('提交文件');
  await f.flush();
  await f.flush();
  assert.deepEqual(f.sent.map(r => r.payload.text), ['提交状态不确定，请核对。', '核对结果']);
  assert.equal(f.runs[1].Body, '核对状态');
});

test('typing uses a verified peer, ignores late tickets and stops on a changed grant', async t => {
  const f = fixture();
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const calls = [], failed = [], callbacks = [];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const owner = id => ({ accountId: id, fromUserId: 'peer-' + id, savedAt: '2026-12-01T09:00:00.000Z' });
  const late = Promise.withResolvers();
  const typing = createWechatTyping({ stockPackage: 'fixture', stateDirectory: f.state, report: e => failed.push(e),
    load: async () => ({
      assertActive() {}, status: { TYPING: 1, CANCEL: 2 },
      resolveAccount: (_, accountId) => ({ accountId, token: 'placeholder-' + accountId, enabled: true }),
      getConfig: ({ ilinkUserId, contextToken }) => {
        assert.equal(contextToken, 'context-placeholder-' + ilinkUserId.slice(5));
        return ilinkUserId === 'peer-one' ? { ret: 0, typing_ticket: 'ticket-one' } : late.promise;
      },
      sendTyping: ({ body }) => calls.push([body.ilink_user_id, body.typing_ticket, body.status]),
      createTypingCallbacks(opts) {
        callbacks.push(opts);
        return { onReplyStart: async () => opts.start(), onCleanup: () => {
          try { opts.stop(); } catch (e) { opts.onStopError(e); }
        } };
      },
    }) });
  const verify = async () => ({ cfg: f.cfg });
  const first = typing(owner('one'), verify);
  const other = typing(owner('two'), verify);
  await tick();
  assert.equal(callbacks[0].keepaliveIntervalMs, 5000);
  other.stop();
  late.resolve({ ret: 0, typing_ticket: 'ticket-two' });
  await tick();
  first.resume();
  first.stop();
  first.stop();
  first.resume();
  assert.deepEqual(calls, [1, 1, 2].map(status => ['peer-one', 'ticket-one', status]));
  assert.deepEqual(failed, []);
  const next = typing(owner('one'), verify);
  await tick();
  f.json('accounts/one.json', { userId: 'peer-one', token: 'new-grant', savedAt: '2026-12-02T10:00:00Z' });
  assert.throws(() => callbacks[1].start(), /grant changed/);
  next.stop();
  assert.equal(calls.length, 4);
  assert.equal(failed[0].source, 'wechat-typing');
  assert.doesNotMatch(JSON.stringify(failed), /placeholder|ticket-one|peer-one/u);
});

test('pending turns recheck identity and workspace and never replay a failed provider send', async t => {
  const f = buffered(t, { delivery: 'failed' });
  await f.receive('旧会话');
  f.saved.get(key('one', 'peer-one')).sessionId = 'replacement';
  await f.flush();
  await f.receive('旧绑定', 'two');
  f.json('accounts/two.json', { userId: 'peer-two', token: 'placeholder-two', savedAt: '2026-12-02T10:00:00Z' });
  await f.flush('two');
  assert.equal(f.runs.length, 0);
  assert.equal(f.reports.length, 2);
  await f.receive('新会话');
  await f.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.output.length, 0);
  assert.deepEqual(f.reports.slice(2).map(row => row.source), ['official-sent', 'wechat-intake']);
});

test('standalone uploads wait silently in send order for the next instruction, isolated per WeChat', async t => {
  const messages = [];
  const f = fixture(undefined, { workbench: { userMessage(_owner, message) { messages.push(message); } } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const a = office(f, 'one'), b = office(f, 'two');
  const names = ['one.png', 'brief.txt', 'two.png'];
  for (const name of names) {
    const path = join(dir, name);
    const label = name.endsWith('.png') ? '[图片]' : '[文件]';
    writeFileSync(path, name === 'brief.txt' ? '本次资料' : png);
    const turn = await f.incoming('one', { Body: label, CommandBody: label, MediaPath: path,
      MediaType: label === '[图片]' ? 'image/*' : 'application/octet-stream', MessageSid: name });
    assert.deepEqual(turn, { handled: true, queuedFinal: false, counts: { final: 0 } });
  }
  assert.equal(messages.length, 3);
  assert.equal(f.replies.size, 0);
  let next;
  const capture = ctx => { next = ctx; };
  assert.equal(await f.incoming('two', { Body: '把刚才的文件做成课件' }, undefined, capture), undefined);
  assert.equal(next.media, undefined);
  assert.equal(next.ChannelPromptContext, undefined);
  assert.deepEqual((await b.read({})).files, []);
  assert.equal(await f.incoming('one', { Body: '怎么回事？', ChannelPromptContext: ['已有上下文'] }, undefined, capture), undefined);
  assert.equal(next.ChannelPromptContext[0], '已有上下文');
  assert.match(next.ChannelPromptContext[1], /本次资料/u);
  assert.deepEqual(next.media.map(x => x.fileName), ['one.png', 'two.png']);
  assert.equal(messages.length, 5);
  assert.equal(messages.at(-1).content, '怎么回事？');
  assert.equal(messages.at(-1).mediaUrl, undefined);
  const files = (await a.read({})).files;
  assert.deepEqual(files.map(file => file.name), names);
  assert.deepEqual(files.map(file => file.uploadOrder), [1, 2, 3]);
  assert.equal((await a.read({ id: files[1].id })).text, '本次资料');
  assert.equal((await b.read({ id: files[1].id })).status, 'unavailable');
  assert.equal(await f.incoming('one', { Body: '谢谢' }), undefined);
  assert.ok((await a.read({})).files.every(file => !file.uploadOrder));
  assert.equal((await a.read({ id: files[1].id })).text, '本次资料');
});

test('a changed upload cannot replace the original, other documents still reach the same native turn', async t => {
  const f = fixture(undefined, { vision: { detectMime } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const photo = join(dir, 'first.jpg'), doc = join(dir, 'brief.docx');
  const { data } = await runOffice({ input: { format: 'docx', title: '报价', sections: [{ heading: '金额', text: '本次报价 4180 元' }] } });
  writeFileSync(photo, png);
  writeFileSync(doc, data);
  await f.incoming('one', { Body: '[图片]', MediaPath: photo, MediaType: 'image/*' });
  await f.incoming('one', { Body: '[文件]', MediaPath: doc });
  writeFileSync(photo, Buffer.concat([png, png]));
  let next;
  await f.incoming('one', { Body: '这个多少钱？' }, undefined, ctx => { next = ctx; });
  assert.equal(next.media, undefined);
  assert.match(next.ChannelPromptContext[0], /unavailable.*本次报价 4180 元/u);
  assert.doesNotMatch(next.ChannelPromptContext[0], /first.jpg|brief.docx|inbound/u);
  await f.incoming('one', { Body: '[文件]', MediaPath: doc });
  f.saved.get(key('one', 'peer-one')).sessionId = 'new-session';
  await f.incoming('one', { Body: '这个多少钱？' }, undefined, ctx => { next = ctx; });
  assert.equal(next.ChannelPromptContext, undefined);
});

test('a follow-up carrying a caption keeps its own photo and receives the pending one only once', async t => {
  const f = fixture(undefined, { vision: { detectMime } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'first'), second = join(dir, 'second.png');
  for (const file of [path, second]) writeFileSync(file, png);
  for (let n = 0; n < 2; n++) {
    const result = await f.incoming('one', { Body: '[图片]', MediaPath: path, MediaType: 'image/*' });
    assert.equal(result.handled, true);
  }
  let next;
  await f.incoming('one', { Body: '差在哪儿？', media: [{ path: second, contentType: 'image/png' }] },
    undefined, ctx => { next = ctx; });
  assert.deepEqual(next.media.map(x => x.path), [second, path]);
  assert.deepEqual(next.media.map(x => x.contentType), ['image/png', 'image/png']);
  assert.equal(next.Body, '差在哪儿？');
  assert.equal(f.replies.size, 0);
});

test('long documents share one page of context and resume without splitting a character', async t => {
  const f = fixture();
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const text = '甲'.repeat(5999) + '😀' + '乙'.repeat(7100);
  for (const name of ['first.txt', 'second.md']) {
    const path = join(dir, name);
    writeFileSync(path, text);
    await f.incoming('one', { Body: '[文件]', MediaPath: path });
  }
  let next;
  await f.incoming('one', { Body: '有区别吗？' }, undefined, ctx => { next = ctx; });
  const data = next.ChannelPromptContext[0];
  const entries = JSON.parse(data.slice(data.indexOf('[')));
  assert.deepEqual(entries.map(x => x.nextOffset), [5999, 5999]);
  const reader = office(f, 'one');
  for (const item of entries) {
    const more = await reader.read({ id: item.id, offset: item.nextOffset });
    assert.equal(item.text + more.text, text);
  }
});

test('owner change during image inspection prevents adding any original to the question', async t => {
  const f = fixture(undefined, { vision: { async detectMime() {
    f.saved.get(key('one', 'peer-one')).sessionId = 'replacement';
    return 'image/png';
  } } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'photo.png');
  writeFileSync(path, png);
  await f.incoming('one', { Body: '[图片]', MediaPath: path });
  let next;
  const turn = await f.incoming('one', { Body: '怎么理解？' }, undefined, ctx => { next = ctx; });
  assert.equal(turn.handled, true);
  assert.equal(next.media, undefined);
  assert.equal(next.ChannelPromptContext, undefined);
});

test('voice notes, speech transcripts, captions, quotes and bare text keep native dispatch', async t => {
  const f = fixture();
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'photo.png');
  writeFileSync(path, png);
  const media = { MediaPath: path, MediaType: 'image/*' };
  for (const message of [
    { Body: '[图片]' }, { Body: '[语音]', MediaPath: path, MediaType: 'audio/wav' },
    { Body: '帮我看图', ...media }, { Body: '[文件]', RawBody: '总结一下', ...media },
    { Body: '[图片]', ReplyToIsQuote: true, ...media }, { Body: '[语音]', Transcript: '读上图', ...media },
  ]) assert.equal(await f.incoming('one', message), undefined);
});

test('a voice memo sent as a file waits and uses native audio only when requested by its owner', async t => {
  const calls = [];
  const f = fixture(undefined, { vision: { async runFile(params) {
    calls.push(params);
    return { text: '第一段录音。' };
  } } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'memo.m4a');
  writeFileSync(path, 'fixture');
  const turn = await f.incoming('one', { Body: '[文件]', MediaPath: path, MediaType: 'application/octet-stream' });
  assert.equal(turn?.handled, true);
  assert.equal(await f.incoming('one', { Body: '整理这段录音' }), undefined);
  const a = office(f, 'one'), b = office(f, 'two');
  const { id } = (await a.read({})).files[0];
  assert.equal((await b.read({ id })).status, 'unavailable');
  assert.equal(calls.length, 0);
  assert.equal((await a.read({ id })).text, '第一段录音。');
  assert.equal((await a.read({ id })).text, '第一段录音。');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].filePath, path);
  assert.equal(calls[0].capability, 'audio');
  assert.equal(calls[0].mime, 'audio/mp4');
  assert.deepEqual(calls[0].scopeContext, { channel, sessionKey: a.context.sessionKey, chatType: 'direct' });
  writeFileSync(path, 'different recording');
  assert.equal((await a.read({ id })).status, 'unavailable');
});

test('recording reads report missing providers and discard results after session changes', async t => {
  const vision = {};
  const f = fixture(undefined, { vision });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'meeting.mp3');
  writeFileSync(path, 'test');
  await f.incoming('one', { Body: '[文件]', MediaPath: path });
  await f.incoming('one', { Body: '转写录音' });
  const a = office(f, 'one');
  const { id } = (await a.read({})).files[0];
  assert.equal((await a.read({ id })).status, 'audio_unavailable');
  vision.runFile = async () => ({ decision: { outcome: 'skipped' } });
  assert.equal((await a.read({ id })).status, 'audio_unavailable');
  vision.runFile = async () => { throw Error('private'); };
  assert.equal((await a.read({ id })).status, 'audio_failed');
  vision.runFile = async () => {
    f.saved.get(a.context.sessionKey).sessionId = 'changed';
    return { text: 'must not appear' };
  };
  assert.equal((await a.read({ id })).status, 'unavailable');
});

test('native PDF is made available on demand in a writable owner workspace only', async t => {
  const f = fixture();
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const dir = nativeStagingRoot(f.state, 'one');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'meeting.pdf');
  writeFileSync(path, '%PDF-fixture');
  assert.equal((await f.incoming('one', { Body: '[文件]', MediaPath: path })).handled, true);
  const a = office(f, 'one');
  const entry = f.saved.get(a.context.sessionKey);
  const { id } = (await a.read({})).files[0];
  entry.permissionMode = 'read-only';
  assert.equal((await a.read({ id })).status, 'unavailable');
  entry.permissionMode = 'workspace';
  const copy = await a.read({ id });
  assert.match(copy.nativeFile, /^wechat-[a-f0-9-]+\.pdf$/u);
  assert.equal(readFileSync(join(entry.sessionRoot, copy.nativeFile), 'utf8'), '%PDF-fixture');
  assert.equal((await a.read({ id })).nativeFile, copy.nativeFile);
  assert.equal((await a.read({})).files.length, 1);
});

test('direct, quoted and named WeChat images can be inspected on demand without OPC or resending', async t => {
  const calls = [];
  const f = fixture(undefined, { vision: { detectMime, async describeImageFile(params) {
    calls.push(params);
    return { text: '模拟识别结果' };
  } } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const staging = nativeStagingRoot(f.state, 'one');
  mkdirSync(staging, { recursive: true });
  const paths = ['direct', 'quoted', 'document.png', 'fake.jpg'].map(name => join(staging, name));
  const original = Buffer.concat([png, Buffer.alloc(16_384)]);
  for (const path of paths) writeFileSync(path, path.endsWith('.jpg') ? 'not an image' : original);
  await f.incoming('one', { Body: '[图片]', MediaPath: paths[0], MediaType: 'image/*', media: [] });
  await f.incoming('one', { MediaPaths: [paths[1]], MediaTypes: ['image/*'] });
  await f.incoming('one', { media: paths.slice(2).map(path => ({ path })) });
  await f.incoming('one', { Body: '上图写了什么？' });
  await f.incoming('two', { media: [{ path: paths[2] }] });
  const a = office(f, 'one');
  const b = office(f, 'two');
  const { files } = await a.read({});
  assert.equal(files.length, 4);
  assert.ok(files.every(x => x.kind === 'image'));
  const id = files.find(x => x.name === 'direct').id;
  assert.deepEqual(await b.read({}), { files: [] });
  assert.equal((await b.read({ id })).status, 'unavailable');
  assert.equal((await a.read({ id, path: paths[0] })).status, 'unavailable');
  assert.equal((await a.read({ id: files.find(x => x.name === 'fake.jpg').id })).status, 'unavailable');
  assert.equal(calls.length, 0);
  for (const file of files.filter(x => !x.name.endsWith('.jpg'))) {
    assert.equal((await a.read({ id: file.id, question: '读图中文字' })).text, '模拟识别结果');
    const call = calls.at(-1);
    assert.equal(call.agentId, 'mask');
    assert.equal(call.cfg, f.cfg);
    assert.equal(call.filePath, join(staging, file.name));
    assert.deepEqual(readFileSync(call.filePath), original);
    assert.equal(call.mime, 'image/png');
    assert.equal(call.workspaceDir, f.saved.get(a.context.sessionKey).sessionRoot);
    assert.deepEqual(call.scopeContext, { channel, sessionKey: a.context.sessionKey, chatType: 'direct' });
    assert.match(call.prompt, /读图中文字/u);
    assert.doesNotMatch(call.prompt, /peer-one|session-one/u);
  }
  assert.equal(calls.length, 3);
  assert.equal(f.replies.size, 0);
});

test('Word, slides and PDF embed verified WeChat or employee originals and deliver once to the owner', async t => {
  let downloads = 0;
  const f = fixture(undefined, { vision: { detectMime }, opc: {
    async readMedia() { downloads++; return { buffer: png, contentType: 'image/png' }; },
  } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const staging = nativeStagingRoot(f.state, 'one');
  mkdirSync(staging, { recursive: true });
  const path = join(staging, 'photo');
  writeFileSync(path, png);
  await f.incoming('one', { MediaPath: path, MediaType: 'image/*' });
  await f.incoming('two');
  const submitted = [];
  const a = office(f, 'one', async ({ mediaUrl }) => submitted.push(readFileSync(mediaUrl)));
  const b = office(f, 'two', async () => submitted.push(null));
  const imageId = (await a.read({})).files[0].id;
  const candidates = [{}, { viewOnly: true }];
  const items = candidates.map((_, i) => ({ image: true, url: 'https://example.invalid/poster-' + i }));
  await f.hooks.rememberResult({ items, candidates }, f.hooks.memoryOwner(a.context), a.context, () => {});
  const job = (format, id, extra) => ({ format, title: '周末亲子游', sections: [{ heading: '现场照片', imageId: id, ...extra }] });
  for (const id of [imageId, candidates[0].readId]) assert.equal((await b.write(job('docx', id))).delivery, 'not_submitted');
  for (const task of [job('pptx', candidates[1].readId), job('docx', path), job('docx', 'https://example.invalid'),
    job('docx', imageId, { image: { path } }), job('csv', imageId), job('docx', imageId, { imageLayout: 'left' })]) {
    assert.equal((await a.write(task)).delivery, 'not_submitted');
  }
  assert.equal(downloads, 0);
  assert.equal(submitted.length, 0);
  const memory = t.mock.method(process, 'availableMemory', () => 1);
  try {
    assert.equal((await a.write(job('docx', imageId))).code, 'image_size');
    assert.equal(submitted.length, 0);
  } finally { memory.mock.restore(); }
  for (const [format, id] of [['docx', imageId], ['pptx', candidates[0].readId], ['pdf', imageId]]) {
    const args = job(format, id, format === 'pptx' ? { imageLayout: 'right', text: '正文可编辑' } : {});
    const response = await a.write(args);
    assert.equal(response.delivery, 'submitted', JSON.stringify(response));
    if (format === 'pdf') assert.match(submitted.at(-1).toString('latin1'), /\/Subtype\s*\/Image/u);
    else {
      const zip = await JSZip.loadAsync(submitted.at(-1));
      const media = zip.file(/^(word|ppt)\/media\/.+\.png$/iu);
      assert.equal(media.length, 1);
      assert.deepEqual(await media[0].async('nodebuffer'), png);
    }
  }
  assert.equal(downloads, 1);
  writeFileSync(path, Buffer.concat([png, png]));
  assert.equal((await a.write(job('docx', imageId))).delivery, 'not_submitted');
  assert.equal(submitted.length, 3);
});

test('OPC input resolves only this WeChat owner and session, even without image understanding', async t => {
  const f = fixture(undefined, { vision: { detectMime } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  const staging = nativeStagingRoot(f.state, 'one');
  mkdirSync(staging, { recursive: true });
  const path = join(staging, 'quoted');
  const original = Buffer.concat([png, Buffer.alloc(16384)]);
  writeFileSync(path, original);
  await f.incoming('one', { MediaPaths: [path], MediaTypes: ['image/*'] });
  await f.incoming('two');
  const a = office(f, 'one'), b = office(f, 'two');
  const root = f.saved.get(a.context.sessionKey).sessionRoot;
  writeFileSync(join(root, 'sample.png'), png);
  const list = (await a.read({})).files;
  const ids = ['quoted', 'sample.png'].map(name => list.find(file => file.name === name).id);
  const prepare = ({ context }, ids) => f.hooks.prepareImages(ids, f.hooks.memoryOwner(context),
    context, () => {}, new AbortController().signal);
  for (const id of ids) await assert.rejects(prepare(b, [id]));
  await assert.rejects(prepare(a, [path]));
  const input = await prepare(a, ids);
  assert.deepEqual(input.images.map(file => file.read()), [original, png]);
  writeFileSync(path, png);
  assert.throws(() => input.images[0].read());
  await assert.rejects(prepare(a, ids));
  f.saved.get(a.context.sessionKey).sessionId = 'next-session';
  await assert.rejects(input.verify());
  assert.equal(f.replies.size, 0);
});

test('a view-only OPC image remains view-only when the workspace index is rebuilt', async t => {
  const f = fixture(undefined, { vision: { detectMime }, opc: {
    async readMedia() { return { buffer: png, contentType: 'image/png' }; },
  } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  await f.incoming('one');
  const a = office(f, 'one');
  const owner = f.hooks.memoryOwner(a.context);
  const candidates = [{ viewOnly: true }];
  const items = [{ url: 'https://docs.example.invalid/sheet', image: true }];
  await f.hooks.rememberResult({ items, candidates }, owner, a.context, () => {});
  await a.read({ id: candidates[0].readId });
  f.saved.get(a.context.sessionKey).sessionId = a.context.sessionId = 'next-session';
  const [, reader] = f.hooks.officeTools(owner, a.context, () => {});
  const { files: [file] } = JSON.parse((await reader.execute('list', {})).content[0].text);
  assert.equal(file.viewOnly, true);
  await assert.rejects(f.hooks.prepareImages([file.id], owner, a.context, () => {}, new AbortController().signal));
});

test('workspace pictures never return invented details on missing vision, provider failure or session change', async t => {
  let calls = 0;
  const f = fixture(undefined, { vision: { detectMime, async describeImageFile() {
    calls++;
    if (calls === 1) return { decision: { outcome: 'skipped' } };
    if (calls === 2) return { decision: { outcome: 'scope-deny' } };
    if (calls === 3) throw new Error('secret-provider-url');
    if (calls === 4) return { text: ' ' };
    f.saved.get(a.context.sessionKey).sessionId = 'changed';
    return { text: 'must not escape' };
  } } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  await f.incoming('one');
  const a = office(f, 'one');
  const root = f.saved.get(a.context.sessionKey).sessionRoot;
  const path = join(root, 'poster.png');
  writeFileSync(path, png);
  const { id } = (await a.read({})).files[0];
  const fallback = await a.read({ id });
  assert.equal(fallback.status, 'vision_unavailable');
  assert.equal(fallback.nativeFile, 'poster.png');
  const denied = await a.read({ id });
  assert.equal(denied.status, 'vision_unavailable');
  assert.equal(denied.nativeFile, undefined);
  const error = await a.read({ id });
  assert.equal(error.status, 'vision_failed');
  assert.doesNotMatch(JSON.stringify(error), /secret-provider-url|workspaces/u);
  assert.equal((await a.read({ id })).status, 'vision_failed');
  const stale = await a.read({ id });
  assert.equal(stale.status, 'unavailable');
  assert.equal(stale.text, undefined);
  assert.deepEqual(readFileSync(path), png);
  assert.equal(calls, 5);
});

test('OPC read references stay private and never send, even during a simultaneous review or a session change', async t => {
  let downloads = 0;
  const f = fixture(undefined, { opc: { async readMedia() {
    downloads++;
    if (downloads === 2) f.saved.get(a.context.sessionKey).sessionId = 'changed';
    return { buffer: Buffer.from('%PDF-1.7\nfixture'), contentType: 'application/pdf' };
  } } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  await Promise.all([f.incoming('one'), f.incoming('two')]);
  const a = office(f, 'one', undefined);
  const b = office(f, 'two', undefined);
  const candidates = [{ label: '活动.pdf' }, { label: '行程.pdf' }];
  const items = candidates.map((_, i) => ({ url: 'https://docs.example.invalid/' + i + '?signature=not-visible' }));
  await f.hooks.rememberResult({ name: '策划', sourceText: '周末安排', items, candidates },
    f.hooks.memoryOwner(a.context), a.context, () => {});
  const id = candidates[0].readId;
  assert.ok(id);
  assert.deepEqual(await b.read({}), { files: [] });
  assert.equal((await b.read({ id })).status, 'unavailable');
  assert.equal(downloads, 0);
  const [first, second] = await Promise.all([a.read({ id }), a.read({ id })]);
  assert.equal(downloads, 1);
  assert.match(first.nativeFile, /^opc-[a-f0-9-]+\.pdf$/u);
  assert.deepEqual(first, second);
  assert.doesNotMatch(JSON.stringify(first), /signature|https:|workspaces/u);
  assert.equal((await a.read({ id: candidates[1].readId })).status, 'unavailable');
  assert.equal(items[1].local, undefined);
  assert.equal((await a.read({ id })).status, 'unavailable');
  assert.equal(f.replies.size, 0);
});

async function wordFixture(text) {
  const { data } = await runOffice({ input: {
    format: 'docx', title: '民宿周末会客厅', sections: [{ heading: '活动安排', text }],
  } });
  return Buffer.from(data);
}

test('a later WeChat turn can build a real PPT from the delivered OPC Word without another download or upload', async t => {
  const buffer = await wordFixture('周六傍晚邀请十五位客人在庭院围炉煮茶');
  let downloads = 0;
  const f = fixture(undefined, { opc: { async readMedia() {
    downloads++;
    return { buffer, contentType: 'application/octet-stream' };
  } } });
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  await f.incoming('one', { Body: '帮我策划一场民宿活动' });
  const receipt = await f.deliver('one', { files: [{
    name: '民宿周末会客厅活动执行方案.docx', url: 'https://cdn.example.invalid/file?signature=private',
  }] });
  assert.equal(receipt.mediaSubmitted, 1);
  const [{ mediaUrl: original }] = f.replies.get('one');
  assert.deepEqual(readFileSync(original), buffer);

  await f.incoming('one', { Body: '用丘比特刚才那版方案做一个 PPT' });
  const sent = [];
  const a = office(f, 'one', async ({ mediaUrl }) => sent.push(mediaUrl));
  const { files } = await a.read({});
  assert.equal(files.length, 1);
  assert.doesNotMatch(JSON.stringify(files), /https:|signature|xmy-native-workspaces/u);
  const page = await a.read({ id: files[0].id });
  assert.match(page.text, /周六傍晚邀请十五位客人在庭院围炉煮茶/u);
  assert.equal(page.nextOffset, null);
  assert.equal(sent.length, 0);
  const ppt = await a.write({ format: 'pptx', title: '活动执行', sections: [{ heading: '流程', text: page.text }] });
  assert.equal(ppt.delivery, 'submitted');
  assert.deepEqual(sent, [join(dirname(original), ppt.filename)]);
  const deck = await JSZip.loadAsync(readFileSync(sent[0]), { checkCRC32: true });
  assert.match(await deck.file('ppt/slides/slide2.xml').async('string'), /周六傍晚邀请十五位客人在庭院围炉煮茶/u);
  assert.equal(downloads, 1);
  assert.equal(f.replies.get('one').length, 1);
  assert.deepEqual(readFileSync(original), buffer);
});

test('legacy OPC files require the verified workspace, including after a link replaces a listed file', async t => {
  const f = fixture();
  t.after(() => rmSync(f.state, { recursive: true, force: true }));
  await Promise.all([f.incoming('one'), f.incoming('two')]);
  const a = office(f, 'one', async () => {});
  const b = office(f, 'two', async () => {});
  const home = f.saved.get(a.context.sessionKey).sessionRoot;
  const other = f.saved.get(b.context.sessionKey).sessionRoot;
  const name = 'opc-34e6c1ca-54dc-40d6-8f5a-218dbf78fe2a.docx';
  const path = join(home, name);
  writeFileSync(path, await wordFixture('旧版方案原文'));
  const { files } = await a.read({});
  assert.equal(files.length, 1);
  const [{ id }] = files;
  assert.match((await a.read({ id })).text, /旧版方案原文/u);
  assert.deepEqual(await b.read({}), { files: [] });
  assert.equal((await b.read({ id })).status, 'unavailable');
  const foreign = join(other, name);
  writeFileSync(foreign, await wordFixture('另一位主理人的材料'));
  assert.equal((await b.read({ id })).status, 'unavailable');
  for (const args of [{ id, path: foreign }, { id: foreign }, { id: '../' + name }]) {
    assert.equal((await a.read(args)).status, 'unavailable');
  }
  unlinkSync(path);
  linkSync(foreign, path);
  assert.equal((await a.read({ id })).status, 'unavailable');
  assert.deepEqual(await a.read({}), { files: [] });
  unlinkSync(path);
  symlinkSync(process.platform === 'win32' ? other : foreign, path, process.platform === 'win32' ? 'junction' : 'file');
  assert.equal((await a.read({ id })).status, 'unavailable');
  assert.deepEqual(await a.read({}), { files: [] });
});

test('owned native reply paths reach Tencent without a file URI', async () => {
  const f = fixture();
  await f.incoming('one');
  const path = join(f.saved.get(key('one', 'peer-one')).spawnedCwd, '办公 文件.docx');
  const url = pathToFileURL(path).href;
  const payload = { text: '文件', mediaUrl: url, mediaUrls: [url] };
  const context = { channelId: channel, sessionKey: key('one', 'peer-one') };
  assert.deepEqual(f.hooks.normalizeReplyMedia({ payload }, context), {
    payload: { text: '文件', mediaUrl: path, mediaUrls: [path] },
  });
  assert.equal(f.hooks.normalizeReplyMedia({ payload }, { ...context, channelId: 'webchat' }), undefined);
});
