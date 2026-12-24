import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dueReminderOwners, openProactive, openSharedProactive, skippedDelivery } from '../proactive.mjs';
import { maskDirect } from './experience.mjs';
import { readNativeProof } from './official-output.mjs';
import { guardText, logException, privateReporter, retryBeforeDelivery } from './output.mjs';
import { loadSharedWechatBindings, sameWechatBinding } from './shared-identities.mjs';

const channel = 'openclaw-weixin';
const options = cfg => cfg.plugins?.entries?.['xmy-mask-native']?.config;

export async function loadDelivery(routingSdkPath) {
  if (routingSdkPath && !isAbsolute(routingSdkPath)) throw new Error('Expected the installed OpenClaw routing SDK');
  const module = routingSdkPath
    ? pathToFileURL(join(dirname(routingSdkPath), 'channel-outbound.js')).href
    : 'openclaw/plugin-sdk/channel-outbound';
  const { sendDurableMessageBatch } = await import(module);
  if (typeof sendDurableMessageBatch !== 'function') throw new Error('Missing OpenClaw durable delivery');
  return sendDurableMessageBatch;
}

// The provider's final message_sending hook consumes the shared one-use permit.
// Never attach a user-turn session or retry an ambiguous result on another path.
async function deliver({ cfg, sendDurableMessageBatch, signal, report }, target, message) {
  try {
    const result = await sendDurableMessageBatch({
      cfg, channel, accountId: target.accountId, to: target.peerId,
      // The existing Mask queue owns each claim. Replaying a host queue entry
      // later would run outside the consent, context and permit checks above.
      payloads: [{ text: message }], skipQueue: true, signal,
    });
    if (result.status === 'sent') {
      const receipt = result.results.find(row => row.channel === channel && row.ok !== false);
      if (receipt) return receipt;
    }
    throw new Error('Unconfirmed native reminder delivery: ' + result.status);
  } catch (error) {
    logException(report, 'automation-delivery', error);
  }
}

function singleOwner(cfg, binding, state) {
  const { accountId, peerId } = binding;
  if (!maskDirect(cfg, accountId, peerId) ||
      realpathSync(options(cfg).proactive.workspace) !== realpathSync(cfg.agents.entries.mask.workspace) ||
      !cfg.bindings?.some(row => row.agentId === 'mask' && row.match?.channel === channel &&
        row.match.accountId === accountId && row.match.peer?.kind === 'direct' && row.match.peer.id === peerId)) return false;
  const file = join(state, channel, 'accounts.json');
  if (!lstatSync(file).isFile()) return false;
  const ids = JSON.parse(readFileSync(file, 'utf8'));
  return Array.isArray(ids) && ids.length === 1 && ids[0] === accountId;
}

async function tickOwner(context, target) {
  const { state, cfg, current, resolve, now, report, signal } = context;
  const { identityFile, proactive } = options(cfg);
  const shared = typeof identityFile === 'string';
  const { accountId, peerId } = target;
  function verify() {
    if (signal?.aborted) return;
    try {
      const live = current();
      if (live.gateway?.bind !== 'loopback' || live.gateway.port !== cfg.gateway.port ||
          options(live)?.identityFile !== identityFile || options(live)?.proactive?.directory !== proactive.directory) return;
      if (shared ? !sameWechatBinding(resolve(live, target), target) : !singleOwner(live, target, state)) return;
      return readNativeProof(state, { accountId, fromUserId: peerId });
    } catch (error) {
      if (error?.code !== 'ENOENT') logException(report, 'wechat-context', new Error('Could not verify reminder recipient'));
    }
  }

  const store = await retryBeforeDelivery(() => shared
    ? openSharedProactive(state, proactive, target)
    : openProactive(proactive.directory, target, proactive.workspace), { report });
  try {
    let claimedWith;
    return await store.tick(now, {
      check: work => retryBeforeDelivery(work, { report }),
      hasContext: () => Boolean(claimedWith = verify()),
      async send(event) {
        const body = event.kind === 'completion' ? event.text + '已生成。\n文件 ' + event.artifact : event.text;
        const safe = guardText(body, report, 'automation').content;
        const message = context.renderWechatText ? await context.renderWechatText(safe) : safe;
        const proof = verify();
        if (!proof || proof.token !== claimedWith.token || proof.contextToken !== claimedWith.contextToken) return skippedDelivery;
        if (!shared) return deliver(context, target, message);
        const permit = store.issueDeliveryPermit(event.id, proof.contextToken, message);
        if (!permit) return skippedDelivery;
        let receipt, unconsumed;
        try {
          receipt = await deliver(context, target, message);
        } finally {
          unconsumed = store.discardDeliveryPermit(permit);
        }
        return unconsumed ? undefined : receipt;
      },
    });
  } finally {
    store.close();
  }
}

export async function runReminders(context) {
  const { state, cfg, resolve, now, report, signal } = context;
  const settings = options(cfg);
  if (signal?.aborted || !settings?.proactive) return [];
  if (cfg.gateway?.bind !== 'loopback' || settings.proactive.directory !== join(state, 'proactive')) {
    throw new Error('Expected a dedicated Mask reminder directory and local Gateway');
  }
  const due = dueReminderOwners(state, now);
  if (!due) return [];
  let targets;
  if (Object.hasOwn(settings, 'identityFile')) {
    if (!lstatSync(settings.identityFile, { throwIfNoEntry: false })) return [];
    targets = loadSharedWechatBindings(cfg, state).filter(due).map(row => {
      const binding = resolve(cfg, row);
      if (!binding) throw new Error('Unverified Mask reminder identity snapshot');
      return { ...binding, peerId: binding.fromUserId };
    });
  } else {
    const binding = settings.binding;
    if (!binding || !due(binding) || !singleOwner(cfg, binding, state)) return [];
    targets = [binding];
  }
  if (!targets.length) return [];
  const sendDurableMessageBatch = context.sendDurableMessageBatch ?? await loadDelivery(settings.routingSdkPath);
  const outcomes = [];
  for (const target of targets) {
    if (signal?.aborted) break;
    try {
      outcomes.push(await tickOwner({ ...context, sendDurableMessageBatch }, target));
    } catch (error) {
      logException(report, 'automation', error);
      outcomes.push({ status: 'failed' });
    }
  }
  return outcomes;
}

export function registerReminders(api, resolve, renderWechatText) {
  const { outputGuard } = api.pluginConfig;
  api.registerService({
    id: 'xmy-mask-reminders', apiVersion: 2,
    start({ stateDir, config, scheduler, logger }) {
      const state = realpathSync(stateDir);
      const report = privateReporter(outputGuard?.directory ?? join(state, 'private-output'));
      const current = () => api.runtime.config?.current?.() ?? config;
      const { signal } = scheduler;
      scheduler.schedule({
        id: 'notifications', delayMs: 60_000, everyMs: 60_000,
        async run() {
          try {
            const results = await runReminders({
              state, cfg: current(), current, resolve, renderWechatText, now: scheduler.now(), signal, report,
            });
            if (results.some(item => ['failed', 'unconfirmed'].includes(item.status))) {
              logger.warn('Mask could not confirm one or more reminder deliveries.');
            }
          } catch (error) {
            // Malformed JSON may contain private identity or credential excerpts.
            logException(report, 'automation', error instanceof SyntaxError ? new Error('Invalid reminder state') : error);
            logger.warn('Mask could not check reminders. See the private diagnostics.');
          }
        },
      });
    },
  });
}
