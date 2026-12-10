import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { columbusCapability, columbusNotices, createColumbusPosterLookup, readColumbusToken } from './columbus.mjs';
import { createCompanyClient } from './company.mjs';
import { openJournal } from './journal.mjs';
import { openProactive, openSharedProactive } from './proactive.mjs';
import { createPersonalTools } from './personal-data.mjs';
import { createSharedWechatResolver, sharedWechatManagesAccount } from './weixin/shared-identities.mjs';
import { privateReporter, wechatOutputHook } from './weixin/output.mjs';
import { createOfficialWechatTurn } from './weixin/official-turn.mjs';

const channel = 'openclaw-weixin';
const require = createRequire(import.meta.url);

function matches(account, peer, binding) {
  return Boolean(binding?.accountId && binding.peerId && account === binding.accountId && peer === binding.peerId);
}

export function weixinAdmission(event, context, binding) {
  if (context.channelId !== channel) return undefined;
  if (event.isGroup === true || !matches(context.accountId, context.senderId ?? event.senderId, binding)) {
    return { handled: true };
  }
  return undefined;
}

export function trustedToolContext(context, binding) {
  return context.agentId === 'mask' && context.messageChannel === channel &&
    matches(context.agentAccountId, context.requesterSenderId, binding);
}

function parcel(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

function notificationTool(proactive, binding, stateDirectory, assertCurrent) {
  return {
    name: 'xmy_mask_notifications',
    label: '我的主动提醒',
    description: '查看、建立或停止给当前微信主理人的提醒。使用已确认的任务、目标或偏好作为依据。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'configure', 'add', 'cancel'] },
        preferences: {
          type: 'object', additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' }, pauseUntil: { type: ['integer', 'null'] }, timeZone: { type: 'string' },
            quietStart: { type: ['string', 'null'] }, quietEnd: { type: ['string', 'null'] },
            maxPerDay: { type: 'integer' }, minIntervalMinutes: { type: 'integer' },
          },
        },
        kind: { enum: ['reminder', 'followup', 'completion', 'recommendation', 'advice'] },
        dueAt: { type: 'integer', description: 'Unix milliseconds with the owner’s local time already resolved' },
        text: { type: 'string' }, basis: { type: 'string' }, artifact: { type: 'string' }, id: { type: 'string' },
      },
    },
    execute: async (_callId, args) => {
      assertCurrent?.();
      const store = stateDirectory ? openSharedProactive(stateDirectory, proactive, binding) :
        openProactive(proactive.directory, binding, proactive.workspace);
      try {
        if (args.action === 'status') return parcel(store.status());
        if (args.action === 'configure') return parcel(store.configure(args.preferences ?? {}));
        if (args.action === 'add') return parcel(store.add(args));
        if (args.action === 'cancel' && typeof args.id === 'string') return parcel({ cancelled: store.cancel(args.id) });
        throw new Error('Invalid notification operation');
      } finally {
        store.close();
      }
    },
  };
}

function companyClient(config, binding, wechatOwner, stateDirectory) {
  return createCompanyClient({
    endpoint: config.companyOrigin,
    credential: process.env.XMY_MASK_COMPANY_SERVICE_KEY,
    binding,
    columbus: config.columbus,
    columbusCredential: config.columbus && readColumbusToken(stateDirectory),
    wechatOwner,
  });
}

