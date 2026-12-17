import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { nativeSessionWorkspace } from './managed-turn.mjs';
import { bindPath, createWechatBindHandler } from './qr-http.mjs';
import { createQrLogins } from './qr-login.mjs';

const channel = 'openclaw-weixin';
const dmScope = 'per-account-channel-peer';
const load = file => import(pathToFileURL(file).href);
const valid = value => typeof value === 'string' && value.trim() && value.trim() === value;
const entry = path => lstatSync(path, { throwIfNoEntry: false });

function requireMask(cfg) {
  if (cfg.session?.dmScope !== dmScope || cfg.agents?.entries?.mask?.memory?.search?.rememberAcrossConversations !== false ||
      cfg.plugins?.entries?.['xmy-mask-native']?.config?.officialTransport !== true) {
    throw Error('Mask native workspace isolation unavailable');
  }
}

function target(sdk, cfg, accountId, userId) {
  try {
    return sdk.resolveAgentRoute({ cfg, channel, accountId,
      ...(userId && { peer: { kind: 'direct', id: userId } }) });
  } catch (error) {
    if (error.code === 'AGENT_SELECTION_REQUIRED') return {};
    throw error;
  }
}

// Install one native fallback for future scans. Existing peer rules win. Keep
// pre-existing accounts on their original agent even if they relied on default.
export function planMaskBindings(sdk, cfg, previous, accountId, userId) {
  requireMask(cfg);
  const bindings = cfg.bindings ?? [];
  const matches = row => row.match?.channel === channel && row.match.accountId === '*';
  if (target(sdk, cfg, accountId, userId).agentId === 'mask') return cfg.bindings;
  if (bindings.some(matches) || !['hybrid', 'hot'].includes(cfg.gateway?.reload?.mode ?? 'hybrid')) {
    throw Error('Cannot safely add WeChat fallback');
  }
  const fallback = { agentId: 'mask', match: { channel, accountId: '*' } };
  const proposed = { ...cfg, bindings: [...bindings, fallback] };
  const preserve = [];
  for (const id of previous) {
    const before = target(sdk, cfg, id);
    if (target(sdk, proposed, id).agentId !== before.agentId) {
      if (!before.agentId) throw Error('Existing account needs a routing owner');
      preserve.push({ agentId: before.agentId, match: { channel, accountId: id } });
    }
  }
  const next = { ...cfg, bindings: [...bindings, ...preserve, fallback] };
  if (target(sdk, next, accountId, userId).agentId !== 'mask' ||
      previous.some(id => target(sdk, cfg, id).agentId !== target(sdk, next, id).agentId)) {
    throw Error('Conflicting WeChat routes');
  }
  return next.bindings;
}

// The stock account reader treats a malformed index as empty. Never append to
// that fallback: the caller may have many working accounts on this Gateway.
function checkedIndex(root, accounts) {
  const index = join(root, 'accounts.json');
  for (const path of [root, join(root, 'accounts'), index]) {
    const stat = entry(path);
    if (!stat) continue;
    if (relative(realpathSync(path), path) || (path === index ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw Error('Unexpected WeChat state path');
    }
  }
  const ids = entry(index) ? JSON.parse(readFileSync(index, 'utf8')) : [];
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,159}$/u.test(id)) ||
      new Set(ids).size !== ids.length || JSON.stringify(ids) !== JSON.stringify(accounts.listIndexedWeixinAccountIds())) {
    throw Error('Invalid WeChat account index');
  }
  return ids;
}

function duplicate(root, accounts, ids, accountId, userId) {
  if (ids.includes(accountId)) return true;
  // Never inherit a stale peer's state, even if the account index lost a row
  // or Tencent would treat a damaged account file as a new login.
  for (const id of [accountId, accounts.deriveRawAccountId?.(accountId)].filter(Boolean)) {
    if (['.json', '.context-tokens.json', '.sync.json'].some(ext => entry(join(root, 'accounts', id + ext))) ||
        entry(join(dirname(root), 'credentials', channel + '-' + id + '-allowFrom.json'))) {
      throw Error('Unindexed WeChat state');
    }
  }
  if (accounts.loadWeixinAccount(accountId)) throw Error('Legacy WeChat credentials present');
  return ids.some(id => {
    const old = accounts.loadWeixinAccount(id);
    if (!old?.token || !valid(old.userId)) throw Error('Incomplete existing account');
    return old.userId === userId;
  });
}

