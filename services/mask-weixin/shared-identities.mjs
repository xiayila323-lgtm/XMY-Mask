import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createWechatIdentityIndex } from '../../plugins/xmy-mask-native/wechat-identities.mjs';

const channel = 'openclaw-weixin';
const isIdentifier = value => typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value);
const isAccountId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,159}$/u.test(value);

export function sameWechatBinding(first, second) {
  return Boolean(first && second && first.accountId === second.accountId &&
    first.fromUserId === second.fromUserId && first.sessionKey === second.sessionKey &&
    first.principalId === second.principalId && first.bindingVersion === second.bindingVersion);
}

function sharedAccountScope(config) {
  const settings = config?.plugins?.entries?.['xmy-mask-native']?.config;
  if (typeof settings?.identityFile !== 'string') return undefined;
  const agents = config.agents?.entries ?? {};
  if (!Object.hasOwn(settings, 'managedAccountIds')) {
    if (Object.keys(agents).join() !== 'mask') throw new Error('Shared Mask account scope requires explicit managed accounts');
    return { file: settings.identityFile, managed: null };
  }
  const ids = settings.managedAccountIds;
  if (!Object.hasOwn(agents, 'mask') || !Array.isArray(ids) || ids.length === 0 ||
      !ids.every(isAccountId) || new Set(ids).size !== ids.length) {
    throw new Error('Invalid shared Mask account scope');
  }
  return { file: settings.identityFile, managed: new Set(ids) };
}

export function sharedWechatManagesAccount(config, accountId) {
  const scope = sharedAccountScope(config);
  if (!scope) return false;
  if (!isAccountId(accountId)) throw new Error('Shared Mask requires a verified native WeChat account ID');
  return !scope.managed || scope.managed.has(accountId);
}

function readSharedSnapshot(config, stateDirectory, scope = sharedAccountScope(config)) {
  const file = scope?.file;
  if (!isAbsolute(file ?? '') || !isAbsolute(stateDirectory ?? '') ||
      config.gateway?.bind !== 'loopback' || config.session?.dmScope !== 'per-account-channel-peer' ||
      (!scope.managed && Object.keys(config.session?.identityLinks ?? {}).length)) {
    throw new Error('Invalid shared Mask identity scope');
  }
  if (!lstatSync(stateDirectory).isDirectory()) throw new Error('Invalid shared Mask state directory');
  const state = realpathSync(stateDirectory);
  const location = relative(state, realpathSync(file));
  if (!location || location === '..' || location.startsWith('..' + sep) || isAbsolute(location) || !lstatSync(file).isFile()) {
    throw new Error('Invalid shared Mask identity file');
  }
  const source = readFileSync(file, 'utf8');
  const snapshot = JSON.parse(source);
  if (!Number.isSafeInteger(snapshot.revision) || !Number.isSafeInteger(snapshot.expiresAt) ||
      snapshot.expiresAt <= Date.now() || !Array.isArray(snapshot.bindings) || !Array.isArray(snapshot.sessionOwners)) {
    throw new Error('No current shared Mask identity snapshot');
  }
  if (scope.managed && !snapshot.bindings.every(row => scope.managed.has(row?.accountId))) {
    throw new Error('Identity snapshot contains an unmanaged WeChat account');
  }
  return { source, snapshot, state };
}

function historicalOwnerDirectory(state) {
  const directory = join(state, 'xmy-session-owners');
  try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync(directory))) {
    throw new Error('Invalid shared Mask session ownership directory');
  }
  return directory;
}

function readHistoricalOwner(path, sessionKey, principalId) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isFile() || relative(path, realpathSync(path))) throw new Error('Invalid shared Mask session ownership file');
  const persisted = JSON.parse(readFileSync(path, 'utf8'));
  if (persisted?.sessionKey !== sessionKey || persisted.principalId !== principalId) {
    throw new Error('Native session ownership cannot be reassigned');
  }
  return true;
}

function persistHistoricalOwners(state, owners) {
  if (!owners.size) return;
  const directory = historicalOwnerDirectory(state);
  const missing = [];
  for (const [sessionKey, principalId] of owners) {
    const name = createHash('sha256').update(sessionKey, 'utf8').digest('hex') + '.json';
    const path = join(directory, name);
    if (!readHistoricalOwner(path, sessionKey, principalId)) missing.push({ path, sessionKey, principalId });
  }
  for (const { path, sessionKey, principalId } of missing) {
    const temporary = join(directory, '.' + randomUUID() + '.tmp');
    writeFileSync(temporary, JSON.stringify({ sessionKey, principalId }), { flag: 'wx', mode: 0o600, flush: true });
    try {
      // The completed record becomes visible only if the destination is still unused.
      linkSync(temporary, path);
    } catch (error) {
      if (error.code !== 'EEXIST' || !readHistoricalOwner(path, sessionKey, principalId)) throw error;
    } finally {
      unlinkSync(temporary);
    }
  }
}

export function loadSharedWechatBindings(config, stateDirectory) {
  return readSharedSnapshot(config, stateDirectory).snapshot.bindings;
}

export function createSharedWechatResolver({ buildAgentSessionKey, resolveAgentRoute, stateDirectory }) {
  let latestRevision = -1;
  let loaded;
  let index;

  return (config, { accountId, fromUserId, sessionKey } = {}) => {
    try {
      if (!isAccountId(accountId) || !isIdentifier(fromUserId)) return undefined;
      const scope = sharedAccountScope(config);
      if (!scope || (scope.managed && !scope.managed.has(accountId))) return undefined;
      const { source, snapshot, state } = readSharedSnapshot(config, stateDirectory, scope);
      const peer = { kind: 'direct', id: fromUserId };
      let nativeKey = sessionKey;
      if (scope.managed) {
        const route = resolveAgentRoute?.({ cfg: config, channel, accountId, peer });
        if (route?.agentId !== 'mask' || !isIdentifier(route.sessionKey) || (sessionKey && route.sessionKey !== sessionKey)) {
          return undefined;
        }
        nativeKey = route.sessionKey;
      }
      if (source !== loaded) {
        index = undefined;
        loaded = undefined;
        if (snapshot.revision <= latestRevision) throw new Error('Expected a newer verified binding snapshot revision');
        const owners = new Map();
        for (const row of snapshot.sessionOwners) {
          if (!isIdentifier(row?.sessionKey) || !row.sessionKey.startsWith('agent:mask:') ||
              !isIdentifier(row.principalId) || owners.has(row.sessionKey)) {
            throw new Error('Invalid shared Mask historical ownership');
          }
          owners.set(row.sessionKey, row.principalId);
        }
        const candidate = createWechatIdentityIndex({ buildAgentSessionKey, getSessionOwner: key => owners.get(key) });
        candidate.replace(snapshot.bindings, snapshot);
        persistHistoricalOwners(state, owners);
        latestRevision = snapshot.revision;
        index = candidate;
        loaded = source;
      }
      nativeKey ??= buildAgentSessionKey({
        agentId: 'mask', channel, accountId, dmScope: 'per-account-channel-peer',
        peer,
      });
      return index.resolve({ agentId: 'mask', channelId: channel, accountId, fromUserId, chatType: 'direct', sessionKey: nativeKey });
    } catch {
      return undefined;
    }
  };
}
