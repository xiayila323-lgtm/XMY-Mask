import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { openProactive, openSharedProactive, skippedDelivery } from '../plugins/xmy-mask-native/proactive.mjs';
import { maskDirect } from '../plugins/xmy-mask-native/weixin/experience.mjs';
import { guardText, logException, privateReporter, retryBeforeDelivery } from '../plugins/xmy-mask-native/weixin/output.mjs';
import { createSharedWechatResolver, loadSharedWechatBindings } from '../plugins/xmy-mask-native/weixin/shared-identities.mjs';

const exec = promisify(execFile);
const channel = 'openclaw-weixin';
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,159}$/u;

function readJson(path) {
  if (!lstatSync(path).isFile()) throw new Error('Expected an ordinary configuration file');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readAuthorization(path) {
  try {
    return readJson(path);
  } catch (error) {
    // JSON parse diagnostics can include excerpts of credentials or context tokens.
    if (error instanceof SyntaxError) throw new Error('Invalid stored WeChat authorization information');
    throw error;
  }
}

function options(config) {
  return config.plugins?.entries?.['xmy-mask-native']?.config;
}

function nativeSender(state, port, gatewayEntry, gatewayImport, report) {
  const entry = [gatewayEntry];
  if (gatewayImport !== undefined) {
    const path = gatewayImport.startsWith('file:') ? fileURLToPath(gatewayImport) : gatewayImport;
    if (!isAbsolute(path) || !lstatSync(path).isFile()) throw new Error('Expected an absolute Gateway Node import');
    entry.unshift('--import', pathToFileURL(path).href);
  }
  const invocation = {
    cwd: state, windowsHide: true, timeout: 45_000, maxBuffer: 2 * 1024 * 1024,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENCLAW_|CLAWDBOT_)/iu.test(name))),
      OPENCLAW_HOME: state, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(state, 'openclaw.json'),
      OPENCLAW_GATEWAY_PORT: String(port), OPENCLAW_NO_AUTO_UPDATE: '1', NO_COLOR: '1', FORCE_COLOR: '0',
    },
  };
  return async payload => {
    try {
      const result = await exec(process.execPath, [...entry, 'gateway', 'call', 'send', '--params',
        JSON.stringify(payload), '--expect-url', 'ws://127.0.0.1:' + port, '--timeout', '30000', '--json'], invocation);
      const response = JSON.parse(result.stdout);
      const receipt = response.result ?? response;
      if (receipt.channel !== channel || receipt.ok === false) {
        throw new Error('OpenClaw did not confirm WeChat transport acceptance');
      }
      return receipt;
    } catch (error) {
      logException(report, 'automation-delivery', error);
      throw error;
    }
  };
}

function notificationPayload({ accountId, peerId }, event, report) {
  const message = event.kind === 'completion' ? event.text + '已生成。\n文件 ' + event.artifact : event.text;
  return { channel, accountId, to: peerId, idempotencyKey: event.id, message: guardText(message, report, 'automation').content };
}

function nativeProof(state, accountId, peerId) {
  if (!identifier.test(accountId)) return undefined;
  const native = join(state, channel);
  const accountsPath = join(native, 'accounts');
  if ([native, accountsPath].some(path => !lstatSync(path).isDirectory() || relative(path, realpathSync(path)))) return undefined;
  const listed = readAuthorization(join(native, 'accounts.json'));
  if (!Array.isArray(listed) || listed.filter(id => id === accountId).length !== 1) return undefined;
  const identity = readAuthorization(join(accountsPath, accountId + '.json'));
  if (identity?.userId !== peerId || typeof identity.token !== 'string' || !identity.token.trim()) return undefined;
  const contexts = readAuthorization(join(accountsPath, accountId + '.context-tokens.json'));
  const context = contexts && Object.hasOwn(contexts, peerId) ? contexts[peerId] : undefined;
  if (typeof context !== 'string' || !context.trim()) return undefined;
  return { context, token: identity.token };
}

export async function runSharedReminders({ state, cfg, buildAgentSessionKey, resolveAgentRoute, now = Date.now(), transmit, report }) {
  const { identityFile, proactive: settings } = options(cfg);
  if (settings?.directory !== join(state, 'proactive')) throw new Error('Expected a dedicated Mask proactive directory');
  const resolveBinding = createSharedWechatResolver({ buildAgentSessionKey, resolveAgentRoute, stateDirectory: state });
  const bindings = loadSharedWechatBindings(cfg, state).map(row => resolveBinding(cfg, row));
  if (bindings.some(binding => !binding)) throw new Error('Unverified Mask reminder identity snapshot');
  const outcomes = [];
  for (const binding of bindings) {
    const { accountId, fromUserId, principalId, bindingVersion } = binding;
    const target = { ...binding, peerId: fromUserId };
    function verify() {
      try {
        const current = readAuthorization(join(state, 'openclaw.json'));
        if (current.gateway?.port !== cfg.gateway.port || options(current)?.identityFile !== identityFile ||
            options(current)?.proactive?.directory !== settings.directory) return undefined;
        const authorized = resolveBinding(current, binding);
        if (authorized?.principalId !== principalId || authorized.bindingVersion !== bindingVersion) return undefined;
        return nativeProof(state, accountId, fromUserId);
      } catch (error) {
        if (error?.code !== 'ENOENT') logException(report, 'wechat-context', error);
        return undefined;
      }
    }

    let store;
    try {
      store = await retryBeforeDelivery(() => openSharedProactive(state, settings, target), { report });
      let claimedWith;
      outcomes.push(await store.tick(now, {
        check: work => retryBeforeDelivery(work, { report }),
        hasContext: () => Boolean(claimedWith = verify()),
        async send(event) {
          const payload = notificationPayload(target, event, report);
          const proof = verify();
          if (!proof || proof.token !== claimedWith.token || proof.context !== claimedWith.context) return skippedDelivery;
          const permit = store.issueDeliveryPermit(event.id, proof.context, payload.message);
          if (!permit) return skippedDelivery;
          let receipt;
          let unconsumed;
          try {
            receipt = await transmit(payload);
          } finally {
            unconsumed = store.discardDeliveryPermit(permit);
          }
          return unconsumed ? undefined : receipt;
        },
      }));
    } catch (error) {
      logException(report, 'automation', error);
      outcomes.push({ status: 'failed' });
    } finally {
      store?.close();
    }
  }
  return outcomes;
}

