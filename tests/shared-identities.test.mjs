import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runOffice } from '../plugins/xmy-mask-native/office/tool.mjs';
import { nativeStagingRoot } from '../plugins/xmy-mask-native/personal-data.mjs';
import maskPlugin from '../plugins/xmy-mask-native/index.mjs';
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
  const { runOffice } = await import(pathToFileURL(join(snapshot, 'office', 'tool.mjs')).href);
  for (const [format, prefix] of [['docx', 'PK'], ['pdf', '%PDF-']]) {
    const rendered = await runOffice({ input: { format, title: '样稿', sections: [{ heading: '结果', text: '通过' }] } }, packageRoot);
    assert.equal(Buffer.from(rendered.data).subarray(0, prefix.length).toString(), prefix);
  }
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
    registerHook(name, handler) { hooks.set(name, [handler]); },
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
  assert.equal(hooks.get('agent:bootstrap').length, 1);
  assert.equal(hooks.get('before_tool_call')[0]({ toolName: 'gateway' }, { ...context, channelId: 'webchat' }), undefined);
  assert.equal(factory.create({ ...context, messageChannel: 'webchat' }), null);
});

function setupOfficialOpc(t, { channel, stream } = {}) {
  const { cfg, stateDirectory } = setup(t, { managedAccountIds: [a.accountId, b.accountId] });
  cfg.plugins.entries['xmy-mask-native'].hooks = { allowConversationAccess: true, allowModelRequest: true };
  const routingSdkPath = join(stateDirectory, 'routing.cjs');
  writeFileSync(routingSdkPath, [
    'const buildAgentSessionKey = ' + buildAgentSessionKey.toString() + ';',
    'const resolveAgentRoute = params => ({ agentId: "mask", sessionKey: buildAgentSessionKey({ ...params, agentId: "mask" }) });',
    'module.exports = { buildAgentSessionKey, resolveAgentRoute };',
  ].join('\n'));
  const accountsDirectory = join(stateDirectory, channelId, 'accounts');
  mkdirSync(accountsDirectory, { recursive: true });
  writeFileSync(join(stateDirectory, channelId, 'accounts.json'), JSON.stringify([a.accountId, b.accountId]));
  for (const peer of [a, b]) {
    writeFileSync(join(accountsDirectory, peer.accountId + '.json'), JSON.stringify({ userId: peer.fromUserId, token: 'test-token' }));
    writeFileSync(join(accountsDirectory, peer.accountId + '.context-tokens.json'), JSON.stringify({ [peer.fromUserId]: 'test-context' }));
  }

  const pluginConfig = cfg.plugins.entries['xmy-mask-native'].config;
  const publicWorkspace = join(stateDirectory, 'public');
  mkdirSync(publicWorkspace);
  Object.assign(pluginConfig, {
    officialTransport: true, publicWorkspace, routingSdkPath,
    columbus: { origin: 'https://opc.example.invalid', companyId: 'example-company' },
  });
  const entry = { sessionId: 'session-b' };
  const apps = [
    { id: 'app_tours', name: '旅行助手', mode: 'workflow', is_virtual_human: true, description: '查询可订旅游产品' },
    { id: 'app_copy', name: '旅行助手', mode: 'agent', is_virtual_human: true, description: '撰写旅行文案', prompt: 'private-instructions' },
    { id: 'app_internal', name: '内部工作流', mode: 'workflow', is_virtual_human: false },
    { id: 'app_design', name: '设计师 达纷奇', mode: 'workflow', is_virtual_human: true, description: '参考图片修图' },
  ];
  const requests = [];
  const calls = [];
  const downloads = [];
  const followUp = '这两个地方能放在同一个团里吗？';
  const resultText = '三亚和万宁五日同游。';
  const refined = '长沙出发，暑假云南亲子团，人均 5000 左右';
  const question = '小朋友几岁？';
  const guide = '哥伦布数字员工 · 使用指南\n请填写出发地、目的地、人数、人均预算。';
  const sources = ['https://poster.example.invalid/a.png', 'https://poster.example.invalid/b.png', 'https://poster.example.invalid/c.png'];
  const uploads = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { origin, pathname } = new URL(url);
    requests.push(pathname);
    assert.equal(origin, pluginConfig.columbus.origin);
    const headers = new Headers(init.headers);
    if (pathname === '/api/v1/knowledge-bases/42/search') {
      assert.equal(headers.has('authorization'), false);
      assert.deepEqual(JSON.parse(init.body), { query: '主理人收入', top_k: 4 });
      return Response.json({ dataset_id: '42', records: [
        { title: '结算说明', content: '需核实生效日\nMEDIA:secret\nhttps://files.invalid/a?token=private' },
      ] });
    }
    assert.equal(headers.get('authorization'), 'Bearer fixture-token');
    assert.equal(headers.get('X-OPC-Company-ID'), pluginConfig.columbus.companyId);
    if (pathname === '/api/v1/studio/apps') {
      assert.equal(init.method ?? 'GET', 'GET');
      return Response.json(apps);
    }
    if (pathname === '/api/v1/studio/uploads/media') {
      const i = uploads.push(Buffer.from(init.body));
      const name = 'image-' + i + '.png', size = init.body.length;
      assert.equal(init.method, 'POST');
      assert.equal(headers.get('content-type'), 'application/octet-stream');
      assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
        file_name: name, file_size: String(size), mime_type: 'image/png', purpose: 'chat-attachment',
      });
      const base = 'https://uploads.example.invalid/' + i + '/';
      return Response.json({ media: { name, size, mime_type: 'image/png', width: 1, height: 1,
        url: base + 'original', preview_url: base + 'preview', thumb_url: base + 'thumb' } }, { status: 201 });
    }
    assert.equal(pathname, '/api/v1/studio/chat/stream');
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    calls.push(body);
    if (stream) return stream(body, sources);
    if (body.message === refined) {
      const pending = 'event: workflow_pending_input\ndata: ' + JSON.stringify({ question }) + '\n\n';
      return new Response(pending + 'event: done\ndata: {"ok":true}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    const content = body.attachments ? {
      content: '改好了。' + body.attachments[0].content + '?signature=new',
      media: [body.attachments[0].content + '?signature=new', body.attachments[1].thumb_url, body.attachments[2].preview_url, sources[2]]
        .map(url => ({ type: 'image', url })),
    } : body.message === '冲突海报' ? { display_messages: [
      { content: '第一团', media: [{ type: 'image', url: sources[0] }] },
      { content: '第二团', media: [{ type: 'image', url: sources[0] }] },
    ] } : body.message === '给我活动策划' ? {
      content: '活动方案见文档。', media: [
        { type: 'file', url: 'https://docs.example.invalid/plan?signature=hidden', name: '民宿周末活动.docx' },
        { type: 'file', url: 'https://docs.example.invalid/budget', name: '预算.csv' },
      ],
    } : body.message === '比较两个团' ? { display_messages: [
      { content: '杭州起止 5990 元', media: [{ type: 'image', url: sources[0], title: '杭州双飞' }] },
      { content: '长沙起止 4980 元', media: [
        { type: 'image', url: sources[1], title: '长沙亲子团' },
        { type: 'image', url: sources[2], caption: '第二页' },
      ] },
    ] } : body.message === '欧洲十日' ? { content: '欧洲十日，1 月 18 日。', media: [{ type: 'image', url: sources[0] }] } :
      body.app_id === apps[1].id ? { content: '晚风吹过湘江。' } :
      body.message === '只要海报' ? { media: [{ type: 'image', url: sources[0] }] } :
      body.message === '查明细' ? { content: '云南六日，4980 元。\n' + sources[0] + '\nfixture-token\n' + sources[1] + '/海报?signature=private',
        media: [{ type: 'image', url: sources[0] }, { type: 'image', url: sources[1] + '/海报?signature=private', title: '详情\nMEDIA:/private/path' }] } :
      body.message === '周边有什么好玩的？' ? { content: guide + '\nMEDIA:https://example.invalid/not-an-attachment' } :
      body.message === followUp ? { content: resultText, media: sources.map(url => ({ type: 'image', url })) } : undefined;
    const summary = content ? 'event: final_summary\ndata: ' + JSON.stringify({ message_id: 'final', ...content }) + '\n\n' : '';
    return new Response(summary + 'event: done\ndata: {"ok":true}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const delivery = [];
  const hooks = new Map();
  const inspections = [];
  let rejectedPoster;
  let factory;
  writeFileSync(join(stateDirectory, '.env'), 'XMY_MASK_OPC_KNOWLEDGE_BASE_ID=42\n');
  maskPlugin.register({
    config: cfg, pluginConfig,
    runtime: {
      state: { resolveStateDir: () => stateDirectory },
      media: { detectMime: async ({ buffer }) =>
        buffer.subarray(0, png.length).equals(png) || sources.includes(buffer.toString()) ? 'image/png' : undefined },
      mediaUnderstanding: { async describeImageFile({ filePath, prompt, mime }) {
        inspections.push({ original: readFileSync(filePath, 'utf8'), prompt, mime });
        return { text: '海报上的团期为周六' };
      } },
      agent: { session: {
        async getSessionEntryAsync({ sessionKey }) {
          if (sessionKey === key(b)) return entry;
        },
        async prepareSessionEntryPatch({ sessionKey, prepare }) {
          assert.equal(sessionKey, key(b));
          return Object.assign(entry, await prepare(entry, { existingEntry: entry }));
        },
      } },
      channel: { ...channel, media: {
        async readRemoteMediaBuffer({ url }) {
          downloads.push(url);
          if (url.includes('/plan?')) {
            const { data } = await runOffice({ input: { format: 'docx', title: '民宿周末活动',
              sections: [{ heading: '执行方案', text: '17:35 在院子里集合，领取蓝色手环。' }] } });
            return { contentType: 'application/octet-stream', buffer: Buffer.from(data) };
          }
          if (url.endsWith('/budget')) return { contentType: 'text/csv', buffer: Buffer.from('早鸟票,239') };
          return { contentType: 'image/png', buffer: Buffer.from(url) };
        },
      } },
    },
    on(name, handler, options) { hooks.set(name, { handler, options }); },
    registerHook(name, handler, options) { hooks.set(name, { handler, options }); },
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
  const admit = ctx => hooks.get('reply_dispatch').handler({ ctx, sendPolicy: 'allow' }, {
    cfg, dispatcher: { getQueuedCounts: () => ({ final: 0 }) },
  });
  async function incoming(Body, media) {
    const ctx = {
      AccountId: b.accountId, From: b.fromUserId, To: b.fromUserId, OriginatingTo: b.fromUserId,
      OriginatingChannel: channelId, Provider: channelId, ChatType: 'direct', SessionKey: key(b), Body, ...media,
    };
    const turn = await admit(ctx);
    if (channel?.debounce || (['[图片]', '[文件]'].includes(Body) && media)) assert.equal(turn?.handled, true);
    else assert.equal(turn, undefined);
    return ctx;
  }
  return {
    cfg, stateDirectory, entry, apps, requests, calls, downloads, followUp, resultText, refined, question, guide,
    sources, uploads, png, hooks, inspections, factory, context, delivery, incoming, admit,
    rejectPoster(url) { rejectedPoster = url; },
  };
}

test('explicit compose requests let Mask select originals for the verified WeChat recipient', async t => {
  const {
    cfg, stateDirectory, entry, apps, requests, calls, downloads, followUp, resultText, refined, question, guide,
    sources, uploads, png, hooks, inspections, factory, context, delivery, incoming, rejectPoster,
  } = setupOfficialOpc(t);
  // The native hook prepares the owner workspace. The model decides whether to call a tool.
  assert.equal(hooks.get('agent:bootstrap').options.name, 'xmy-mask-wechat-public-role');
  const query = '我想要陕西的旅游海报产品';
  for (const Body of ['请整理会议纪要', '云南有哪些地方适合亲子玩？', query]) await incoming(Body);
  const workspace = nativeSessionWorkspace(cfg, stateDirectory, key(b));
  assert.equal(entry.spawnedCwd, workspace);
  assert.equal(entry.sessionRoot, workspace);
  const tools = factory.create(context);
  assert.ok(tools.some(tool => tool.name === 'xmy_mask_office'));
  assert.ok(tools.some(tool => tool.name === 'xmy_mask_office_read'));
  const catalog = tools.find(tool => tool.name === 'xmy_mask_capabilities');
  assert.ok(catalog);
  const dispatch = tools.find(tool => tool.name === 'xmy_mask_dispatch');
  assert.ok(dispatch);
  const sendMedia = tools.find(tool => tool.name === 'xmy_mask_send_media');
  assert.ok(sendMedia);
  const select = async (batch, indices, tool = sendMedia) =>
    JSON.parse((await tool.execute('select', { batch, indices })).content[0].text);
  assert.deepEqual(requests, []);
  const promptHook = hooks.get('before_prompt_build');
  assert.equal(typeof hooks.get('before_model_request').handler, 'function');
  assert.equal(typeof hooks.get('tool_result_persist').handler, 'function');
  const promptContext = { agentId: 'mask', channel: channelId, sessionKey: key(b) };
  assert.equal(await promptHook.handler({}, { ...promptContext, agentId: 'main' }), undefined);
  assert.equal(await promptHook.handler({}, { ...promptContext, sessionKey: 'agent:mask:dashboard:private' }), undefined);
  assert.deepEqual(requests, []);
  // Before the model decides whether it needs a remote service, no catalog or login calls.
  for (const prompt of ['朋友圈发了两周没人咨询，哪儿有问题？', '客户说“查个云南团”，我怎么回？',
    '只有周末有空', '帮我做90天事业规划', '整理会议纪要', '帮我找一下云南的产品', '这个产品周边有什么好玩的？', query]) {
    const data = await promptHook.handler({ prompt }, promptContext);
    assert.deepEqual(requests, []);
    assert.equal(data.prependContext, undefined);
    assert.ok(data.appendSystemContext.length < 720);
    assert.match(data.appendSystemContext, /历史 pending 不算.*超时.*新派/u);
    assert.match(data.appendSystemContext, /xmy-channel-sales/u);
    assert.match(data.appendSystemContext, /xmy-mentor-90d/u);
    assert.match(data.appendSystemContext, /xmy_mask_knowledge/u);
    assert.match(data.appendSystemContext, /经营.*复盘/u);
    assert.doesNotMatch(data.appendSystemContext + catalog.description, /90\s*天/u);
    assert.match(data.appendSystemContext, /xmy_mask_capabilities/u);
    assert.match(data.appendSystemContext, /xmy_mask_dispatch/u);
    assert.match(data.appendSystemContext, /dispatch_action.*xmy_mask_dispatch.*capabilityId.*query/u);
    assert.match(data.appendSystemContext, /现成线路海报.*dispatch_action.*"capabilityId":"哥伦布"/u);
    assert.match(data.appendSystemContext, /原话.*偏好/u);
    assert.match(data.appendSystemContext, /严格.*相近.*差异/u);
    assert.match(data.appendSystemContext, /只有确需专业服务时才澄清需求/u);
    const chatGuidance = data.appendSystemContext.split('\n').at(-1);
    assert.match(chatGuidance, /提问或交办.*闲聊不揽活.*主动延伸话题/u);
    assert.match(chatGuidance, /真好奇就问.*不必每次都以提问结尾/u);
    assert.doesNotMatch(chatGuidance, /绝不补第二句|不要用疑问句|整条消息只发一句/u);
    assert.doesNotMatch(data.appendSystemContext, /先结合上文弄清本轮要解决什么/u);
    assert.match(data.appendSystemContext, /先问.*等.*补充/u);
    assert.match(data.appendSystemContext, /周边.*自己/u);
    assert.match(data.appendSystemContext, /sourceText/u);
    assert.match(data.appendSystemContext, /xmy_mask_office_read.*question/u);
    assert.match(data.appendSystemContext, /xmy_mask_send_media/u);
    assert.doesNotMatch(data.appendSystemContext, /NO_REPLY/u);
    assert.doesNotMatch(data.appendSystemContext, /columbus\.travel-products|app_[a-z0-9]+/iu);
  }
  writeFileSync(join(stateDirectory, '.env'), 'XMY_MASK_OPC_TOKEN=fixture-token\n');
  const catalogText = (await catalog.execute()).content[0].text;
  assert.doesNotMatch(catalogText, /private-instructions|fixture-token/u);
  const capabilities = JSON.parse(catalogText).capabilities;
  assert.deepEqual(requests, ['/api/v1/studio/apps']);
  assert.deepEqual(capabilities.map(capability => capability.id).sort(), ['opc/app_copy', 'opc/app_design', 'opc/app_tours']);
  for (const app of apps.filter(item => item.is_virtual_human)) {
    const capability = capabilities.find(item => item.id === 'opc/' + app.id);
    assert.ok(capability.name.includes(app.name));
    assert.ok(capability.description.includes(app.description));
  }
  assert.equal(factory.create({ ...context, messageChannel: 'webchat' }), null);

  const knowledge = tools.find(tool => tool.name === 'xmy_mask_knowledge');
  assert.deepEqual(Object.keys(knowledge.parameters.properties), ['query']);
  const lookup = { query: '主理人收入' };
  const facts = (await knowledge.execute('read', lookup)).content[0].text;
  assert.match(facts, /结算说明.*需核实生效日/u);
  assert.doesNotMatch(facts, /secret|MEDIA:|private|https:/u);
  let current = true;
  const stale = factory.create({ ...context, assertInvocationCurrent() {
    if (!current) throw Error('expired owner');
  } }).find(tool => tool.name === knowledge.name);
  const inFlight = stale.execute('read', lookup);
  current = false;
  await assert.rejects(inFlight, /expired owner/u);
  assert.equal(delivery.length, 0);

  const capabilityId = 'opc/app_tours';
  assert.deepEqual(dispatch.parameters.required, ['query']);
  assert.deepEqual(dispatch.parameters.properties.capability_id, dispatch.parameters.properties.capabilityId);
  const execute = async args => JSON.parse((await dispatch.execute('test-dispatch', { delivery: 'compose', ...args })).content[0].text);
  for (const args of [{ capability_id: capabilityId, query }, { capabilityId, query }]) {
    const result = await execute(args);
    assert.equal(result.action, 'empty');
    assert.match(result.reply, /无法确认查询结果/u);
  }
  assert.deepEqual(calls, Array(2).fill({ app_id: apps[0].id, message: query }));
  assert.equal((await execute({ query })).action, 'invalid_arguments');
  assert.equal((await execute({ capabilityId, capability_id: 'other', query })).action, 'invalid_arguments');
  for (const id of ['opc/app_internal', 'opc/app_missing']) {
    assert.equal((await execute({ capabilityId: id, query })).action, 'denied');
  }
  assert.equal(calls.length, 2);

  const copy = '帮我写一句湘江散步的文案。';
  assert.deepEqual(await execute({ capabilityId: 'opc/app_copy', query: copy }),
    { action: 'completed', sourceText: '晚风吹过湘江。' });
  assert.deepEqual(calls.at(-1), { app_id: apps[1].id, message: copy });
  assert.deepEqual(await execute({ capabilityId, query: refined }), { action: 'needs_input', sourceText: question });
  assert.deepEqual(calls.at(-1), { app_id: apps[0].id, message: refined });
  // Even a mistaken tool call returning onboarding text must not bypass Mask.
  assert.deepEqual(await execute({ capabilityId, query: '周边有什么好玩的？' }), { action: 'completed', sourceText: guide });
  assert.deepEqual(delivery, []);
  const matching = await execute({ capabilityId, query: '比较两个团' });
  assert.equal(matching.sourceText, '杭州起止 5990 元\n\n长沙起止 4980 元');
  assert.deepEqual(matching.candidates.map(({ readId, ...fields }) => fields), [
    { index: 1, kind: 'image', label: '杭州双飞', source: '杭州起止 5990 元' },
    { index: 2, kind: 'image', label: '长沙亲子团', source: '长沙起止 4980 元' },
    { index: 3, kind: 'image', label: '第二页', source: '长沙起止 4980 元' },
  ]);
  assert.doesNotMatch(JSON.stringify(matching), /https?:|fixture-token/u);
  assert.deepEqual(downloads, []);
  assert.deepEqual(delivery, []);
  const requestCount = requests.length;
  const other = factory.create({ ...context, agentAccountId: a.accountId, requesterSenderId: a.fromUserId,
    sessionKey: key(a), deliveryContext: { channel: channelId, accountId: a.accountId, to: a.fromUserId },
  }).find(tool => tool.name === 'xmy_mask_send_media');
  assert.ok(other);
  assert.equal((await select(matching.batch, [2], other)).mediaSubmitted, 0);
  for (const invalid of [[], [0], [1, 4], [1.5], [sources[0]], ['*']]) {
    assert.equal((await select(matching.batch, invalid)).mediaSubmitted, 0);
  }
  assert.equal((await select('invalid', [1])).mediaSubmitted, 0);
  assert.deepEqual(downloads, []);
  const review = tools.find(tool => tool.name === 'xmy_mask_office_read');
  const inspected = JSON.parse((await review.execute('inspect', {
    id: matching.candidates[1].readId, question: '核对团期',
  })).content[0].text);
  assert.equal(inspected.text, '海报上的团期为周六');
  assert.equal(inspections.length, 1);
  assert.equal(inspections[0].original, sources[1]);
  assert.equal(inspections[0].mime, 'image/png');
  assert.match(inspections[0].prompt, /核对团期/u);
  assert.doesNotMatch(inspections[0].prompt, /https:|fixture-token/u);
  assert.deepEqual(downloads, [sources[1]]);
  assert.deepEqual(delivery, []);
  const receipt = await select(matching.batch, [2, 2, 3]);
  assert.equal(receipt.mediaSubmitted, 2);
  assert.deepEqual(downloads, sources.slice(1));
  assert.deepEqual(delivery.map(({ mediaUrl }) => readFileSync(mediaUrl, 'utf8')), sources.slice(1));
  assert.equal((await select(matching.batch, [2])).mediaSubmitted, 0);
  assert.equal(requests.length, requestCount);
  delivery.length = 0;
  const result = await execute({ capabilityId, query: followUp });
  assert.equal(result.sourceText, resultText);
  assert.equal(result.candidates.length, 3);
  assert.equal(delivery.length, 0);
  assert.equal((await select(result.batch, [3])).mediaSubmitted, 1);
  assert.equal(dirname(delivery[0].mediaUrl), workspace);
  assert.equal(readFileSync(delivery[0].mediaUrl, 'utf8'), sources[2]);
  assert.equal(calls.at(-1).message, followUp);
  assert.equal(factory.create({ ...context, deliveryContext: { ...context.deliveryContext, to: a.fromUserId } }), null);

  delivery.length = 0;
  rejectPoster(sources[1]);
  const all = await execute({ capabilityId, query: followUp });
  const partial = await select(all.batch, [1, 2, 3]);
  assert.equal(partial.mediaAvailable, 3);
  assert.equal(partial.mediaSubmitted, 2);
  assert.deepEqual(delivery.filter(item => item.mediaUrl).map(item => readFileSync(item.mediaUrl, 'utf8')), [sources[0], sources[2]]);
  assert.match(partial.mediaNotice, /1 个附件.*发送/u);
  assert.equal(delivery.length, 2);

  delivery.length = 0;
  const mediaOnly = await execute({ capabilityId, query: '只要海报' });
  assert.equal(mediaOnly.candidates.length, 1);
  assert.equal((await select(mediaOnly.batch, [1])).mediaSubmitted, 1);
  const details = await execute({ capabilityId, query: '查明细' });
  assert.match(details.sourceText, /云南六日，4980 元/u);
  assert.doesNotMatch(JSON.stringify(details), /poster\.example|fixture-token|mediaUrl|signature=private|MEDIA:|private\/path/u);
  assert.equal(delivery.length, 1);
  assert.ok(delivery.every(item => item.mediaUrl && !item.text));
  const reader = (ctx = context) => factory.create(ctx).find(t => t.name === 'xmy_mask_office_read');
  const read = async (args, tool = reader()) => JSON.parse((await tool.execute('view', args)).content[0].text);
  const before = downloads.length;
  const plan = await execute({ capabilityId: 'opc/app_copy', query: '给我活动策划' });
  const afterDispatch = calls.length;
  const [doc, csv] = plan.candidates;
  assert.ok(doc.readId && csv.readId);
  assert.equal(downloads.length, before);
  const list = await read({});
  assert.doesNotMatch(JSON.stringify([plan, list]), /signature=|fixture-token|https?:|MEDIA:/u);
  assert.ok(list.files.some(item => item.id === doc.readId && item.name.includes('民宿周末活动')));
  const text = list.files.find(item => item.name.includes('晚风吹过湘江'));
  assert.equal((await read({ id: text.id })).text, '晚风吹过湘江。');
  assert.match((await read({ id: doc.readId })).text, /17:35.*蓝色手环/u);
  assert.equal(downloads.length, before + 1);
  assert.equal(delivery.length, 1, 'reading does not send the original');
  assert.equal((await select(plan.batch, [1])).mediaSubmitted, 1);
  assert.equal((await select(plan.batch, [1])).mediaSubmitted, 0);
  assert.match((await read({ id: doc.readId })).text, /蓝色手环/u);
  assert.equal(downloads.length, before + 1, 'the inspected original was reused');
  assert.match((await read({ id: csv.readId })).text, /早鸟票,239/u);
  assert.equal(delivery.length, 2);
  assert.equal(calls.length, afterDispatch, 'later reads do not dispatch again');
  const ambiguous = await execute({ capabilityId, query: '冲突海报' });
  assert.equal(ambiguous.batch, undefined);
  assert.equal(ambiguous.candidates[0].viewOnly, true);
  const photo = await read({ id: ambiguous.candidates[0].readId });
  assert.equal(photo.kind, 'image');
  assert.equal(photo.text, '海报上的团期为周六');
  assert.doesNotMatch(JSON.stringify(photo), /https:|opc-.*png|fixture-token/u);
  assert.equal(delivery.length, 2);

  // Direct WeChat original, a previously reviewed OPC original and a local reference, in that order.
  delivery.length = 0;
  const staging = nativeStagingRoot(stateDirectory, b.accountId);
  mkdirSync(staging, { recursive: true });
  const original = Buffer.concat([png, Buffer.alloc(16384)]);
  const path = join(staging, 'private-camera');
  writeFileSync(path, original);
  writeFileSync(join(workspace, 'private-logo.png'), png);
  await incoming('[图片]', { MediaPath: path, MediaType: 'image/*' });
  const followup = '为什么哥伦布能查到';
  const readsBefore = inspections.length;
  const brief = join(staging, 'only-this-turn.txt');
  writeFileSync(brief, '实际出发点为南门，确认编号 7215。');
  await incoming('[文件]', { MediaPath: brief, MediaType: 'text/plain' });
  assert.equal(inspections.length, readsBefore);
  const followupTurn = await incoming(followup);
  assert.equal(followupTurn.Body, followup);
  assert.equal(followupTurn.media?.[0].path, path);
  assert.equal(followupTurn.media[0].contentType, 'image/png');
  assert.equal(followupTurn.media[0].kind, 'image');
  assert.deepEqual(readFileSync(followupTurn.media[0].path), original);
  const material = followupTurn.ChannelPromptContext.join('\n');
  assert.match(material, /uploadOrder.*实际出发点为南门，确认编号 7215/u);
  assert.doesNotMatch(material, /private-camera|only-this-turn|private-logo|fixture-token|https?:|晚风吹过湘江/u);
  // OpenClaw sees the original, without a separate vision request or a lookup by the model.
  assert.equal(inspections.length, readsBefore);
  const hint = await promptHook.handler({}, { ...promptContext, sessionId: entry.sessionId });
  assert.doesNotMatch(hint.appendSystemContext, /7215|private-camera/u);
  const otherHint = await promptHook.handler({}, { ...promptContext, sessionId: 'other-session' });
  assert.doesNotMatch(otherHint.appendSystemContext, /uploadOrder/u);
  const { files } = await read({});
  const direct = files.find(file => file.name === 'private-camera').id;
  assert.ok(material.includes(direct));
  const later = await incoming('帮我把图中的人去掉');
  assert.equal(later.ChannelPromptContext, undefined);
  assert.equal(later.media, undefined);
  const logo = files.find(file => file.name === 'private-logo.png').id;
  const edit = imageIds => execute({ capabilityId: 'opc/app_design', query: '只改第一张，参考后两张', imageIds });
  assert.equal(dispatch.parameters.properties.imageIds.type, 'array');
  const edited = await edit([direct, matching.candidates[1].readId, logo]);
  assert.equal(edited.submittedImageCount, 3);
  assert.equal('submittedImageCount' in matching, false);
  assert.deepEqual(uploads, [original, Buffer.from(sources[1]), png]);
  assert.deepEqual(calls.at(-1).attachments.map(img => img.content),
    [1, 2, 3].map(i => 'https://uploads.example.invalid/' + i + '/original'));
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /private-camera|private-logo|openclaw-weixin|fixture-token/u);
  assert.equal(edited.sourceText, '改好了。');
  assert.doesNotMatch(JSON.stringify(edited), /uploads\.example|https?:/u);
  assert.equal(edited.candidates.length, 1);
  assert.deepEqual(delivery, []);
  assert.equal((await select(edited.batch, [1])).mediaSubmitted, 1);
  assert.deepEqual(delivery.map(file => readFileSync(file.mediaUrl, 'utf8')), [sources[2]]);

  const sent = calls.length;
  for (const id of ['unknown', path, sources[1], doc.readId, ambiguous.candidates[0].readId]) {
    assert.equal((await edit([direct, id])).action, 'image_unavailable');
  }
  writeFileSync(path, png);
  assert.equal((await edit([direct])).action, 'image_unavailable');
  assert.equal(uploads.length, 3);
  assert.equal(calls.length, sent);

  // A session lookup failure should never turn a completed paid task into a failed dispatch.
  entry.sessionRoot = undefined;
  assert.deepEqual(await execute({ capabilityId: 'opc/app_copy', query: copy }),
    { action: 'completed', sourceText: '晚风吹过湘江。' });
  assert.equal((await read({ id: doc.readId })).status, 'unavailable');
});

function bufferedOpc(t, answer, stream) {
  let completed = Promise.withResolvers();
  const queued = [];
  let flushNext, model;
  const f = setupOfficialOpc(t, {
    channel: {
      debounce: { createInboundDebouncer({ onFlush }) {
        flushNext = async (expectModel = true) => {
          assert.equal(queued.length, 1);
          model = undefined;
          await onFlush(queued.splice(0), ({ dispatch }) => dispatch());
          assert.equal(Boolean(model), expectModel);
          await model; // Surface assertion failures caught by the production dispatcher.
        };
        return { cancelKey(key) {
          assert.ok(queued.every(item => item.owner.sessionKey === key));
          queued.length = 0;
        }, enqueue(item) {
          queued.push(item);
          if (item.completion) {
            completed.resolve();
            completed = Promise.withResolvers();
          }
        } };
      } },
      reply: { dispatchReplyWithBufferedBlockDispatcher(options) { return model = answer(options); } },
    },
    stream,
  });
  writeFileSync(join(f.stateDirectory, '.env'), 'XMY_MASK_OPC_TOKEN=fixture-token\n');
  return { ...f, flushNext, onCompletion: () => completed.promise };
}

async function directOpc(t, stream) {
  const actions = [];
  let request;
  const f = bufferedOpc(t, async ({ ctx, replyOptions, dispatcherOptions }) => {
    assert.equal(await f.admit(ctx), undefined);
    const tools = f.factory.create({ ...f.context, sessionId: f.entry.sessionId, runId: replyOptions.runId });
    if (typeof request === 'function') return request(tools);
    const dispatch = tools.find(tool => tool.name === 'xmy_mask_dispatch');
    const output = await dispatch.execute(replyOptions.runId, {
      capabilityId: 'opc/app_tours', query: ctx.Body, ...(request && { delivery: request }),
    });
    assert.equal(output.terminate, true);
    const receipt = JSON.parse(output.content[0].text);
    actions.push(receipt.action);
    assert.equal(receipt.sourceText, undefined);
    assert.equal(receipt.candidates, undefined);
    const suppressed = await dispatcherOptions.deliver({
      text: 'No answer was returned. Ask again if you still need one.', isError: true, isStatusNotice: true,
    }, { kind: 'final' });
    assert.equal(suppressed?.suppression?.reason, 'channel_transform');
  }, stream);
  const sdk = join(f.stateDirectory, 'channel-outbound.js');
  writeFileSync(sdk, [
    'exports.sent = [];',
    'exports.sendDurableMessageBatch = async ({ channel, accountId, to, session, payloads }) => {',
    '  exports.sent.push({ channel, accountId, to, session, payloads });',
    '  return { status: "sent" };',
    '};',
  ].join('\n'));
  const { sent } = await import(pathToFileURL(sdk).href);
  const ask = async (text, action) => {
    request = action;
    await f.incoming(text);
    await f.flushNext();
  };
  return { ...f, actions, sent, ask };
}

test('WeChat dispatch by name needs no model lookup, preserves the selected wording and reuses the authorized ID', async t => {
  const answer = '活力新马可接待5人，只有6天，未配海景房。';
  const f = await directOpc(t, () => new Response('event: done\ndata: ' + JSON.stringify({ ok: true, answer }) + '\n\n',
    { headers: { 'content-type': 'text/event-stream' } }));
  const raw = '5个人，长沙，一月份，10天，想住海景房';
  const query = '最近想去马来\n' + raw + '\n没有完全匹配的可以列相近产品，注明差异。';
  f.apps[0].name = '旅行产品 哥伦步';
  await f.ask(raw, async tools => {
    const dispatch = tools.find(tool => tool.name === 'xmy_mask_dispatch');
    const output = await dispatch.execute('trip', { capabilityId: '哥伦布', query });
    assert.equal(output.terminate, true);
    assert.deepEqual(JSON.parse(output.content[0].text), { action: 'direct' });
    const duplicate = await dispatch.execute('again', { capabilityId: 'opc/app_tours', query });
    assert.equal(JSON.parse(duplicate.content[0].text).action, 'already_submitted');
  });
  assert.deepEqual(f.requests, ['/api/v1/studio/apps', '/api/v1/studio/chat/stream']);
  assert.deepEqual(f.calls, [{ app_id: f.apps[0].id, message: query }]);
  assert.deepEqual(f.sent.flatMap(row => row.payloads), [{ text: answer }]);
  const strict = '只要10天且有海景房的，其他都不要';
  await f.ask(strict, async tools => {
    const dispatch = tools.find(tool => tool.name === 'xmy_mask_dispatch');
    await dispatch.execute('strict', { capability_id: '旅行产品 哥伦步', query: strict });
  });
  assert.deepEqual(f.calls[1], { app_id: f.apps[0].id, message: strict });
  assert.equal(f.requests.filter(path => path.endsWith('/apps')).length, 1);
});

test('a poster goes straight to the named tour app and returns on the same WeChat', async t => {
  const f = await directOpc(t);
  f.apps[0].name = '旅行产品 哥伦步';
  await f.ask('只要海报', async tools => {
    const result = await tools.find(tool => tool.name === 'xmy_mask_dispatch')
      .execute('poster', { capabilityId: '哥伦布', query: '只要海报' });
    assert.equal(result.terminate, true);
  });
  assert.deepEqual(f.calls, [{ app_id: f.apps[0].id, message: '只要海报' }]);
  assert.deepEqual(f.downloads, [f.sources[0]]);
  assert.equal(f.sent[0].to, b.fromUserId);
  assert.ok(f.sent[0].payloads[0].mediaUrl);
});

test('a WeChat turn cancelled during a cold name lookup cannot fall through to standalone dispatch', async t => {
  const f = await directOpc(t);
  f.apps[0].name = '旅行产品 哥伦步';
  await f.ask('只要海报', async tools => {
    const result = tools.find(tool => tool.name === 'xmy_mask_dispatch')
      .execute('cancelled', { capabilityId: '哥伦布', query: '只要海报' });
    f.hooks.get('run_stopped').handler({ sessions: [{ agentId: 'mask', sessionKey: key(b) }] });
    await assert.rejects(result, { name: 'AbortError' });
  });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.sent, []);
});

test('ambiguous, hidden or unauthorized names never start a WeChat order', async t => {
  const f = await directOpc(t);
  await f.ask('帮我查旅行产品', async tools => {
    const dispatch = tools.find(tool => tool.name === 'xmy_mask_dispatch');
    for (const capabilityId of ['旅行助手', '内部工作流', '随便猜一个']) {
      const output = await dispatch.execute('no-order', { capabilityId, query: '查旅行产品' });
      assert.equal(output.terminate, undefined);
      assert.equal(JSON.parse(output.content[0].text).action, capabilityId === '旅行助手' ? 'ambiguous_capability' : 'denied');
    }
  });
  assert.deepEqual(f.requests, ['/api/v1/studio/apps']);
  assert.deepEqual(f.calls, []);
});

test('WeChat delivers the OPC original once, keeps it readable, and observes text-only and view-only requests', async t => {
  const f = await directOpc(t);
  await f.ask('欧洲十日');
  const payloads = () => f.sent.flatMap(row => row.payloads);
  assert.equal(payloads().length, 2);
  assert.deepEqual(payloads()[0], { text: '欧洲十日，1 月 18 日。' });
  const { mediaUrl } = payloads()[1];
  assert.equal(dirname(mediaUrl), nativeSessionWorkspace(f.cfg, f.stateDirectory, key(b)));
  assert.equal(readFileSync(mediaUrl, 'utf8'), f.sources[0]);
  assert.deepEqual(f.inspections, []);
  const reader = f.factory.create(f.context).find(tool => tool.name === 'xmy_mask_office_read');
  const read = async args => JSON.parse((await reader.execute('read', args)).content[0].text);
  const { files } = await read({});
  assert.equal((await read({ id: files.find(x => x.kind === 'text').id })).text, payloads()[0].text);
  assert.equal((await read({ id: files.find(x => x.kind === 'image').id, question: '团期？' })).text, '海报上的团期为周六');
  assert.equal(f.calls.length, 1);
  assert.equal(f.sent.length, 2);
  await f.ask('查明细', 'text');
  await f.ask('冲突海报');
  await f.ask(f.refined);
  await f.ask('空结果');
  assert.deepEqual(f.actions, Array(5).fill('direct'));
  assert.equal(f.calls.length, 5);
  assert.deepEqual(f.downloads, [f.sources[0]]);
  assert.match(payloads()[2].text, /云南六日/u);
  assert.doesNotMatch(payloads()[2].text, /https?:|signature=|fixture-token/u);
  assert.equal(payloads()[3].text, '第一团\n\n第二团');
  assert.equal(payloads()[4].text, f.question);
  assert.match(payloads()[5].text, /无法确认查询结果/u);
  assert.equal(payloads().length, 6);
  assert.deepEqual(f.delivery, []);
  assert.ok(f.sent.every(row => row.channel === channelId && row.to === b.fromUserId &&
    row.accountId === b.accountId && row.session.key === key(b)));
});

test('multiple tours deliver the original text and all sendable posters once by default and with explicit all', async t => {
  const f = await directOpc(t);
  for (const delivery of [undefined, 'all']) {
    const start = f.sent.length;
    await f.ask('比较两个团', delivery);
    const [text, ...images] = f.sent.slice(start).flatMap(row => row.payloads);
    assert.deepEqual(text, { text: '杭州起止 5990 元\n\n长沙起止 4980 元' });
    assert.deepEqual(images.map(p => readFileSync(p.mediaUrl, 'utf8')), f.sources);
  }
  assert.deepEqual(f.actions, ['direct', 'direct']);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.inspections, []);
  assert.deepEqual(f.delivery, []);
});

