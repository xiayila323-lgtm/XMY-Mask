import { createCompanyClient } from './company.mjs';
import { openJournal } from './journal.mjs';

const channel = 'openclaw-weixin';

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

export default {
  id: 'xmy-mask-native',
  name: 'XMY Mask Native',
  description: 'Restricts WeChat ingress to the enrolled principal and connects the Mask agent to authorized company tools.',
  register(api) {
    const config = api.pluginConfig ?? {};
    const binding = config.binding;
    const company = createCompanyClient({
      endpoint: config.companyOrigin,
      credential: process.env.XMY_MASK_COMPANY_SERVICE_KEY,
      binding,
    });
    api.on('before_dispatch', (event, context) => weixinAdmission(event, context, binding));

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
        if (context.channelId !== channel || event.metadata?.isGroup === true ||
            !matches(context.accountId, event.senderId ?? event.from, binding)) return;
        const messageId = event.providerUpdate?.messageId ?? event.providerUpdate?.id ?? event.messageId;
        record('message.in', messageId, event.content);
      });
      api.on('message_sent', (event, context) => {
        if (context.channelId !== channel || !event.success || !matches(context.accountId, event.to, binding)) return;
        record('message.out', event.messageId, event.content);
      });
      api.on('after_tool_call', (event, context) => {
        const requester = context.requester;
        const sourceId = event.toolCallId ?? context.toolCallId;
        if (context.agentId !== 'mask' || requester?.channel !== channel ||
            !matches(requester?.accountId, requester?.senderId, binding) || !event.toolName) return;
        record('tool.used', sourceId, event.toolName + (event.error ? ':failed' : ':ok'));
      });
    }

    const catalog = {
      name: 'xmy_mask_capabilities',
      label: '享梦游授权能力目录',
      description: '列出当前主理人已授权的享梦游专业能力及其开放等级。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      execute: async () => parcel(await company.list()),
    };
    const dispatch = {
      name: 'xmy_mask_dispatch',
      label: '享梦游专业业务调度',
      description: '使用授权目录中的能力 ID 查询服务端权限，然后按其决定调用专业能力或建立小程序任务。',
      parameters: {
        type: 'object',
        required: ['capabilityId', 'query'],
        additionalProperties: false,
        properties: { capabilityId: { type: 'string', maxLength: 160 }, query: { type: 'string', maxLength: 12000 } },
      },
      execute: async (callId, args) => parcel(await company.dispatch(args.capabilityId, args.query, callId)),
    };
    for (const tool of [catalog, dispatch]) {
      api.registerTool((context) => trustedToolContext(context, binding) ? tool : null,
        { name: tool.name, optional: true });
    }
  },
};
