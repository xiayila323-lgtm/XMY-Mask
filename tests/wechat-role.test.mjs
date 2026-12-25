import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compactWechatRequest, compactWechatToolSearch, loadWechatRole, nativeSessionWorkspace, wechatToolBoundary } from '../plugins/xmy-mask-native/weixin/managed-turn.mjs';

function fixture(t) {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'mask-role-')));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const root = join(state, 'public');
  mkdirSync(root);
  for (const name of ['AGENTS', 'SOUL', 'IDENTITY', 'CAPABILITIES']) {
    writeFileSync(join(root, name + '.md'), name + '-v1');
  }
  const cfg = { plugins: { entries: { 'xmy-mask-native': { config: {
    publicWorkspace: root, managedAccountIds: ['one', 'two'],
  } } } } };
  const key = id => 'agent:mask:openclaw-weixin:' + id + ':direct:peer-' + id;
  const workspace = id => nativeSessionWorkspace(cfg, state, key(id), true);
  const load = async (id, bootstrapFiles = []) => {
    const context = { cfg, agentId: 'mask', sessionKey: key(id), workspaceDir: workspace(id), bootstrapFiles };
    await loadWechatRole({ context }, state, cfg);
    return context.bootstrapFiles;
  };
  return { state, root, cfg, key, workspace, load };
}

test('WeChat only sends three preceding turns, without splitting uploads, instructions or tool pairs', t => {
  const { cfg, key } = fixture(t);
  const settings = cfg.plugins.entries['xmy-mask-native'].config;
  const ctx = { agentId: 'mask', sessionKey: key('one') };
  const prefix = [{ role: 'system', content: 'policy' }, { role: 'developer', content: 'role' }];
  const turn = id => [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'fixture' } }] },
    { role: 'user', content: '需求 ' + id },
    { role: 'assistant', tool_calls: [{ id }] },
    { role: 'tool', tool_call_id: id, content: '资料'.repeat(2500) },
    { role: 'assistant', content: '答复 ' + id },
  ];
  const recent = [...turn('a'), ...turn('b'), ...turn('c'), ...turn('current').slice(0, -1)];
  const payload = { model: 'mini', tools: [{ name: 'dispatch_action' }], tool_choice: 'auto', stream: true,
    messages: [...prefix, ...turn('old'), ...turn('older'), ...recent] };
  const original = structuredClone(payload);
  const event = { runtime: 'embedded', requestKind: 'turn', provider: 'volcengine', payload };
  const run = (overrides = {}, context = ctx) => compactWechatRequest({ ...event, ...overrides }, context, settings);
  const projected = run().payload;
  assert.deepEqual(payload, original);
  assert.deepEqual(projected, { ...payload, messages: [...prefix, ...recent] });
  assert.equal(projected.tools, payload.tools);
  assert.equal(run({ payload: projected }), undefined);
  for (const context of [{ ...ctx, agentId: 'main' }, { ...ctx, sessionKey: key('unknown') },
    { ...ctx, sessionKey: 'agent:mask:openclaw-weixin:one:group:1' }, { ...ctx, sessionKey: 'agent:mask:webchat:private' }]) {
    assert.equal(run({}, context), undefined);
  }
  for (const extra of [{ runtime: 'cli' }, { requestKind: 'compaction' }, { requestKind: 'side_question' },
    { provider: 'other' }, { payload: { input: [] } }, { payload: { messages: [...payload.messages, ...prefix] } },
    { payload: { messages: [null, ...payload.messages] } }]) assert.equal(run(extra), undefined);
});