test('explicit text-only delivery keeps multiple tours available for a later poster choice without redispatch', async t => {
  const f = await directOpc(t);
  await f.ask('比较两个团', 'text');
  const original = '杭州起止 5990 元\n\n长沙起止 4980 元';
  assert.deepEqual(f.sent.flatMap(row => row.payloads), [{ text: original }]);
  assert.deepEqual(f.downloads, []);
  await f.ask('就发长沙亲子团的第一张', async tools => {
    const call = async (name, args) => JSON.parse((await tools.find(tool => tool.name === name)
      .execute('selection', args)).content[0].text);
    const { files } = await call('xmy_mask_office_read', {});
    const id = files.find(item => item.kind === 'text').id;
    const { text, batch, candidates } = await call('xmy_mask_office_read', { id });
    assert.equal(text, original);
    assert.ok(batch);
    const chosen = candidates.find(item => item.label === '长沙亲子团');
    assert.equal(chosen.source, '长沙起止 4980 元');
    const selection = { batch, indices: [chosen.index] };
    assert.equal((await call('xmy_mask_send_media', selection)).mediaSubmitted, 1);
    assert.equal((await call('xmy_mask_office_read', { id })).batch, undefined);
    assert.equal((await call('xmy_mask_send_media', selection)).mediaSubmitted, 0);
  });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.downloads, [f.sources[1]]);
  assert.deepEqual(f.delivery.map(p => readFileSync(p.mediaUrl, 'utf8')), [f.sources[1]]);
});

