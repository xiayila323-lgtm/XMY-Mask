import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { openProactive } from '../plugins/xmy-mask-native/proactive.mjs';
import { maskDirect } from '../services/mask-weixin/experience.mjs';
import { guardText, logException, privateReporter, retryBeforeDelivery } from '../services/mask-weixin/output.mjs';

const exec = promisify(execFile);
const channel = 'openclaw-weixin';
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,159}$/u;

function readJson(path) {
  if (!lstatSync(path).isFile()) throw new Error('Expected an ordinary configuration file');
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function run(state, gatewayEntry, report) {
  if (typeof gatewayEntry !== 'string' || !isAbsolute(gatewayEntry)) throw new Error('Expected an absolute runtime path');
  const cfgPath = join(state, 'openclaw.json');
  const cfg = readJson(cfgPath);
  const configured = cfg.plugins?.entries?.['xmy-mask-native']?.config;
  const binding = configured?.binding;
  const settings = configured?.proactive;
  const port = cfg.gateway?.port;
  if (!settings || !binding || !identifier.test(binding.accountId) || !identifier.test(binding.peerId) ||
    !maskDirect(cfg, binding.accountId, binding.peerId) || cfg.gateway?.bind !== 'loopback' ||
    !Number.isInteger(port) || port < 1024 || port > 65535 ||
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

  const invocation = {
    cwd: state, windowsHide: true, timeout: 45_000, maxBuffer: 2 * 1024 * 1024,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENCLAW_|CLAWDBOT_)/iu.test(name))),
      OPENCLAW_HOME: state, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: cfgPath,
      OPENCLAW_GATEWAY_PORT: String(port), OPENCLAW_NO_AUTO_UPDATE: '1', NO_COLOR: '1', FORCE_COLOR: '0',
    },
  };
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
      async send(event) {
        const message = event.kind === 'completion' ? event.text + '已生成。\n文件 ' + event.artifact : event.text;
        const payload = { channel, accountId, to: peerId, idempotencyKey: event.id, message: guardText(message, report, 'automation').content };
        try {
          const result = await exec(process.execPath, [gatewayEntry, 'gateway', 'call', 'send', '--params',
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
      },
    });
  } finally {
    store.close();
  }
}

let report;
try {
  const statePath = process.argv[2];
  if (typeof statePath !== 'string' || !isAbsolute(statePath)) throw new Error('Expected an absolute state path');
  const state = realpathSync(statePath);
  if (!lstatSync(join(state, 'openclaw.json')).isFile()) throw new Error('Expected a dedicated configuration file');
  report = privateReporter(join(state, 'private-output'));
  const result = await run(state, process.argv[3], report);
  const outcome = {
    execution: 'succeeded', status: result.status, kind: result.kind ?? null,
    artifact: result.artifactVerified ? 'verified' : null,
    transport: result.status === 'sent' ? 'accepted' : result.status === 'unconfirmed' ? 'unconfirmed' : 'not-attempted',
  };
  console.log(JSON.stringify(outcome));
  if (result.status === 'unconfirmed') process.exitCode = 1;
} catch (error) {
  logException(report, 'automation', error);
  console.error('Mask notification check could not verify the isolated authorization or scheduler.');
  process.exitCode = 1;
}