test('Mini off is explicit even for short requests, with a public identity and clean replay only on WeChat', t => {
  const { cfg, key } = fixture(t);
  const settings = cfg.plugins.entries['xmy-mask-native'].config;
  const ctx = { agentId: 'mask', sessionKey: key('one') };
  const model = 'doubao-seed-2-0-mini-260428';
  const line = 'Current model identity: volcengine/' + model + '. If asked what model you are, answer with this value for the current run.';
  const payload = { model, reasoning_effort: 'low', thinking: { type: 'enabled' }, stream: true, tools: [],
    messages: [
      { role: 'system', content: 'policy\n' + line + '\nend' },
      { role: 'developer', content: [{ type: 'text', text: line }] },
      { role: 'user', content: line },
      { role: 'assistant', content: 'placeholder</think_never_used_abc123>公开回复' },
      { role: 'user', content: '你好' },
    ] };
  const event = { provider: 'volcengine', runtime: 'embedded', requestKind: 'turn', model, payload };
  const original = structuredClone(payload);
  const output = compactWechatRequest(event, ctx, settings, 'off').payload;
  assert.deepEqual(payload, original);
  assert.equal(output.stream, true);
  assert.deepEqual(output.thinking, { type: 'disabled' });
  assert.ok(!('reasoning_effort' in output));
  assert.match(output.messages[0].content, /^policy\n.*不公开.*\nend$/u);
  assert.doesNotMatch(output.messages[1].content[0].text, /Current model identity/u);
  assert.equal(output.messages[2].content, line);
  assert.equal(output.messages[3].content, '公开回复');
  assert.equal(output.messages[4].content, '你好');
  assert.equal(compactWechatRequest(event, { ...ctx, agentId: 'main' }, settings, 'off'), undefined);
  assert.equal(compactWechatRequest(event, ctx, settings, 'low').payload.reasoning_effort, 'low');
  const other = compactWechatRequest({ ...event, model: 'other' }, ctx, settings, 'off').payload;
  assert.equal(other.thinking.type, 'enabled');
});

test('dedicated Mask input settings keep the native directory and skip channel reload settings', () => {
  const read = file => JSON.parse(readFileSync(new URL('../configs/' + file, import.meta.url)));
  const session = read('mask-wechat-session.json');
  const mac = read('mask-macos.example.json');
  assert.equal(mac.agents.entries.mask.model, 'volcengine/doubao-seed-2-0-mini-260428');
  assert.equal(mac.agents.entries.mask.thinkingDefault, 'off');
  assert.equal(session.channels, undefined);
  assert.deepEqual(session.tools, { toolSearch: { enabled: true, mode: 'tools', include: [{ name: '*' }] } });
  for (const cfg of [session, mac]) assert.equal(cfg.plugins.entries['xmy-mask-native'].hooks.allowModelRequest, true);
});

test('only large native search catalogues shrink on WeChat transcript write, never the live result', t => {
  const { cfg, key } = fixture(t);
  const settings = cfg.plugins.entries['xmy-mask-native'].config;
  const ctx = { agentId: 'mask', sessionKey: key('one') };
  const tools = ['read', 'edit'].map(name => ({ id: 'openclaw:core:' + name, name, label: name,
    input: '{path:string}', source: 'openclaw', sourceName: 'core', description: 'usage '.repeat(210) }));
  const content = [{ type: 'text', text: JSON.stringify(tools) }];
  const message = { role: 'toolResult', toolName: 'tool_search', toolCallId: 'call', content, details: tools };
  const before = structuredClone(message);
  const run = (overrides = {}, context = ctx) => compactWechatToolSearch({ message: { ...message, ...overrides } }, context, settings);
  const saved = run().message;
  assert.deepEqual(message, before);
  assert.equal(saved.toolCallId, 'call');
  assert.deepEqual(JSON.parse(saved.content[0].text).tools.map(t => t.id), tools.map(t => t.id));
  assert.ok(saved.content[0].text.length < content[0].text.length / 5);
  assert.equal(run({}, { ...ctx, sessionKey: key('other') }), undefined);
  assert.equal(run({}, { ...ctx, agentId: 'main' }), undefined);
  assert.equal(run({}, { ...ctx, sessionKey: 'agent:mask:dashboard:private' }), undefined);
  for (const overrides of [{ toolName: 'dispatch_action' }, { isError: true }, { content: [...content, ...content] },
    { content: [{ type: 'text', text: JSON.stringify([{ ...tools[0], product: '云南' }, tools[1]]) }] },
    { content: [{ type: 'text', text: 'broken'.repeat(300) }] }]) assert.equal(run(overrides), undefined);
});