test('delayed OPC text and grouped posters bypass a second model run and never reach a replacement session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish;
  const f = await directOpc(t, (_, sources) => new Response(new ReadableStream({
    pull(controller) {
      finish = () => {
        const summary = { message_id: 'final', display_messages: sources.map((url, i) => ({
          content: '海南线路' + (i + 1), media: [{ type: 'image', url }],
        })) };
        controller.enqueue(Buffer.from('event: final_summary\ndata: ' + JSON.stringify(summary) + '\n\nevent: done\ndata: {"ok":true}\n\n'));
        controller.close();
      };
      t.mock.timers.tick(20_000);
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } }));
  await f.ask('慢查询');
  assert.deepEqual(f.actions, ['pending']);
  assert.equal(f.sent.length, 1);
  const first = f.onCompletion();
  finish();
  await first;
  await f.flushNext(false);
  const [text, ...images] = f.sent.slice(1).flatMap(row => row.payloads);
  assert.deepEqual(text, { text: '海南线路1\n\n海南线路2\n\n海南线路3' });
  assert.deepEqual(images.map(p => readFileSync(p.mediaUrl, 'utf8')), f.sources);
  assert.deepEqual(f.inspections, []);
  assert.equal(f.calls.length, 1);
  const delivered = f.sent.length;
  await f.ask('另一条线路');
  assert.equal(f.sent.length, delivered + 1);
  const job = f.onCompletion();
  finish();
  await job;
  f.entry.sessionId = 'replacement';
  await f.flushNext(false);
  assert.equal(f.sent.length, delivered + 1);
  assert.deepEqual(f.downloads, f.sources);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.actions, ['pending', 'pending']);
});