async function run(state, gatewayEntry, gatewayImport, report) {
  if (typeof gatewayEntry !== 'string' || !isAbsolute(gatewayEntry)) throw new Error('Expected an absolute runtime path');
  const cfgPath = join(state, 'openclaw.json');
  const cfg = readJson(cfgPath);
  const configured = options(cfg);
  const binding = configured?.binding;
  const settings = configured?.proactive;
  const port = cfg.gateway?.port;
  if (cfg.gateway?.bind !== 'loopback' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Expected a dedicated Mask Gateway');
  }
  const transmit = nativeSender(state, port, gatewayEntry, gatewayImport, report);
  if (configured && Object.hasOwn(configured, 'identityFile')) {
    const sdkPath = configured.routingSdkPath ?? join(dirname(gatewayEntry), 'dist', 'plugin-sdk', 'routing.js');
    if (!isAbsolute(sdkPath)) throw new Error('Expected the installed OpenClaw routing SDK');
    const { buildAgentSessionKey, resolveAgentRoute } = await import(pathToFileURL(sdkPath).href);
    return runSharedReminders({ state, cfg, buildAgentSessionKey, resolveAgentRoute, transmit, report });
  }
  if (!settings || !binding || !identifier.test(binding.accountId) || !identifier.test(binding.peerId) ||
    !maskDirect(cfg, binding.accountId, binding.peerId) ||
    realpathSync(settings.workspace) !== realpathSync(cfg.agents.entries.mask.workspace) ||
    settings.directory !== join(state, 'proactive')) throw new Error('Expected a dedicated Mask scope');

  const { accountId, peerId } = binding;
  if (!cfg.bindings?.some(row => row.agentId === 'mask' && row.match?.channel === channel &&
    row.match.accountId === accountId && row.match.peer?.kind === 'direct' && row.match.peer.id === peerId)) {
    throw new Error('Expected the exact registered WeChat peer');
  }
  const native = join(state, channel);
  const accounts = readJson(join(native, 'accounts.json'));
  const identity = readJson(join(native, 'accounts', accountId + '.json'));
  if (!Array.isArray(accounts) || accounts.length !== 1 || accounts[0] !== accountId || typeof identity.token !== 'string' ||
    !identity.token || identity.userId !== peerId) throw new Error('The original authorization changed');

  const store = await retryBeforeDelivery(() => openProactive(settings.directory, binding, settings.workspace), { report });
  try {
    return await store.tick(Date.now(), {
      check: (work) => retryBeforeDelivery(work, { report }),
      hasContext: () => {
        try {
          const contexts = readJson(join(native, 'accounts', accountId + '.context-tokens.json'));
          return typeof contexts[peerId] === 'string' && Boolean(contexts[peerId].trim());
        } catch (error) {
          if (error?.code !== 'ENOENT') logException(report, 'wechat-context', error);
          return false;
        }
      },
      send: event => transmit(notificationPayload(binding, event, report)),
    });
  } finally {
    store.close();
  }
}

function outcome(result) {
  return {
    execution: result.status === 'failed' ? 'failed' : 'succeeded', status: result.status, kind: result.kind ?? null,
    artifact: result.artifactVerified ? 'verified' : null,
    transport: result.status === 'sent' ? 'accepted' : result.status === 'unconfirmed' ? 'unconfirmed' : 'not-attempted',
  };
}

async function main() {
  let report;
  try {
    const statePath = process.argv[2];
    if (typeof statePath !== 'string' || !isAbsolute(statePath)) throw new Error('Expected an absolute state path');
    const state = realpathSync(statePath);
    if (!lstatSync(join(state, 'openclaw.json')).isFile()) throw new Error('Expected a dedicated configuration file');
    report = privateReporter(join(state, 'private-output'));
    const result = await run(state, process.argv[3], process.argv[4], report);
    if (Array.isArray(result)) {
      // A recipient-specific failure must not disable shared scheduling for everyone.
      console.log(JSON.stringify({ reminders: result.map(outcome) }));
    } else {
      console.log(JSON.stringify(outcome(result)));
      if (result.status === 'unconfirmed') process.exitCode = 1;
    }
  } catch (error) {
    logException(report, 'automation', error);
    console.error('Mask notification check could not verify the isolated authorization or scheduler.');
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
