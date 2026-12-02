import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createOfficialWechatTurn } from '../services/mask-weixin/official-turn.mjs';
import { createPersonalTools } from '../plugins/xmy-mask-native/personal-data.mjs';

const channel = 'openclaw-weixin';
const key = (account, sender) => ['agent', 'mask', channel, account, 'direct', sender].join(':');

function fixture(renderWechatText) {
  const state = mkdtempSync(join(tmpdir(), 'mask-native-chat-'));
  const publicWorkspace = join(state, 'public');
  mkdirSync(publicWorkspace);
  writeFileSync(join(publicWorkspace, 'IDENTITY.md'), '共享身份');
  mkdirSync(join(publicWorkspace, 'skills'));
  const saved = new Map();
  const accounts = ['one', 'two'];
  mkdirSync(join(state, channel, 'accounts'), {recursive:true});
  const json = (file, value) => writeFileSync(join(state, channel, file), JSON.stringify(value));
  json('accounts.json', accounts);
  for (const id of accounts) {
    json('accounts/' + id + '.json', { userId: 'peer-' + id, token: 'placeholder-' + id });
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
    resolve:()=>undefined, renderWechatText});
  const incoming=(id,overrides={})=>{
    const sender='peer-'+id;
    const ctx={AccountId:id,From:sender,To:sender,OriginatingTo:sender,OriginatingChannel:channel,
      Provider:channel,ChatType:'direct',SessionKey:key(id,sender),Body:'你好',...overrides};
    return hooks.reply({ctx,sessionKey:ctx.SessionKey,sendPolicy:'allow'}, {
      cfg,dispatcher:{getQueuedCounts:()=>({})},recordProcessed(){},
      turnAdoption:{adopt(){throw Error('ordinary chat must keep its native input');}},
    });
  };
  return {hooks,state,cfg,saved,incoming,edits:()=>edits};
}

test('paired WeChat users keep the original dispatch and separate native workspaces without business bindings', async()=>{
  const f=fixture();
  assert.deepEqual(await Promise.all([f.incoming('one'),f.incoming('two')]),[undefined,undefined]);
  const [a,b]=[...f.saved.values()];
  assert.notEqual(a.spawnedCwd,b.spawnedCwd);
  assert.equal(a.sessionRoot,a.spawnedCwd);
  assert.equal(a.permissionMode,'workspace');
  assert.equal(readFileSync(join(a.spawnedCwd,'IDENTITY.md'),'utf8'),'共享身份');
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