test('existing and new WeChat workspaces share role updates and rollback without rewriting personal files', async t => {
  const { root, workspace, load } = fixture(t);
  const old = workspace('one');
  const originals = ['AGENTS.md', 'SOUL.md', 'IDENTITY.md', 'CAPABILITIES.md', 'USER.md', 'MEMORY.md', 'tasks.txt']
    .map(name => ({ name, path: join(old, name), content: 'personal-' + name }));
  for (const file of originals) writeFileSync(file.path, file.content);
  const v1 = await load('one', originals);
  assert.deepEqual(v1.map(file => file.content), ['AGENTS-v1\n\nCAPABILITIES-v1', 'SOUL-v1', 'IDENTITY-v1']);
  for (const file of v1) assert.equal(file.path, join(root, file.name));
  const soul = readFileSync(new URL('../agent/SOUL.md', import.meta.url), 'utf8');
  writeFileSync(join(root, 'AGENTS.md'), 'AGENTS-v2');
  writeFileSync(join(root, 'SOUL.md'), soul);
  const [a, b] = await Promise.all([load('one', originals), load('two')]);
  assert.deepEqual(a, b);
  assert.equal(a[0].content, 'AGENTS-v2\n\nCAPABILITIES-v1');
  assert.equal(a[1].content, soul);
  assert.match(a[1].content, /顺着细节聊开去.*聊得起劲就多聊几句.*自然收住/u);
  assert.doesNotMatch(a[1].content, /说到笑点就停/u);
  assert.match(a[1].content, /只想吐槽/u);
  assert.match(a[1].content, /xmy-net-slang/u);
  assert.doesNotMatch(a[1].content, /geng8\.com|cnmeme\.wiki/u);
  assert.deepEqual(await load('one', originals), a);
  assert.notEqual(workspace('two'), old);
  assert.deepEqual(readdirSync(workspace('two')), []);
  writeFileSync(join(root, 'AGENTS.md'), 'AGENTS-v1');
  writeFileSync(join(root, 'SOUL.md'), 'SOUL-v1');
  assert.deepEqual(await load('one', originals), v1);
  for (const file of originals) assert.equal(readFileSync(file.path, 'utf8'), file.content);
});

test('role is scoped to managed Mask direct WeChat sessions, independent of OPC and business IDs', async t => {
  const { state, cfg, key } = fixture(t);
  const files = [{ name: 'USER.md', content: 'desktop private notes' }];
  for (const [agentId, sessionKey] of [
    ['main', key('one')], ['mask', 'agent:mask:main'], ['mask', key('unmanaged')],
    ['mask', key('one').replace(':direct:', ':group:')], ['mask', key('one').replace(':one:', ':one2:')],
  ]) {
    const context = { agentId, sessionKey, bootstrapFiles: files };
    await loadWechatRole({ context }, state, cfg);
    assert.equal(context.bootstrapFiles, files);
  }
  cfg.plugins.entries['xmy-mask-native'].config.officialTransport = true;
  const context = { bootstrapFiles: files };
  await loadWechatRole({ sessionKey: key('three'), context }, state, cfg);
  assert.equal(context.bootstrapFiles.length, 3);
  assert.ok(context.bootstrapFiles.every(file => !file.content.includes('private')));
});

test('the WeChat role selects native skills without narrowing the OpenClaw catalog to Mask extras', async t => {
  const { root, load } = fixture(t);
  const template = JSON.parse(readFileSync(new URL('../configs/mask-macos.example.json', import.meta.url), 'utf8'));
  assert.equal(template.agents.defaults.skills, undefined);
  assert.equal(template.agents.entries.mask.skills, undefined);
  assert.equal(template.skills.allowBundled, undefined);
  assert.ok(template.skills.load.extraDirs.some(dir => dir.endsWith('/public/skills')));
  writeFileSync(join(root, 'AGENTS.md'), readFileSync(new URL('../configs/mask-wechat-role.md', import.meta.url)));
  const [role] = await load('one');
  assert.match(role.content, /明确交办才行动.*不要求特定口令/u);
  assert.match(role.content, /闲聊时不招揽任务.*已经约好的提醒和交办事项照常兑现/u);
  assert.match(role.content, /主动选择.*OpenClaw.*无需主理人点名/u);
  assert.match(role.content, /xmy_mask_office_read.*question/u);
});

test('the shared dispatch skill stays discoverable without inlining its tool examples into every chat', async t => {
  const { root, load } = fixture(t);
  const directory = join(root, 'skills', 'xmy-dispatch');
  mkdirSync(directory, { recursive: true });
  const skill = readFileSync(new URL('../agent/skills/xmy-dispatch/SKILL.md', import.meta.url), 'utf8');
  const example = JSON.parse(skill.match(/`(\{"id":.*?\}\})`/u)[1]);
  assert.equal(example.id, 'xmy_mask_office_read');
  assert.ok(example.args.id);
  writeFileSync(join(directory, 'SKILL.md'), skill);
  writeFileSync(join(root, 'AGENTS.md'), readFileSync(new URL('../configs/mask-wechat-role.md', import.meta.url)));
  for (const id of ['one', 'two']) {
    const files = await load(id);
    assert.match(files[0].content, /xmy-dispatch/u);
    assert.equal(files.some(f => f.content.includes(JSON.stringify(example))), false);
  }
});