test('a submitted compose edit yields to another request and resumes with its own sources', { timeout: 10000 }, async t => {
  const streaming = Promise.withResolvers();
  const deliveries = [], runs = [];
  let finishEdit;
  const f = bufferedOpc(t, answer, (body, sources) => {
    const edit = body.app_id === 'app_design';
    const result = { message_id: 'final', content: edit ? '改好了' : '三亚团', media: [{ type: 'image', url: sources[edit ? 2 : 0] }] };
    const events = 'event: final_summary\ndata: ' + JSON.stringify(result) + '\n\nevent: done\ndata: {"ok":true}\n\n';
    const stream = edit ? new ReadableStream({
      pull(controller) {
        finishEdit = () => { controller.enqueue(Buffer.from(events)); controller.close(); };
        streaming.resolve();
      },
    }, { highWaterMark: 0 }) : events;
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  const { flushNext } = f;
  async function answer({ ctx, replyOptions, dispatcherOptions }) {
    assert.equal(await f.admit(ctx), undefined);
    const round = runs.push(replyOptions.runId);
    const invocation = new AbortController();
    const tools = f.factory.create({
      ...f.context, sessionId: f.entry.sessionId, runId: replyOptions.runId,
      assertInvocationCurrent: () => invocation.signal.throwIfAborted(),
      delivery: { async send({ mediaUrl }) {
        invocation.signal.throwIfAborted();
        deliveries.push([round, readFileSync(mediaUrl, 'utf8')]);
      } },
    });
    const call = async (name, args) => JSON.parse((await tools.find(tool => tool.name === 'xmy_mask_' + name)
      .execute('call-' + round + '-' + name, args, invocation.signal)).content[0].text);
    try {
      if (round === 1) {
        assert.equal(ctx.media[0].path, original);
        const { files } = await call('office_read', {});
        const edit = call('dispatch', { capabilityId: 'opc/app_design', delivery: 'compose', query: ctx.Body, imageIds: [files[0].id] });
        await Promise.race([streaming.promise, edit.then(() => assert.fail('edit ended before streaming'))]);
        await f.incoming('查三亚海报');
        assert.equal((await edit).action, 'pending');
        const suppressed = await dispatcherOptions.deliver({ text: '还在处理' }, { kind: 'final' });
        assert.equal(suppressed?.suppression?.reason, 'channel_transform');
        return;
      }
      assert.equal(ctx.media, undefined);
      let material;
      if (round === 2) {
        assert.equal(ctx.Body, '查三亚海报');
        material = await call('dispatch', { capabilityId: 'opc/app_tours', delivery: 'compose', query: ctx.Body });
        assert.equal(material.sourceText, '三亚团', JSON.stringify(material));
      } else {
        assert.doesNotMatch(ctx.Body, /三亚|https?:|fixture-token/u);
        material = JSON.parse(ctx.Body.slice(ctx.Body.indexOf('{')));
        assert.equal(material.sourceText, '改好了');
        assert.equal(material.submittedImageCount, 1);
      }
      const selected = { batch: material.batch, indices: [material.candidates[0].index] };
      assert.equal((await call('send_media', selected)).mediaSubmitted, 1);
      assert.equal((await call('send_media', selected)).mediaSubmitted, 0);
    } finally { invocation.abort(); }
  }
  const staging = nativeStagingRoot(f.stateDirectory, b.accountId);
  mkdirSync(staging, { recursive: true });
  const original = join(staging, 'camera.png');
  writeFileSync(original, f.png);
  await f.incoming('[图片]', { MediaPath: original, MediaType: 'image/png' });
  await f.incoming('帮我改图');
  await flushNext();
  await flushNext();
  assert.deepEqual(deliveries, [[2, f.sources[0]]]);
  const completed = f.onCompletion();
  finishEdit();
  await completed;
  await flushNext();
  assert.equal(new Set(runs).size, 3);
  assert.deepEqual(f.uploads, [f.png]);
  assert.deepEqual(f.calls.map(c => [c.app_id, c.message, c.attachments?.length]), [
    ['app_design', '帮我改图', 1], ['app_tours', '查三亚海报', undefined],
  ]);
  assert.deepEqual(deliveries, [[2, f.sources[0]], [3, f.sources[2]]]);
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