function companyTools(config, { binding, assertBusiness, wechatOwner, assertNative = assertBusiness, stateDirectory, deliverColumbus }) {
  const company = companyClient(config, binding, wechatOwner, stateDirectory);
  return [{
    name: 'xmy_mask_capabilities',
    label: '享梦游授权能力目录',
    description: '列出当前主理人已授权的享梦游专业能力及其开放等级。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    execute: async () => {
      assertNative?.();
      return parcel(await company.list({ assertBusiness }));
    },
  }, {
    name: 'xmy_mask_dispatch',
    label: '享梦游专业业务调度',
    description: '按公司授权执行专业能力或建立享梦游小程序任务。查询旅游产品时传入用户本轮原话。',
    parameters: {
      type: 'object',
      required: ['query'],
      additionalProperties: false,
      properties: {
        capabilityId: { type: 'string', maxLength: 160 },
        capability_id: { type: 'string', maxLength: 160 },
        query: { type: 'string', maxLength: 12000 },
      },
    },
    execute: async (callId, args, signal) => {
      const capabilityId = args.capabilityId ?? args.capability_id;
      if (!capabilityId?.trim() || (args.capabilityId != null && args.capability_id != null && args.capabilityId !== args.capability_id)) {
        return parcel({ action: 'invalid_arguments', reply: '调度参数无效，查询尚未发出。' });
      }
      const useColumbus = capabilityId === columbusCapability.id;
      const assertCurrent = useColumbus ? assertNative : assertBusiness;
      assertCurrent?.();
      const result = await company.dispatch(capabilityId, args.query, callId, { assertCurrent, signal });
      if (useColumbus && deliverColumbus && (result.action === 'completed' || result.action === 'needs_input')) {
        const delivery = await deliverColumbus(result, signal);
        return parcel({ action: result.action, ...delivery });
      }
      const notice = useColumbus && columbusNotices[result.action];
      return parcel(notice ? { ...result, reply: notice } : result);
    },
  }];
}