test('invalid role files cannot inject linked data or restore a stale role', async t => {
  const { state, root, cfg, key } = fixture(t);
  const context = { sessionKey: key('one'), bootstrapFiles: [{ name: 'AGENTS.md', content: 'stale' }] };
  const agents = join(root, 'AGENTS.md');
  writeFileSync(agents, ' ');
  await assert.rejects(loadWechatRole({ context }, state, cfg), /Missing public/u);
  assert.deepEqual(context.bootstrapFiles, []);
  linkSync(agents, join(state, 'duplicate'));
  await assert.rejects(loadWechatRole({ context }, state, cfg), /Unexpected item/u);
  assert.deepEqual(context.bootstrapFiles, []);
});

test('WeChat management boundaries leave native business tools, local learning and ordinary chats alone', t => {
  const { cfg, key } = fixture(t);
  const settings = cfg.plugins.entries['xmy-mask-native'].config;
  settings.officialTransport = true;
  for (const id of ['one', 'new-qr']) {
    const ctx = { agentId: 'mask', sessionKey: key(id), requester: { channel: 'openclaw-weixin' } };
    const call = (toolName, params = {}) => wechatToolBoundary({ toolName, params }, ctx, settings);
    for (const name of ['openclaw', 'gateway', 'plugins', 'secrets', 'terminal', 'process', 'nodes', 'computer', 'portal', 'exec']) {
      assert.equal(call(name).block, true, name);
    }
    assert.equal(call('exec', { host: 'gateway' }).block, true);
    assert.equal(call('exec', { host: 'sandbox', elevated: true }).block, true);
    assert.equal(call('exec', { host: 'sandbox' }), undefined);
    for (const name of ['read', 'edit', 'write', 'pdf', 'code_execution', 'web_search', 'web_fetch', 'browser', 'image_generate',
      'view_image', 'skills_read', 'skill_workshop', 'personal_instructions', 'xmy_mask_memory', 'xmy_mask_files',
      'xmy_mask_capabilities', 'xmy_mask_dispatch', 'xmy_mask_notifications', 'xmy_mask_office', 'xmy_mask_office_read',
      'message', 'session_status']) {
      assert.equal(call(name), undefined, name);
    }
    assert.equal(call('sessions_history', { sessionKey: key('two') }).block, true);
    assert.equal(call('sessions_history', { sessionKey: ctx.sessionKey }), undefined);
    assert.equal(call('sessions_search', { sessionKey: key('two'), query: '云南' }).block, true);
    assert.equal(call('sessions_search', { sessionKey: 'current', query: '云南' }), undefined);
    assert.deepEqual(call('sessions_search', { query: '云南', limit: 2 }),
      { params: { sessionKey: 'current', query: '云南', limit: 2 } });
    assert.equal(call('session_status', { sessionKey: 'current' }), undefined);
    assert.equal(wechatToolBoundary({ toolName: 'gateway' }, { ...ctx, requester: { channel: 'webchat' } }, settings), undefined);
    assert.equal(wechatToolBoundary({ toolName: 'gateway' }, { ...ctx, agentId: 'main' }, settings), undefined);
  }
});

// The same installed SDK used for the QR routing tests exercises the real two-directory loader.
if (process.env.XMY_QR_ROUTING_SDK) test('OpenClaw loads the shared WeChat role once per turn and retains desktop context separately', t => {
  const { state, root, cfg, key, workspace } = fixture(t);
  const desktop = join(state, 'desktop');
  const personal = workspace('one');
  mkdirSync(desktop);
  writeFileSync(join(desktop, 'AGENTS.md'), 'desktop-role');
  writeFileSync(join(desktop, 'USER.md'), 'desktop-private');
  writeFileSync(join(desktop, 'MEMORY.md'), 'desktop-memory');
  writeFileSync(join(personal, 'AGENTS.md'), 'stale-role');
  // The SDK keeps its state database open until process exit on Windows.
  execFileSync(process.execPath, [
    fileURLToPath(new URL('./fixtures/role-sdk.mjs', import.meta.url)),
    JSON.stringify({ root, desktop, personal, cfg, sessionKey: key('one') }),
  ], {
    env: { ...process.env, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(state, 'openclaw.json') },
    timeout: 120_000,
  });
});
