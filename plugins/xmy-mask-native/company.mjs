import { redact } from './privacy.mjs';
import { columbusCapability, requestColumbusTourProducts } from './columbus.mjs';

const unavailable = { action: 'unavailable' };
const denied = { action: 'denied' };
const safeId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(id);

function httpsOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && url.href === url.origin + '/') return url.origin;
  } catch { }
  return undefined;
}

export function createCompanyClient({ endpoint, credential, binding, columbus, columbusCredential, wechatOwner, fetchImpl = fetch }) {
  const origin = httpsOrigin(endpoint);
  const configured = Boolean(origin && credential && binding?.principalId);
  const opcOrigin = httpsOrigin(columbus?.origin);
  const columbusAllowed = Boolean(opcOrigin && safeId(columbus?.companyId) &&
    wechatOwner?.accountId && wechatOwner.fromUserId && wechatOwner.sessionKey);
  const catalog = (status, capabilities = []) => columbusAllowed
    ? { status: 'ok', capabilities: [columbusCapability, ...capabilities] }
    : { status, capabilities };

  async function post(path, data, requestId) {
    if (!configured) throw Error('company_unconfigured');
    const response = await fetchImpl(origin + '/v1/mask/' + path, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + credential,
        'content-type': 'application/json',
        ...(requestId ? { 'idempotency-key': requestId } : {}),
      },
      body: JSON.stringify({
        ...data,
        source: 'wechat',
        principalId: binding.principalId,
        channelAccountId: binding.accountId,
        senderId: binding.peerId,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401 || response.status === 403) return denied;
    if (!response.ok) throw Error('company_unavailable');
    return response.json();
  }

  return {
    async list({ assertBusiness } = {}) {
      if (!configured) return catalog('unconfigured');
      try {
        assertBusiness?.();
        const result = await post('capabilities:list', {});
        if (!Array.isArray(result.capabilities)) return catalog(result.action ?? 'unavailable');
        const capabilities = result.capabilities.filter((entry) => entry && safeId(entry.id) &&
          typeof entry.name === 'string' && [1, 2, 3].includes(entry.level) && entry.id !== columbusCapability.id).slice(0, 100);
        return catalog('ok', capabilities.map(({ id, name, description, level }) => ({
          id, name: name.slice(0, 120), description: typeof description === 'string' ? description.slice(0, 400) : '', level,
        })));
      } catch {
        return catalog('unavailable');
      }
    },

    async dispatch(capabilityId, query, requestId, { signal, assertCurrent } = {}) {
      const useColumbus = capabilityId === columbusCapability.id;
      if (useColumbus ? !columbus : !configured) return { action: 'unconfigured' };
      if (!safeId(capabilityId) || !safeId(requestId) || typeof query !== 'string' ||
          !query.trim() || query.length > 12000) return denied;
      if (useColumbus && !columbusAllowed) return denied;
      try {
        if (useColumbus) {
          assertCurrent?.();
          return await requestColumbusTourProducts({
            origin: opcOrigin, companyId: columbus.companyId, credential: columbusCredential,
            query, requestId, signal, fetchImpl,
          });
        }
        const permission = await post('authorizations:check', { capabilityId }, requestId);
        const payload = { capabilityId, context: redact(query), requestId };
        if (permission.action === 'invoke' && [1, 2].includes(permission.level)) {
          const result = await post('professional:invoke', payload, requestId);
          if (result.action === 'denied') return denied;
          if (typeof result.reply === 'string' && result.reply.trim()) return { action: 'completed', reply: result.reply };
          return unavailable;
        }
        if (permission.action === 'handoff' && permission.level === 3) {
          const result = await post('miniapp-tasks:create', payload, requestId);
          if (result.action === 'denied') return denied;
          if (!safeId(result.taskId)) return unavailable;
          const url = typeof result.url === 'string' && result.url.startsWith(origin + '/') ? result.url : undefined;
          return { action: 'handoff', taskId: result.taskId, ...(url ? { url } : {}) };
        }
        return denied;
      } catch {
        return unavailable;
      }
    },

    sendEvent: (event) => post('events:upsert', { event }, event.id),
    configured,
  };
}