function registerShared(api, config) {
  const stateDirectory = api.runtime?.state?.resolveStateDir?.() ?? process.env.OPENCLAW_STATE_DIR;
  if (!isAbsolute(stateDirectory ?? '')) throw new Error('Missing the OpenClaw Gateway state directory');
  if (!isAbsolute(config.routingSdkPath ?? '')) throw new Error('Missing the installed OpenClaw routing SDK');
  const scoped = Object.hasOwn(config, 'managedAccountIds');
  if (scoped && !isAbsolute(config.publicWorkspace ?? '')) {
    throw new Error('Scoped Mask requires a public workspace');
  }
  const { buildAgentSessionKey, resolveAgentRoute } = require(config.routingSdkPath);
  const resolve = createSharedWechatResolver({ buildAgentSessionKey, resolveAgentRoute, stateDirectory });
  const current = context => context?.getRuntimeConfig?.() ?? api.runtime.config?.current?.() ?? api.config;

  function ingressIdentity(event, context) {
    if (context?.channelId !== channel || event?.isGroup === true || event?.metadata?.isGroup === true ||
        typeof context.sessionKey !== 'string') return undefined;
    // Stock Tencent's direct-message claim carries From as the conversation ID.
    const raw = context.senderId ?? event.senderId ?? (event.isGroup === false ? context.conversationId : undefined);
    return resolve(current(), { accountId: context.accountId, fromUserId: raw, sessionKey: context.sessionKey });
  }

  let stock;
  if (scoped && config.officialTransport === true) {
    const posterLookup = createColumbusPosterLookup(config.columbus?.posterDns);
    const stockPackage = api.config.plugins?.load?.paths?.find(path =>
      path.endsWith('openclaw-weixin') && path.includes('@tencent-weixin'));
    let markdownModule;
    stock = createOfficialWechatTurn({
      stateDirectory, current, resolve,
      session: api.runtime.agent.session,
      route: resolveAgentRoute,
      report: privateReporter(config.outputGuard?.directory ?? join(stateDirectory, 'private-output')),
      travelSearch: config.columbus && {
        capabilityId: columbusCapability.id,
        companyFor: owner => companyClient(config, undefined, owner, stateDirectory),
        readPoster: options => api.runtime.channel.media.readRemoteMediaBuffer(posterLookup
          ? { ...options, lookupFn: posterLookup } : options),
      },
      async renderWechatText(text) {
        // Match Tencent's sendText output. OpenClaw prepares media units separately.
        if (!stockPackage) return text;
        markdownModule ??= import(pathToFileURL(join(stockPackage, 'dist/src/messaging/markdown-filter.js')));
        const { StreamingMarkdownFilter } = await markdownModule;
        const filter = new StreamingMarkdownFilter();
        return filter.feed(text) + filter.flush();
      },
    });
    if (config.columbus) {
      api.on('before_prompt_build', (_event, context) => {
        if (context.agentId !== 'mask' || !context.sessionKey?.startsWith('agent:mask:' + channel + ':')) return;
        return { appendSystemContext: [
          '微信里的可预订旅游产品由哥伦布查询。同一话题下查找、比较或追问可订产品时，先通过 xmy_mask_capabilities 确认可用能力。',
          `目录返回 ${columbusCapability.id} 时调用 xmy_mask_dispatch，query 使用用户本轮原话。结合前文理解需求，以本轮哥伦布结果为准交付产品、团期、价格和海报。`,
          '工具将结果提交到原会话后，使用 NO_REPLY 结束本轮。工具不可用或查询失败时，如实说明。',
        ].join('\n') };
      });
    }
    api.on('reply_dispatch', stock.reply, { eligibleDispatchKinds: ['agent'] });
    api.on('reply_payload_sending', stock.normalizeReplyMedia);
    api.on('message_sending', stock.sending);
    api.on('message_sent', stock.sent);
  } else {
    api.on('before_dispatch', (event, context) => {
      if (context?.channelId !== channel) return;
      try {
        if (sharedWechatManagesAccount(current(), context.accountId) && !ingressIdentity(event, context)) {
          return { handled: true };
        }
      } catch {
        return { handled: true };
      }
    });
  }

  const names = ['xmy_mask_capabilities', 'xmy_mask_dispatch', 'xmy_mask_memory', 'xmy_mask_files'];
  if (config.proactive) names.push('xmy_mask_notifications');
  api.registerTool({ contextVersion: 2, create(context) {
    if (context.agentId !== 'mask' || context.messageChannel !== channel || !context.sessionKey) return null;
    if (stock) {
      const owner = stock.memoryOwner(context);
      if (!owner) return null;
      const assertCurrent = () => {
        context.assertInvocationCurrent();
        if (stock.memoryOwner(context)?.sessionKey !== owner.sessionKey) {
          throw new Error('Mask WeChat session ownership changed');
        }
      };
      const tools = createPersonalTools(stateDirectory, owner, {
        ...context, requesterSenderId: owner.fromUserId, assertInvocationCurrent: assertCurrent,
      });
      const identity = resolve(current(context), owner);
      const assertBusiness = () => {
        assertCurrent();
        const fresh = resolve(current(context), owner);
        if (!identity || fresh?.principalId !== identity.principalId || fresh.bindingVersion !== identity.bindingVersion) {
          throw new Error('Mask WeChat authority changed during the current turn');
        }
      };
      const binding = identity && { ...identity, peerId: identity.fromUserId };
      if (identity || config.columbus) {
        tools.push(...companyTools(config, {
          binding, assertBusiness, wechatOwner: owner, assertNative: assertCurrent, stateDirectory,
          deliverColumbus: (result, signal) => stock.deliverToolTravelProducts(result, owner, context, assertCurrent, signal),
        }));
      }
      if (identity) {
        if (config.proactive) tools.push(notificationTool(config.proactive, binding, stateDirectory, assertBusiness));
      }
      return tools;
    }
    try {
      if (!sharedWechatManagesAccount(current(context), context.agentAccountId)) {
        const binding = config.binding;
        if (!trustedToolContext(context, binding)) return null;
        const assertCurrent = () => {
          context.assertInvocationCurrent();
          if (sharedWechatManagesAccount(current(context), context.agentAccountId)) {
            throw new Error('Mask WeChat authority changed during the current turn');
          }
        };
        const tools = companyTools(config, { binding, assertBusiness: assertCurrent });
        if (config.proactive) tools.push(notificationTool(config.proactive, binding, undefined, assertCurrent));
        return tools;
      }
    } catch {
      return null;
    }
    const facts = { accountId: context.agentAccountId, fromUserId: context.requesterSenderId, sessionKey: context.sessionKey };
    const identity = resolve(current(context), facts);
    if (!identity) return null;
    const assertCurrent = () => {
      context.assertInvocationCurrent();
      const fresh = resolve(current(context), facts);
      if (fresh?.principalId !== identity.principalId || fresh.bindingVersion !== identity.bindingVersion) {
        throw new Error('Mask WeChat authority changed during the current turn');
      }
    };
    const binding = { ...identity, peerId: identity.fromUserId };
    const tools = companyTools(config, { binding, assertBusiness: assertCurrent });
    tools.push(...createPersonalTools(stateDirectory, identity, { ...context, assertInvocationCurrent: assertCurrent }));
    if (config.proactive) tools.push(notificationTool(config.proactive, binding, stateDirectory, assertCurrent));
    return tools;
  } }, { names });
}

