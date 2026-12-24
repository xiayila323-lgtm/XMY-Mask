import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createMaskConnector, registerWechatBind } from '../plugins/xmy-mask-native/weixin/qr-bind.mjs';
import { createOfficialWechatTurn } from '../plugins/xmy-mask-native/weixin/official-turn.mjs';
import { readNativeProof } from '../plugins/xmy-mask-native/weixin/official-output.mjs';
import { openWorkbench } from '../plugins/xmy-mask-native/weixin/workbench.mjs';
import { loadWechatRole, nativeSessionWorkspace } from '../plugins/xmy-mask-native/weixin/managed-turn.mjs';

const channel = 'openclaw-weixin';
const localSdk = {
  normalizeOptionalAccountId: raw => raw.replace(/[@.]/gu, '-'),
  buildAgentSessionKey: ({ agentId, accountId, peer }) =>
    ['agent', agentId, channel, accountId, 'direct', peer?.id].join(':'),
  resolveAgentRoute({ cfg, accountId, peer }) {
    const row = cfg.bindings.find(({ match }) => match.channel === channel &&
      [accountId, '*'].includes(match.accountId) && (!match.peer || match.peer.id === peer?.id));
    const agentId = row?.agentId ?? 'main';
    return { agentId, sessionKey: localSdk.buildAgentSessionKey({ agentId, accountId, peer }) };
  },
};

function files(root) {
  mkdirSync(join(root, 'accounts'), { recursive: true });
  const index = join(root, 'accounts.json');
  const file = id => join(root, 'accounts', id + '.json');
  const read = path => existsSync(path) && JSON.parse(readFileSync(path, 'utf8'));
  return {
    listIndexedWeixinAccountIds: () => read(index) || [],
    loadWeixinAccount: id => read(file(id)),
    saveWeixinAccount: (id, data) => writeFileSync(file(id), JSON.stringify({ ...data, savedAt: new Date().toISOString() })),
    registerWeixinAccountId: id => writeFileSync(index, JSON.stringify([...(read(index) || []), id])),
    unregisterWeixinAccountId: id => writeFileSync(index, JSON.stringify(read(index).filter(x => x !== id))),
    clearWeixinAccount(id) {
      for (const suffix of ['', '.sync', '.context-tokens']) rmSync(file(id + suffix), { force: true });
      rmSync(join(dirname(root), 'credentials', channel + '-' + id + '-allowFrom.json'), { force: true });
    },
  };
}

const login = who => ({ connected: true, accountId: who + '@im.bot', userId: who + '@im.wechat', botToken: 'fixture-' + who });
const check = async () => {};

