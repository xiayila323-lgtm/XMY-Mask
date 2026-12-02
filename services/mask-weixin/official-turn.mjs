import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeSessionWorkspace } from './managed-turn.mjs';
import { createOfficialWechatOutput, readNativeProof } from './official-output.mjs';
import { guardText, logException, ownedAttachment } from './output.mjs';

const channel = 'openclaw-weixin';
const prefix = 'agent:mask:' + channel + ':';
const nativeReplyId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const workspaceModes = new Set(['read-only', 'guarded', 'workspace']);
const samePath = (a, b) => typeof a === 'string' && isAbsolute(a) && !relative(a, b);
const cancel = { cancel: true };

function hasWorkspace(entry, workspace) {
  return samePath(entry?.spawnedCwd, workspace) && samePath(entry?.sessionRoot, workspace) &&
    workspaceModes.has(entry.permissionMode);
}

export function createOfficialWechatTurn({ stateDirectory, current, resolve, session, route, report, renderWechatText = text => text }) {
  const reminders = createOfficialWechatOutput({ stateDirectory, current, resolve, activeTurn: () => undefined, report });
  const approvedReplies = new Map();

  const routeFor = (config, accountId, fromUserId) =>
    route({ cfg: config, channel, accountId, peer: { kind: 'direct', id: fromUserId } });

  function pairedIdentity(accountId, fromUserId, sessionKey, config = current()) {
    if (config.session?.dmScope !== 'per-account-channel-peer') throw new Error('Unexpected native DM scope');
    const proof = readNativeProof(stateDirectory, { accountId, fromUserId });
    const target = routeFor(config, accountId, proof.fromUserId);
    if (target.agentId !== 'mask' || !target.sessionKey?.startsWith(prefix) ||
        (sessionKey && target.sessionKey !== sessionKey)) {
      throw new Error('WeChat identity does not own the native Mask session');
    }
    return { channelId: channel, accountId, fromUserId: proof.fromUserId, sessionKey: target.sessionKey };
  }

  function sessionEntry(sessionKey) {
    return session.getSessionEntryAsync({ agentId: 'mask', sessionKey, readConsistency: 'latest' });
  }

  async function reply(event, context) {
    const source = event.ctx;
    const key = event.sessionKey ?? source?.SessionKey;
    if (!key?.startsWith(prefix)) return;
    if (source?.Provider !== channel) return;
    const stop = () => ({ handled: true, queuedFinal: false, counts: context.dispatcher.getQueuedCounts() });
    if (source.OriginatingChannel !== channel || source.ChatType !== 'direct' ||
        !source.From || source.From !== source.To || source.From !== source.OriginatingTo || key !== source.SessionKey) {
      return stop();
    }
    try {
      pairedIdentity(source.AccountId, source.From, key, context.cfg);
      const entry = await sessionEntry(key);
      if (!entry?.sessionId) throw new Error('Missing native WeChat session');
      const workspace = nativeSessionWorkspace(context.cfg, stateDirectory, key, true);
      if (hasWorkspace(entry, workspace)) return;
      const updated = await session.prepareSessionEntryPatch({
        agentId: 'mask', sessionKey: key, preserveActivity: true, requireWriteSuccess: true,
        prepare(live) {
          if (live.sessionId !== entry.sessionId) throw new Error('Native session changed');
          return {
            spawnedCwd: workspace,
            sessionRoot: workspace,
            permissionMode: workspaceModes.has(live.permissionMode) ? live.permissionMode : 'workspace',
          };
        },
      });
      if (!hasWorkspace(updated, workspace)) throw new Error('Native WeChat workspace was not saved');
      // Let the original Tencent dispatcher own the entire reply.
    } catch (error) {
      logException(report, 'stock-native-admission', error);
      return stop();
    }
  }

  function memoryOwner(context) {
    if (context.agentId !== 'mask' || context.messageChannel !== channel || !context.sessionKey?.startsWith(prefix)) return;
    const { agentAccountId, requesterSenderId, deliveryContext, sessionKey } = context;
    const sender = requesterSenderId || deliveryContext?.to;
    if (!sender || (deliveryContext?.to !== undefined &&
        (deliveryContext.channel !== channel || deliveryContext.to !== sender || deliveryContext.accountId !== agentAccountId))) return;
    try {
      return pairedIdentity(agentAccountId, sender, sessionKey, current(context));
    } catch {
      return undefined;
    }
  }

  function normalizeReplyMedia(event, context) {
    const sessionKey = event.sessionKey ?? context.sessionKey;
    if ((event.channel ?? context.channelId) !== channel || !sessionKey?.startsWith(prefix)) return;
    const payload = event.payload;
    const isFileUrl = value => typeof value === 'string' && value.startsWith('file://');
    if (![payload.mediaUrl, ...(payload.mediaUrls ?? [])].some(isFileUrl)) return;
    const localPath = value => isFileUrl(value) ? fileURLToPath(value) : value;
    try {
      return { payload: {
        ...payload,
        ...(payload.mediaUrl && { mediaUrl: localPath(payload.mediaUrl) }),
        ...(payload.mediaUrls && { mediaUrls: payload.mediaUrls.map(localPath) }),
      } };
    } catch {
      return cancel;
    }
  }

  async function sending(event, ctx) {
    if (ctx.channelId !== channel || !ctx.accountId || typeof event.to !== 'string' || !event.to) return;
    const config = current();
    try {
      if (routeFor(config, ctx.accountId, event.to).agentId !== 'mask') {
        return ctx.sessionKey?.startsWith(prefix) ? cancel : undefined;
      }
      if ((event.metadata?.accountId && event.metadata.accountId !== ctx.accountId) ||
          (ctx.conversationId && ctx.conversationId !== event.to)) return cancel;
      const identity = pairedIdentity(ctx.accountId, event.to, ctx.sessionKey, config);
      const media = event.metadata?.mediaUrls ?? [];
      if (!Array.isArray(media)) return cancel;
      const directReply = nativeReplyId.test(event.metadata?.runId ?? '') && event.metadata?.channel === channel;
      const preparedByCore = ctx.sessionKey === identity.sessionKey && ctx.conversationId === event.to;
      const permitId = (content, files = media) => createHash('sha256')
        .update(JSON.stringify([identity.sessionKey, content ?? '', files])).digest('hex');
      if (!directReply && !preparedByCore) {
        const key = permitId(event.content);
        const permit = approvedReplies.get(key);
        if (!permit || permit.expiresAt <= Date.now()) {
          approvedReplies.delete(key);
          return reminders.sending(event, ctx);
        }
        if (--permit.count === 0) approvedReplies.delete(key);
      }
      if (media.length) {
        const workspace = nativeSessionWorkspace(config, stateDirectory, identity.sessionKey);
        if (!hasWorkspace(await sessionEntry(identity.sessionKey), workspace)) return cancel;
        for (const value of media) {
          if (typeof value !== 'string') return cancel;
          const path = value.startsWith('file://') ? fileURLToPath(value) : value;
          ownedAttachment(stateDirectory, undefined, path, workspace);
        }
      }
      const proof = readNativeProof(stateDirectory, identity);
      const secrets = [config.gateway?.auth?.token, process.env.XMY_MASK_COMPANY_SERVICE_KEY, proof.token, proof.contextToken];
      const safe = guardText(event.content, report, 'stock-native-send', secrets.filter(value => typeof value === 'string'));
      // Queued replies use the core delivery hook before Tencent calls this again
      // without a session key. Carry only the exact, rendered reply to its paired peer.
      if (preparedByCore && !directReply) {
        // OpenClaw sends one media item at a time and captions the first.
        // Tencent keeps that caption, but sendText filters Markdown.
        const body = safe.content ?? '';
        const parts = media.length
          ? media.map((path, index) => permitId(index === 0 ? body : '', [path]))
          : [permitId(await renderWechatText(body), [])];
        const now = Date.now();
        for (const key of parts) {
          const existing = approvedReplies.get(key);
          if (!existing && approvedReplies.size >= 512) approvedReplies.delete(approvedReplies.keys().next().value);
          approvedReplies.set(key, {
            expiresAt: now + 120_000,
            count: (existing?.expiresAt > now ? existing.count : 0) + 1,
          });
        }
      }
      return safe.replaced ? { content: safe.content } : undefined;
    } catch (error) {
      logException(report, 'stock-native-send', error);
      return cancel;
    }
  }

  return { reply, memoryOwner, normalizeReplyMedia, sending, sent: reminders.sent };
}