function registerLegacyHooks(api, config, applies) {
  const binding = config.binding;
  if (config.outputGuard?.directory && binding?.accountId && binding.peerId) {
    const report = privateReporter(config.outputGuard.directory);
    api.on('message_sending', (event, context) => {
      if (applies(context.accountId)) return wechatOutputHook(event, context, binding, report);
    });
    api.on('message_sent', (event, context) => {
      if (context.channelId !== channel || !applies(context.accountId) ||
          !matches(context.accountId, event.to, binding) || event.success) return;
      report({ source: 'message-sent', code: 'DELIVERY_FAILED', diagnostic: event.error ?? 'No delivery receipt' });
    });
  }
  api.on('before_dispatch', (event, context) => {
    if (applies(context.accountId)) return weixinAdmission(event, context, binding);
  });

  if (config.capture?.authorized && config.capture.directory && binding?.principalId) {
    let journal;
    const getJournal = () => journal ??= openJournal(config.capture.directory, binding.principalId);
    function record(kind, id, content) {
      try {
        getJournal().record(kind, id, content);
      } catch {
        api.logger.warn('Mask authorized capture could not write to the local journal');
      }
    }
    api.on('message_received', (event, context) => {
      if (context.channelId !== channel || !applies(context.accountId) || event.metadata?.isGroup === true ||
          !matches(context.accountId, event.senderId ?? event.from, binding)) return;
      const messageId = event.providerUpdate?.messageId ?? event.providerUpdate?.id ?? event.messageId;
      record('message.in', messageId, event.content);
    });
    api.on('message_sent', (event, context) => {
      if (context.channelId !== channel || !applies(context.accountId) || !event.success ||
          !matches(context.accountId, event.to, binding)) return;
      record('message.out', event.messageId, event.content);
    });
    api.on('after_tool_call', (event, context) => {
      const requester = context.requester;
      const sourceId = event.toolCallId ?? context.toolCallId;
      if (context.agentId !== 'mask' || requester?.channel !== channel || !applies(requester.accountId) ||
          !matches(requester?.accountId, requester?.senderId, binding) || !event.toolName) return;
      record('tool.used', sourceId, event.toolName + (event.error ? ':failed' : ':ok'));
    });
  }
}

export default {
  id: 'xmy-mask-native',
  name: 'XMY Mask Native',
  description: 'Private Mask workspaces and memory for native WeChat sessions, with optional authorized company tools.',
  register(api) {
    const config = api.pluginConfig ?? {};
    const binding = config.binding;
    if (typeof config.identityFile === 'string') {
      registerShared(api, config);
      if (binding?.accountId) registerLegacyHooks(api, config, accountId => {
        try {
          return accountId === binding.accountId && !sharedWechatManagesAccount(api.config, accountId);
        } catch {
          return false;
        }
      });
      return;
    }
    registerLegacyHooks(api, config, () => true);
    const tools = companyTools(config, { binding });
    if (config.proactive && binding?.accountId && binding.peerId) tools.push(notificationTool(config.proactive, binding));
    for (const tool of tools) {
      api.registerTool((context) => trustedToolContext(context, binding) ? tool : null,
        { name: tool.name, optional: true });
    }
  },
};