async function fixture(t) {
  const temp = realpathSync(tmpdir());
  const stateDirectory = realpathSync(mkdtempSync(join(temp, 'mask-bind-')));
  const root = join(stateDirectory, channel);
  let sdk = localSdk, accounts, clearContextTokensForAccount = () => {};
  let resolveFrameworkAllowFromPath = id => join(stateDirectory, 'credentials', channel + '-' + id + '-allowFrom.json');
  const before = process.env.OPENCLAW_STATE_DIR;
  const beforeOAuth = process.env.OPENCLAW_OAUTH_DIR;
  t.after(() => {
    if (before === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = before;
    if (beforeOAuth === undefined) delete process.env.OPENCLAW_OAUTH_DIR;
    else process.env.OPENCLAW_OAUTH_DIR = beforeOAuth;
    if (dirname(stateDirectory) === temp) rmSync(stateDirectory, { recursive: true, force: true });
  });
  // Optional local compatibility run. Never write credentials to the live installation.
  if (process.env.XMY_QR_ROUTING_SDK && process.env.XMY_QR_TENCENT_DIST) {
    process.env.OPENCLAW_STATE_DIR = stateDirectory;
    process.env.OPENCLAW_OAUTH_DIR = join(stateDirectory, 'credentials');
    const dist = process.env.XMY_QR_TENCENT_DIST;
    sdk = await import(pathToFileURL(process.env.XMY_QR_ROUTING_SDK));
    const storage = await import(pathToFileURL(join(dist, 'src/storage/state-dir.js')));
    assert.equal(storage.resolveStateDir(), stateDirectory);
    accounts = await import(pathToFileURL(join(dist, 'src/auth/accounts.js')));
    ({ clearContextTokensForAccount } = await import(pathToFileURL(join(dist, 'src/messaging/inbound.js'))));
    ({ resolveFrameworkAllowFromPath } = await import(pathToFileURL(join(dist, 'src/auth/pairing.js'))));
  } else accounts = files(root);
  const publicWorkspace = join(stateDirectory, 'shared');
  mkdirSync(publicWorkspace);
  writeFileSync(join(publicWorkspace, 'IDENTITY.md'), 'Mask');
  writeFileSync(join(publicWorkspace, 'AGENTS.md'), 'shared WeChat role');
  const settings = { officialTransport: true, publicWorkspace, managedAccountIds: ['old-im-bot'] };
  let cfg = {
    gateway: { bind: 'loopback' }, session: { dmScope: 'per-account-channel-peer' },
    agents: { ownership: 'explicit', defaults: { systemAgent: { agentId: 'main' } },
      entries: { main: {}, mask: { memory: { search: { rememberAcrossConversations: false } } } } },
    plugins: { entries: { 'xmy-mask-native': { config: settings } } },
    bindings: [{ agentId: 'mask', match: { channel, accountId: 'old-im-bot', peer: { kind: 'direct', id: 'old@im.wechat' } } }],
  };
  const current = () => cfg;
  const started = [], mutations = [], online = new Set();
  for (const name of ['old', 'other']) {
    const id = name + '-im-bot';
    accounts.saveWeixinAccount(id, { userId: login(name).userId, token: login(name).botToken });
    accounts.registerWeixinAccountId(id);
    online.add(id);
  }
  const deps = {
    sdk, accounts, stateDirectory, current, clearContextTokensForAccount, resolveFrameworkAllowFromPath,
    getConfig: async () => ({ ret: 0 }),
    async mutate({ afterWrite, mutate }) {
      assert.deepEqual(afterWrite, { mode: 'auto' });
      const draft = structuredClone(cfg);
      await mutate(draft);
      mutations.push(draft.bindings);
      cfg = draft;
    },
    async rpc(method, params) {
      assert.equal(params.channel, channel);
      if (method === 'channels.stop') return { stopped: online.delete(params.accountId), accountId: params.accountId };
      if (method === 'channels.start') {
        started.push(params.accountId);
        online.add(params.accountId);
        return { started: true };
      }
      assert.equal(method, 'channels.status');
      return { channelAccounts: { [channel]: [...online].map(accountId => ({ accountId, configured: true, running: true })) } };
    },
  };
  const route = name => sdk.resolveAgentRoute({ cfg, channel, accountId: name + '-im-bot',
    peer: { kind: 'direct', id: login(name).userId } });
  return { deps, started, mutations, root, route, connect: createMaskConnector(deps) };
}

test('parallel scans preserve old routes and attach independent first messages to the correct prepared workspace', async t => {
  const { deps, started, mutations, root, route, connect } = await fixture(t);
  const { stateDirectory, current, sdk } = deps;
  const old = ['old', 'other'].map(route);
  const oldFile = join(root, 'accounts/old-im-bot.json');
  const snapshot = readFileSync(oldFile);
  assert.deepEqual(await Promise.all(['first', 'second'].map(who => connect(login(who), check))), ['connected', 'connected']);
  assert.deepEqual(readFileSync(oldFile), snapshot);
  assert.deepEqual(started, ['first-im-bot', 'second-im-bot']);
  assert.equal(mutations.length, 1);
  assert.equal(current().bindings.filter(row => row.match.accountId === '*').length, 1);
  assert.deepEqual(['old', 'other'].map(route).map(r => r.sessionKey), old.map(r => r.sessionKey));
  const paths = [];
  for (const who of ['first', 'second']) {
    const { agentId, sessionKey } = route(who);
    assert.equal(agentId, 'mask');
    const path = nativeSessionWorkspace(current(), stateDirectory, sessionKey);
    paths.push(path);
    const sender = login(who).userId, account = who + '-im-bot';
    writeFileSync(join(root, 'accounts', account + '.context-tokens.json'), JSON.stringify({ [sender]: 'fixture' }));
    const entry = { sessionId: 'session-' + who };
    const turn = createOfficialWechatTurn({ ...deps, route: sdk.resolveAgentRoute, session: {
      getSessionEntryAsync: async () => entry,
      prepareSessionEntryPatch: async ({ prepare }) => Object.assign(entry, await prepare(entry)),
    } });
    const ctx = { Provider: channel, OriginatingChannel: channel, From: sender, To: sender, OriginatingTo: sender,
      AccountId: account, ChatType: 'direct', SessionKey: sessionKey };
    assert.equal(await turn.reply({ ctx, sessionKey }, { cfg: current() }), undefined);
    assert.equal(entry.sessionRoot, path);
    assert.equal(entry.spawnedCwd, path);
    const context = { agentId, sessionKey, bootstrapFiles: [] };
    await loadWechatRole({ context }, stateDirectory, current());
    assert.equal(context.bootstrapFiles[0].content, 'shared WeChat role');
  }
  assert.notEqual(paths[0], paths[1]);
});

test('confirmed renewal of the same bot and sender uses the new token and the original workspace', async t => {
  const { deps, root, route, mutations } = await fixture(t);
  const id = 'old-im-bot';
  const old = login('old');
  const next = { ...old, botToken: 'fixture-renewed' };
  const workspace = nativeSessionWorkspace(deps.current(), deps.stateDirectory, route('old').sessionKey, true);
  const keep = [join(root, 'accounts/other-im-bot.json'), join(root, 'accounts.json'),
    join(root, 'accounts/old-im-bot.context-tokens.json'), join(root, 'accounts/old-im-bot.sync.json'),
    join(workspace, 'notes.txt')];
  for (const path of keep.slice(2)) writeFileSync(path, 'unchanged');
  const before = keep.map(path => readFileSync(path));
  const calls = [], records = [];
  const connect = createMaskConnector({ ...deps,
    async rpc(method, params) {
      if (method !== 'channels.status') {
        assert.equal(params.accountId, id);
        calls.push([method, deps.accounts.loadWeixinAccount(id).token]);
      }
      if (method === 'channels.stop') return { stopped: true };
      return deps.rpc(method, params);
    },
  });
  const scan = () => connect(next, check, row => records.push(row));
  assert.deepEqual(await Promise.all([scan(), scan()]), ['connected', 'already_bound']);
  assert.deepEqual(calls, [['channels.stop', old.botToken], ['channels.start', next.botToken]]);
  const saved = deps.accounts.loadWeixinAccount(id);
  assert.equal(saved.token, next.botToken);
  assert.deepEqual(records, [{ accountId: id, senderId: old.userId, savedAt: saved.savedAt }]);
  assert.deepEqual(keep.map(path => readFileSync(path)), before);
  assert.equal(nativeSessionWorkspace(deps.current(), deps.stateDirectory, route('old').sessionKey), workspace);
  assert.equal(mutations.length, 0);
});

test('a retired bot with retained proof can rejoin only for its original sender', async t => {
  const { deps, root } = await fixture(t);
  const id = 'old-im-bot';
  const previous = deps.accounts.loadWeixinAccount(id);
  deps.accounts.unregisterWeixinAccountId(id);
  const expired = [];
  const connect = createMaskConnector({ ...deps, workbench: { expired: row => expired.push(row) },
    async rpc(method, params) {
      if (method === 'channels.status') return { channelAccounts: { [channel]:
        deps.accounts.listIndexedWeixinAccountIds().map(accountId => ({ accountId, configured: true, running: true })) } };
      return deps.rpc(method, params);
    },
  });
  const next = { ...login('old'), botToken: 'fixture-renewed' };
  assert.equal(await connect({ ...next, userId: login('other').userId }, check), 'already_bound');
  assert.deepEqual(deps.accounts.loadWeixinAccount(id), previous);
  assert.equal(await connect(next, check), 'connected');
  assert.deepEqual(deps.accounts.listIndexedWeixinAccountIds(), ['other-im-bot', id]);
  assert.equal(deps.accounts.loadWeixinAccount(id).token, next.botToken);
  assert.deepEqual(expired, [{ accountId: id, senderId: previous.userId, savedAt: previous.savedAt }]);
  assert.ok(existsSync(join(root, 'accounts/other-im-bot.json')));
});

test('unchanged credentials and concurrent duplicate scans cannot replace an account', async t => {
  const { deps, started, mutations, connect } = await fixture(t);
  assert.equal(await connect(login('old'), check), 'already_bound');
  assert.equal(await connect({ ...login('new'), userId: login('old').userId }, check), 'already_bound');
  assert.equal(deps.accounts.loadWeixinAccount('old-im-bot').token, login('old').botToken);
  assert.equal(mutations.length, 0);
  assert.deepEqual(await Promise.all([connect(login('new'), check), connect(login('new'), check)]), ['connected', 'already_bound']);
  assert.deepEqual(started, ['new-im-bot']);
});

test('a renewal cannot claim success if the previous listener still runs or the new one fails', async t => {
  const { deps } = await fixture(t);
  const old = login('old'), next = { ...old, botToken: 'fixture-fresh' };
  const events = [];
  let allowStop = false;
  const connect = createMaskConnector({ ...deps,
    async rpc(method, params) {
      if (method === 'channels.status') return deps.rpc(method, params);
      assert.equal(params.accountId, 'old-im-bot');
      events.push(method);
      if (method === 'channels.stop') return { stopped: allowStop };
      return { started: false };
    },
  });
  const scan = () => connect(next, check, () => events.push('bound'));
  assert.equal(await scan(), 'activation_unconfirmed');
  assert.equal(deps.accounts.loadWeixinAccount('old-im-bot').token, old.botToken);
  allowStop = true;
  assert.equal(await scan(), 'activation_unconfirmed');
  assert.deepEqual(events, ['channels.stop', 'channels.stop', 'channels.start']);
});

test('a concurrent change during stop preserves the newer grant and restores just that listener', async t => {
  const { deps, started } = await fixture(t);
  const old = login('old');
  const connect = createMaskConnector({ ...deps,
    async rpc(method, params) {
      if (method !== 'channels.stop') return deps.rpc(method, params);
      deps.accounts.saveWeixinAccount(params.accountId, { userId: old.userId, token: 'fixture-latest' });
      return { stopped: true };
    },
  });
  assert.equal(await connect({ ...old, botToken: 'fixture-late' }, check), 'storage_unconfirmed');
  assert.deepEqual(started, ['old-im-bot']);
  assert.equal(deps.accounts.loadWeixinAccount('old-im-bot').token, 'fixture-latest');
});

test('same bot reauthorization orders workbench events and never gives an old phone the new messages', async t => {
  const { deps } = await fixture(t);
  const id = 'old-im-bot', old = login('old');
  const events = [];
  const wb = openWorkbench({ stateDirectory: deps.stateDirectory, origin: 'https://workbench.example.invalid',
    token: 'fixture-only', request: async (_, init) => {
      const data = JSON.parse(init.body);
      events.push([data.status ?? data.role, data.mobile]);
      return Response.json({ ok: true, applied: true });
    } });
  try {
    const first = '139' + '0'.repeat(8), second = '138' + '0'.repeat(8);
    const proof = { accountId: id, senderId: old.userId, savedAt: deps.accounts.loadWeixinAccount(id).savedAt };
    wb.bound({ ...proof, mobile: first });
    await wb.flush();
    const connect = createMaskConnector({ ...deps, workbench: wb,
      rpc: async (method, params) => method === 'channels.stop' ? { stopped: true } : deps.rpc(method, params),
    });
    const notify = row => wb.bound({ ...row, mobile: second });
    assert.equal(await connect({ ...old, botToken: 'new-grant' }, check, notify), 'connected');
    await wb.flush();
    const send = savedAt => wb.userMessage({ accountId: id, fromUserId: old.userId, sessionKey: 'dm:old', savedAt },
      { time: Date.now() + 50, content: 'hello' });
    send(proof.savedAt);
    send(deps.accounts.loadWeixinAccount(id).savedAt);
    await wb.flush();
    assert.deepEqual(events, [['bound', first], ['expired', first], ['bound', second], ['user', second]]);
  } finally { wb.close(); }
});

test('confirmed replacement retires only the expired bot after the new one runs, without deleting private state', async t => {
  const { deps, root, started } = await fixture(t);
  const { accounts } = deps;
  const old = accounts.loadWeixinAccount('old-im-bot');
  const prior = ['old-im-bot.json', 'other-im-bot.json'].map(name => join(root, 'accounts', name));
  const contexts = join(root, 'accounts/old-im-bot.context-tokens.json');
  writeFileSync(contexts, '{}');
  const snapshots = prior.map(path => readFileSync(path));
  const next = { ...login('replacement'), userId: old.userId };
  const stopped = [], expired = [], bound = [];
  const connect = createMaskConnector({
    ...deps,
    async getConfig({ token, ilinkUserId }) {
      assert.equal(ilinkUserId, old.userId);
      return token === old.token ? { errcode: -14 } : { ret: 0 };
    },
    async rpc(method, args) {
      if (method !== 'channels.stop') return deps.rpc(method, args);
      assert.deepEqual(started, ['replacement-im-bot']);
      stopped.push(args.accountId);
      return { stopped: true };
    },
    workbench: { expired: row => expired.push(row) },
  });
  const scan = () => connect(next, check, row => bound.push(row));
  assert.deepEqual(await Promise.all([scan(), scan()]), ['connected', 'already_bound']);
  assert.deepEqual(stopped, ['old-im-bot']);
  assert.deepEqual(expired, [{ accountId: 'old-im-bot', senderId: old.userId, savedAt: old.savedAt }]);
  assert.deepEqual(bound.map(x => x.accountId), ['replacement-im-bot']);
  assert.deepEqual(accounts.listIndexedWeixinAccountIds(), ['other-im-bot', 'replacement-im-bot']);
  assert.deepEqual(prior.map(path => readFileSync(path)), snapshots);
  assert.equal(readFileSync(contexts, 'utf8'), '{}');
});

test('active, unknown and concurrently renewed authorizations cannot be displaced', async t => {
  const { deps, started } = await fixture(t);
  const next = { ...login('replacement'), userId: login('old').userId };
  for (const getConfig of [async () => { throw Error('timeout'); }, async () => ({ ret: -1 }),
    async () => ({ ret: -14 }), async ({ token }) => {
      if (token === next.botToken) return { ret: 0 };
      deps.accounts.saveWeixinAccount('old-im-bot', { userId: next.userId, token: 'renewed' });
      return { errcode: -14 };
    }]) {
    const connect = createMaskConnector({ ...deps, getConfig });
    await assert.rejects(connect(next, check));
    assert.deepEqual(deps.accounts.listIndexedWeixinAccountIds(), ['old-im-bot', 'other-im-bot']);
  }
  assert.deepEqual(started, []);
});

test('a new login cannot claim another bot ID or retire a binding changed during activation', async t => {
  const { deps } = await fixture(t);
  const old = login('old');
  const calls = [];
  const connect = createMaskConnector({ ...deps,
    getConfig: async ({ token }) => token === old.botToken ? { errcode: -14 } : { ret: 0 },
    rpc: async (method, params) => {
      calls.push(method);
      if (method === 'channels.start') deps.accounts.saveWeixinAccount('old-im-bot', {
        userId: old.userId, token: 'renewed',
      });
      return deps.rpc(method, params);
    },
  });
  assert.equal(await connect({ ...login('other'), userId: old.userId }, check), 'already_bound');
  assert.deepEqual(calls, []);
  assert.equal(await connect({ ...login('renew'), userId: old.userId }, check), 'storage_unconfirmed');
  assert.ok(!calls.includes('channels.stop'));
  assert.equal(deps.accounts.loadWeixinAccount('old-im-bot').token, 'renewed');
});

test('failed activation never retires an existing account or issues a workbench binding', async t => {
  const { deps } = await fixture(t);
  const old = login('old');
  const calls = [];
  const connect = createMaskConnector({ ...deps,
    getConfig: async ({ token }) => token === old.botToken ? { ret: -14 } : { ret: 0 },
    rpc: async (method, params) => {
      calls.push(method);
      if (method === 'channels.start') return { started: false };
      return deps.rpc(method, params);
    },
    workbench: { expired: () => calls.push('expired') },
  });
  assert.equal(await connect({ ...login('renew'), userId: old.userId }, check, () => calls.push('bound')), 'activation_unconfirmed');
  assert.ok(deps.accounts.listIndexedWeixinAccountIds().includes('old-im-bot'));
  assert.ok(!calls.some(m => ['channels.stop', 'expired', 'bound'].includes(m)));
});

test('unsafe DM scope, conflicting routes, cancelled requests or a broken account index fail before registering', async t => {
  const { deps, started, mutations, root, connect } = await fixture(t);
  const cfg = deps.current();
  await assert.rejects(connect(login('new'), async () => { throw Error('cancelled'); }));
  cfg.session.dmScope = 'main';
  await assert.rejects(connect(login('new'), check));
  cfg.session.dmScope = 'per-account-channel-peer';
  cfg.bindings.push({ agentId: 'main', match: { channel, accountId: '*' } });
  await assert.rejects(connect(login('new'), check));
  cfg.bindings.pop();
  writeFileSync(join(root, 'accounts.json'), '{');
  await assert.rejects(connect(login('new'), check));
  assert.equal(readFileSync(join(root, 'accounts.json'), 'utf8'), '{');
  assert.equal(mutations.length, 0);
  assert.deepEqual(started, []);
});

test('a successful scan without a running channel never reports connected', async t => {
  const { deps } = await fixture(t);
  const rpc = (method, params) => method === 'channels.start' ? { started: true } : deps.rpc(method, params);
  const records = [];
  assert.equal(await createMaskConnector({ ...deps, rpc })(login('new'), check, row => records.push(row)), 'activation_unconfirmed');
  assert.deepEqual(records, []);
});

test('only a confirmed new connection passes its normalized robot and owner to the workbench', async t => {
  const { deps, connect, started } = await fixture(t);
  const records = [];
  const notify = row => records.push(row);
  assert.equal(await connect(login('old'), check, notify), 'already_bound');
  assert.equal(await connect(login('new'), check, notify), 'connected');
  assert.equal(await connect(login('new'), check, notify), 'already_bound');
  const savedAt = deps.accounts.loadWeixinAccount('new-im-bot').savedAt;
  assert.ok(Number.isFinite(Date.parse(savedAt)));
  assert.deepEqual(records, [{ accountId: 'new-im-bot', senderId: 'new@im.wechat', savedAt }]);
  assert.equal(await connect(login('next'), check, async () => { throw Error('queue unavailable'); }), 'workbench_unconfirmed');
  assert.deepEqual(started, ['new-im-bot', 'next-im-bot']);
  assert.equal(deps.accounts.loadWeixinAccount('next-im-bot').userId, 'next@im.wechat');
});

test('replaced credentials during activation cannot acquire a workbench association', async t => {
  const { deps } = await fixture(t);
  const rpc = (method, params) => {
    if (method === 'channels.start') deps.accounts.saveWeixinAccount(params.accountId, {
      userId: login('new').userId, token: 'fixture-changed',
    });
    return deps.rpc(method, params);
  };
  const records = [];
  assert.equal(await createMaskConnector({ ...deps, rpc })(login('new'), check, row => records.push(row)), 'storage_unconfirmed');
  assert.deepEqual(records, []);
});

test('partial channel inventories and stale token files never become a new binding', async t => {
  const { deps, mutations, root, connect } = await fixture(t);
  const rpc = async (...args) => ({ ...await deps.rpc(...args), partial: true });
  await assert.rejects(createMaskConnector({ ...deps, rpc })(login('new'), check));
  const stale = join(root, 'accounts', 'new-im-bot.context-tokens.json');
  writeFileSync(stale, '{}');
  await assert.rejects(connect(login('new'), check));
  assert.equal(readFileSync(stale, 'utf8'), '{}');
  assert.equal(mutations.length, 0);
  assert.equal(existsSync(join(root, 'accounts', 'new-im-bot.json')), false);
});

test('registration failure is distinct from a rejected login and must not start an account', async t => {
  const { deps, started } = await fixture(t);
  const accounts = { ...deps.accounts, registerWeixinAccountId() { throw Error('storage failure'); } };
  const attach = createMaskConnector({ ...deps, accounts });
  assert.equal(await attach(login('new'), check), 'storage_unconfirmed');
  await assert.rejects(attach(login('new'), check));
  assert.deepEqual(started, []);
  assert.deepEqual(deps.accounts.listIndexedWeixinAccountIds(), ['old-im-bot', 'other-im-bot']);
});

test('config publication conflicts leave the new account and all old routes untouched', async t => {
  const { deps, started } = await fixture(t);
  const before = structuredClone(deps.current().bindings);
  const mutate = ({ mutate }) => mutate({ ...deps.current(), bindings: [] });
  await assert.rejects(createMaskConnector({ ...deps, mutate })(login('new'), check));
  assert.deepEqual(deps.current().bindings, before);
  assert.deepEqual(deps.accounts.listIndexedWeixinAccountIds(), ['old-im-bot', 'other-im-bot']);
  assert.deepEqual(started, []);
});

async function boundFixture(t) {
  const { deps, root, route, mutations } = await fixture(t);
  const events = [], stopped = [], cancelled = [];
  const workbench = openWorkbench({ stateDirectory: deps.stateDirectory, origin: 'https://workbench.example.invalid',
    token: 'fixture-only', request: async (_, init) => {
      events.push(JSON.parse(init.body));
      return Response.json({ ok: true, applied: true });
    } });
  const mobile = '139' + '0'.repeat(8), id = 'old-im-bot';
  const notify = proof => workbench.bound({ mobile, ...proof });
  const owner = () => ({ accountId: id, fromUserId: login('old').userId, sessionKey: route('old').sessionKey,
    savedAt: deps.accounts.loadWeixinAccount(id).savedAt });
  notify({ accountId: id, senderId: owner().fromUserId, savedAt: owner().savedAt });
  await workbench.flush();
  const input = { mobile: '+86' + mobile, robot_id: id, binding_event_id: events[0].event_id };
  const connector = (rpc = deps.rpc) => createMaskConnector({ ...deps, workbench,
    onDisconnect: key => cancelled.push(key),
    async rpc(method, params) {
      if (method === 'channels.stop') stopped.push(params.accountId);
      return rpc(method, params);
    },
  });
  return { deps, root, workbench, input, connector, events, stopped, cancelled, owner, notify, mutations };
}

test('unbind targets one listener, revokes its proof, and a verified rescan restores the phone workspace', async t => {
  const f = await boundFixture(t);
  const { root, deps, workbench, input, owner, events } = f;
  try {
    const original = owner(), id = original.accountId, connect = f.connector();
    const space = workbench.storageKey(original);
    const workspace = nativeSessionWorkspace(deps.current(), deps.stateDirectory, space, true);
    const note = join(workspace, 'notes.txt');
    writeFileSync(note, 'keep');
    const other = join(root, 'accounts/other-im-bot.json'), otherBefore = readFileSync(other);
    const context = join(root, 'accounts', id + '.context-tokens.json');
    const sync = join(root, 'accounts', id + '.sync.json');
    const allow = deps.resolveFrameworkAllowFromPath(id);
    mkdirSync(dirname(allow), { recursive: true });
    writeFileSync(context, JSON.stringify({ [original.fromUserId]: 'fixture' }));
    writeFileSync(sync, '{}');
    writeFileSync(allow, '{}');
    assert.equal(readNativeProof(deps.stateDirectory, original).savedAt, original.savedAt);
    for (const bad of [{ mobile: '138' + '0'.repeat(8) }, { robot_id: 'other-im-bot' }]) {
      assert.equal(await connect.unbind({ ...input, ...bad }, check), 'binding_mismatch');
    }
    assert.deepEqual(f.stopped, []);
    assert.deepEqual(await Promise.all([connect.unbind(input, check), connect.unbind(input, check)]), ['unbound', 'unbound']);
    assert.deepEqual(f.stopped, [id]);
    assert.deepEqual(f.cancelled, [original.sessionKey]);
    assert.throws(() => readNativeProof(deps.stateDirectory, original));
    for (const file of [context, sync, allow, join(root, 'accounts', id + '.json')]) assert.ok(!existsSync(file));
    assert.deepEqual(deps.accounts.listIndexedWeixinAccountIds(), ['other-im-bot']);
    assert.deepEqual(readFileSync(other), otherBefore);
    assert.notEqual(workbench.storageKey(original), space);
    workbench.userMessage(original, { content: 'after disconnect', time: Date.now() + 100 });
    assert.equal(await connect(login('old'), check, f.notify), 'connected');
    assert.notEqual(workbench.storageKey(owner()), space);
    await workbench.flush();
    assert.deepEqual(events.map(x => x.status), ['bound', 'unbound', 'bound']);
    assert.equal(workbench.storageKey(owner()), space);
    assert.equal(readFileSync(note, 'utf8'), 'keep');
    assert.equal(await connect.unbind(input, check), 'binding_mismatch');
    assert.deepEqual(f.stopped, [id]);
    assert.equal(f.mutations.length, 0);
  } finally { workbench.close(); }
});

test('a retry after interruption between account cleanup and callback resumes without stopping twice', async t => {
  const { connector, input, workbench, events, stopped } = await boundFixture(t);
  try {
    const connect = connector();
    const done = workbench.unbound;
    workbench.unbound = () => { throw Error('callback unavailable'); };
    await assert.rejects(connect.unbind(input, check), /callback unavailable/);
    workbench.unbound = done;
    assert.equal(await connect.unbind(input, check), 'unbound');
    await workbench.flush();
    assert.deepEqual(events.map(e => e.status), ['bound', 'unbound']);
    assert.deepEqual(stopped, [input.robot_id]);
  } finally { workbench.close(); }
});

test('a stop that leaves a listener running or races new credentials cannot remove a grant', async t => {
  const { deps, connector, input, workbench, events } = await boundFixture(t);
  try {
    const stuck = connector((method, params) => method === 'channels.stop' ? { stopped: true } : deps.rpc(method, params));
    assert.equal(await stuck.unbind(input, check), 'disconnect_unconfirmed');
    const changed = connector(async (method, params) => {
      if (method === 'channels.stop') deps.accounts.saveWeixinAccount(params.accountId, { userId: login('old').userId, token: 'newer' });
      return deps.rpc(method, params);
    });
    assert.equal(await changed.unbind(input, check), 'binding_mismatch');
    assert.equal(deps.accounts.loadWeixinAccount(input.robot_id).token, 'newer');
    assert.equal(deps.accounts.listIndexedWeixinAccountIds().length, 2);
    await workbench.flush();
    assert.deepEqual(events.map(e => e.status), ['bound']);
  } finally { workbench.close(); }
});

test('the native plugin route uses only the authenticated Gateway admin surface', () => {
  const routes = [];
  registerWechatBind({ registerHttpRoute(route) { routes.push(route); } }, { stockPackage: '/unused', routingSdkPath: '/sdk/routing.js' });
  assert.deepEqual(routes.map(({ path, match, auth, gatewayRuntimeScopeSurface }) =>
    [path, match, auth, gatewayRuntimeScopeSurface]), [
    ['/api/mask/wechat/bind', 'prefix', 'gateway', 'trusted-operator'],
    ['/api/mask/wechat/unbind', 'exact', 'gateway', 'trusted-operator'],
  ]);
});
