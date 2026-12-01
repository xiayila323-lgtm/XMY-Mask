const agentId = 'mask';
const weixin = 'openclaw-weixin';
const dmScope = 'per-account-channel-peer';

const isIdentifier = (value) => typeof value === 'string' && value.length > 0 &&
  !/[\s\u0000-\u001f\u007f]/u.test(value);

function identityKey(identity) {
  if (identity?.channelId !== weixin || !isIdentifier(identity.accountId) ||
      !isIdentifier(identity.fromUserId)) return undefined;
  // The provider ID is opaque. Preserve its case and reject unexpected whitespace.
  return JSON.stringify([identity.channelId, identity.accountId, identity.fromUserId]);
}

export function createWechatIdentityIndex({ buildAgentSessionKey, getSessionOwner, now = Date.now }) {
  if (typeof buildAgentSessionKey !== 'function' || typeof getSessionOwner !== 'function') {
    throw new Error('Expected native routing and trusted historical session ownership');
  }
  let snapshot;
  let latestRevision = -1;

  return {
    // The caller must supply a complete set of currently authorized bindings from a trusted source.
    replace(bindings, { expiresAt, revision } = {}) {
      if (!Number.isSafeInteger(revision) || revision <= latestRevision) {
        throw new Error('Expected a newer verified binding snapshot revision');
      }
      latestRevision = revision;
      snapshot = undefined;
      if (!Array.isArray(bindings) || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) {
        throw new Error('Expected verified bindings and a future expiry');
      }
      const byIdentity = new Map();
      const sessionKeys = new Set();
      for (const binding of bindings) {
        const key = identityKey(binding);
        if (!key || !isIdentifier(binding.principalId) || !isIdentifier(binding.bindingVersion)) {
          throw new Error('Invalid WeChat identity binding');
        }
        if (byIdentity.has(key)) throw new Error('Duplicate WeChat identity binding');
        const { accountId, fromUserId, principalId, bindingVersion } = binding;
        const sessionKey = buildAgentSessionKey({
          agentId, channel: weixin, accountId, dmScope, peer: { kind: 'direct', id: fromUserId },
        });
        if (!isIdentifier(sessionKey) || sessionKeys.has(sessionKey)) throw new Error('Invalid or conflicting native session key');
        // Ownership includes archived sessions and outlives removal of the WeChat binding.
        if (getSessionOwner(sessionKey) !== principalId) throw new Error('Unverified native session ownership');
        sessionKeys.add(sessionKey);
        byIdentity.set(key, Object.freeze({
          channelId: weixin, accountId, fromUserId, normalizedFromUserId: fromUserId,
          principalId, bindingVersion, sessionKey,
        }));
      }
      snapshot = { byIdentity, expiresAt };
    },

    // Only use the verified channel envelope and the actual native route here.
    resolve(ingress) {
      if (!snapshot || now() >= snapshot.expiresAt || ingress?.agentId !== agentId ||
          ingress.chatType !== 'direct') return undefined;
      const binding = snapshot.byIdentity.get(identityKey(ingress));
      return binding && binding.sessionKey === ingress.sessionKey ? binding : undefined;
    },
  };
}