export function createMaskConnector({ sdk, accounts, stateDirectory, current, mutate, rpc }) {
  const root = join(stateDirectory, channel);
  async function status() {
    const snapshot = await rpc('channels.status', { channel, probe: false });
    const rows = snapshot?.channelAccounts?.[channel];
    if (snapshot?.partial || !Array.isArray(rows) || rows.some(row => !valid(row?.accountId))) {
      throw Error('Cannot inspect WeChat accounts');
    }
    return rows;
  }

  async function attach(login, assertCurrent, notify) {
    const { userId, botToken, baseUrl } = login;
    const accountId = valid(login.accountId) && sdk.normalizeOptionalAccountId(login.accountId);
    if (login.connected !== true || !accountId || !valid(userId) || !valid(botToken)) {
      throw Error('Incomplete WeChat confirmation');
    }
    await assertCurrent();
    const old = checkedIndex(root, accounts);
    if (duplicate(root, accounts, old, accountId, userId)) return 'already_bound';
    const rows = await status();
    if (rows.some(row => row.accountId === accountId)) return 'already_bound';
    const previous = [...new Set([...old, ...rows.map(row => row.accountId)])];
    const cfg = current();
    const planned = planMaskBindings(sdk, cfg, previous, accountId, userId);
    if (planned !== cfg.bindings) {
      await assertCurrent();
      await mutate({
        afterWrite: { mode: 'auto' },
        async mutate(draft) {
          await assertCurrent();
          if (JSON.stringify(draft.bindings ?? []) !== JSON.stringify(cfg.bindings ?? [])) {
            throw Error('Concurrent routing edit');
          }
          draft.bindings = planned;
        },
      });
      for (let i = 0; i < 50 && target(sdk, current(), accountId, userId).agentId !== 'mask'; i++) {
        await sleep(100);
      }
    }
    await assertCurrent();
    const active = current();
    requireMask(active);
    const route = target(sdk, active, accountId, userId);
    const key = sdk.buildAgentSessionKey({ agentId: 'mask', channel, accountId, dmScope, peer: { kind: 'direct', id: userId } });
    if (route.agentId !== 'mask' || route.sessionKey !== key ||
        !key.startsWith('agent:mask:' + channel + ':' + accountId + ':direct:') ||
        previous.some(id => target(sdk, cfg, id).agentId !== target(sdk, active, id).agentId)) {
      throw Error('Mask route not active');
    }
    const live = checkedIndex(root, accounts);
    if (duplicate(root, accounts, live, accountId, userId)) return 'already_bound';
    if (JSON.stringify(live) !== JSON.stringify(old)) throw Error('Concurrent account edit');
    // No await between the last ownership check and native registration. Do
    // not call clearStaleAccountsForUserId or triggerWeixinChannelReload.
    nativeSessionWorkspace(active, stateDirectory, key, true);
    try {
      accounts.saveWeixinAccount(accountId, { token: botToken, baseUrl, userId });
      accounts.registerWeixinAccountId(accountId);
      const saved = accounts.loadWeixinAccount(accountId);
      if (saved?.userId !== userId || saved.token !== botToken ||
          JSON.stringify(checkedIndex(root, accounts)) !== JSON.stringify([...live, accountId])) return 'storage_unconfirmed';
    } catch {
      return 'storage_unconfirmed';
    }
    await assertCurrent();
    // A lost RPC acknowledgment does not mean that start failed. Inspect the
    // real account, never restart the channel, retry the login or stop a peer.
    try { await rpc('channels.start', { channel, accountId }); } catch { /* inspect below */ }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(350);
      await assertCurrent();
      const row = (await status().catch(() => [])).find(row => row.accountId === accountId);
      if (row?.configured && row.running && row.enabled !== false && !row.lastError &&
          target(sdk, current(), accountId, userId).sessionKey === key) {
        if (notify) {
          try {
            const saved = accounts.loadWeixinAccount(accountId);
            if (saved?.userId !== userId || saved.token !== botToken || !valid(saved.savedAt)) return 'storage_unconfirmed';
            await notify({ accountId, senderId: userId, savedAt: saved.savedAt });
          } catch { return 'workbench_unconfirmed'; }
        }
        return 'connected';
      }
    }
    return 'activation_unconfirmed';
  }
  // Tencent uses a read-modify-write account index. Serialize the short
  // registration step only, never the QR scans or the user's confirmation.
  let tail = Promise.resolve();
  return (login, assertCurrent, notify) => {
    const next = tail.then(() => attach(login, assertCurrent, notify));
    tail = next.then(() => {}, () => {});
    return next;
  };
}

export function registerWechatBind(api, { sdk, stateDirectory, stockPackage, routingSdkPath, current, workbench }) {
  if (!stockPackage || !api.registerHttpRoute) return;
  const host = dirname(routingSdkPath);
  let handler;
  async function create() {
    const [{ getPluginRuntimeGatewayRequestScope }, { dispatchGatewayMethod }, accounts, storage] = await Promise.all([
      load(join(host, 'plugin-runtime.js')), load(join(host, 'gateway-method-runtime.js')),
      load(join(stockPackage, 'dist/src/auth/accounts.js')), load(join(stockPackage, 'dist/src/storage/state-dir.js')),
    ]);
    if (relative(stateDirectory, storage.resolveStateDir())) throw Error('WeChat state mismatch');
    const connect = createMaskConnector({
      sdk, accounts, stateDirectory, current,
      mutate: params => api.runtime.config.mutateConfigFile(params),
      async rpc(method, params) {
        const response = await dispatchGatewayMethod(method, params);
        if (!response.ok) throw Error('Gateway operation failed');
        return response.payload;
      },
    });
    return createWechatBindHandler({
      scope: getPluginRuntimeGatewayRequestScope, connect, workbench,
      ...createQrLogins({ stockPackage, stateDirectory }),
    });
  }
  api.registerHttpRoute({
    path: bindPath, auth: 'gateway', match: 'prefix', gatewayRuntimeScopeSurface: 'trusted-operator',
    async handler(req, res) {
      handler ??= create().catch(() => { handler = undefined; throw Error('Mask binding unavailable'); });
      return (await handler)(req, res);
    },
  });
}
