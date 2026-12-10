import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { columbusNotices, isTourProductSearch, readColumbusToken } from '../columbus.mjs';
import { trustedDelivery } from '../personal-data.mjs';
import { nativeSessionWorkspace } from './managed-turn.mjs';
import { createOfficialWechatOutput, readNativeProof } from './official-output.mjs';
import { guardText, logException, ownedAttachment } from './output.mjs';

const channel = 'openclaw-weixin';
const prefix = 'agent:mask:' + channel + ':';
const nativeReplyId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const workspaceModes = new Set(['read-only', 'guarded', 'workspace']);
const samePath = (a, b) => typeof a === 'string' && isAbsolute(a) && !relative(a, b);
const cancel = { cancel: true };
const posterDownloadConcurrency = 4;
const posterExtensions = new Map([['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'], ['image/gif', '.gif']]);

function hasWorkspace(entry, workspace) {
  return samePath(entry?.spawnedCwd, workspace) && samePath(entry?.sessionRoot, workspace) &&
    workspaceModes.has(entry.permissionMode);
}

export function createOfficialWechatTurn({ stateDirectory, current, resolve, session, route, report, travelSearch, renderWechatText = text => text }) {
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

  async function replyWithTravelProducts(event, context, owner, workspace) {
    const { ctx: source } = event;
    const query = source.RawBody ?? source.Body;
    if (!travelSearch || event.sendPolicy !== 'allow' ||
        event.suppressUserDelivery || !isTourProductSearch(query)) return;

    const assertCurrent = () => {
      context.abortSignal?.throwIfAborted();
      context.turnAdoption?.assertCurrent();
      pairedIdentity(owner.accountId, owner.fromUserId, owner.sessionKey);
    };
    await context.turnAdoption?.adopt();
    assertCurrent();
    await context.onReplyStart?.();
    const company = travelSearch.companyFor(owner);
    const catalog = await company.list();
    const capability = catalog.capabilities.find(entry => entry.id === travelSearch.capabilityId && entry.delivery === 'wechat');
    let result = { action: catalog.status === 'ok' ? 'denied' : catalog.status };
    if (capability) {
      const requestId = createHash('sha256').update(JSON.stringify([
        owner.sessionKey, source.MessageSidFull ?? source.MessageSid ?? randomUUID(),
      ])).digest('hex');
      result = await company.dispatch(capability.id, query, requestId, { signal: context.abortSignal, assertCurrent });
    }
    const { queuedFinal } = await deliverTravelProducts(result, owner, workspace, {
      assertCurrent, signal: context.abortSignal, send: payload => context.dispatcher.sendFinalReply(payload),
    });
    context.recordProcessed(queuedFinal ? 'completed' : 'skipped', { reason: 'columbus-travel-search' });
    return { handled: true, queuedFinal, counts: context.dispatcher.getQueuedCounts() };
  }

  async function deliverTravelProducts(result, owner, workspace, { assertCurrent, signal, send }) {
    assertCurrent();
    let text = result.reply?.replace(/^[\t ]*MEDIA:[^\n]*(?:\n|$)/gmu, '').trim();
    const mediaUrls = result.mediaUrls ?? [];
    if (!text && !mediaUrls.length) text = columbusNotices[result.action] ?? columbusNotices.unavailable;
    let queuedFinal = text ? await send({ text }) : false;
    let postersSubmitted = 0;

    async function stagePoster(url) {
      try {
        const { buffer, contentType } = await travelSearch.readPoster({
          url, maxBytes: 20 * 1024 * 1024, timeoutMs: 10_000, requireHttps: url.startsWith('https:'),
          beforeRequest: assertCurrent, requestInit: { signal },
        });
        const extension = posterExtensions.get(contentType?.split(';')[0].toLowerCase());
        if (!extension || !buffer?.length) throw new Error('Columbus poster is not a supported image');
        assertCurrent();
        nativeSessionWorkspace(current(), stateDirectory, owner.sessionKey);
        const path = join(workspace, 'columbus-' + randomUUID() + extension);
        await writeFile(path, buffer, { flag: 'wx', mode: 0o600 });
        return path;
      } catch (error) {
        logException(report, 'columbus-poster', error);
      }
    }

    let posterReadFailed = false;
    let posterSendUnconfirmed = 0;
    // Keep downloads moving while WeChat sends each original in provider order.
    const stagedPosters = mediaUrls.map(() => Promise.withResolvers());
    let nextPoster = 0;
    let finished = false;
    const downloads = Array.from({ length: Math.min(posterDownloadConcurrency, mediaUrls.length) }, async () => {
      while (!finished && nextPoster < mediaUrls.length) {
        const index = nextPoster++;
        stagedPosters[index].resolve(await stagePoster(mediaUrls[index]));
      }
    });
    try {
      for (const staged of stagedPosters) {
        const mediaUrl = await staged.promise;
        assertCurrent();
        if (!mediaUrl) posterReadFailed = true;
        else if (await send({ mediaUrl })) {
          postersSubmitted += 1;
          queuedFinal = true;
        } else {
          posterSendUnconfirmed += 1;
        }
      }
    } finally {
      finished = true;
      await Promise.all(downloads);
    }
    const notices = [
      posterReadFailed ? '有海报暂时无法读取，可以稍后再试。' : '',
      posterSendUnconfirmed ? '有 ' + posterSendUnconfirmed + ' 张海报的微信发送未能确认。' : '',
    ].filter(Boolean).join('\n');
    if (notices && await send({ text: notices })) queuedFinal = true;
    return { queuedFinal, postersSubmitted };
  }

  async function deliverToolTravelProducts(result, owner, context, assertCurrent, signal) {
    const postersAvailable = result.mediaUrls?.length ?? 0;
    const unavailable = {
      delivery: 'unavailable', postersAvailable, postersSubmitted: 0,
      reply: [result.reply, postersAvailable ? '海报无法从当前会话提交。' : '当前会话无法直接提交查询结果。'].filter(Boolean).join('\n\n'),
    };
    if (!travelSearch || !trustedDelivery(owner, context)) return unavailable;
    let attempted = false;
    try {
      assertCurrent();
      const workspace = nativeSessionWorkspace(current(context), stateDirectory, owner.sessionKey);
      if (!hasWorkspace(await sessionEntry(owner.sessionKey), workspace)) return unavailable;
      const { queuedFinal, postersSubmitted } = await deliverTravelProducts(result, owner, workspace, {
        assertCurrent, signal,
        async send(payload) {
          signal?.throwIfAborted();
          attempted = true;
          try {
            await context.delivery.send(payload);
            return true;
          } catch (error) {
            if (!payload.mediaUrl) throw error;
            assertCurrent();
            signal?.throwIfAborted();
            logException(report, 'columbus-tool-delivery', error);
            return false;
          }
        },
      });
      return queuedFinal ? { delivery: 'submitted', postersAvailable, postersSubmitted } : unavailable;
    } catch (error) {
      logException(report, 'columbus-tool-delivery', error);
      if (!attempted) return unavailable;
      return { delivery: 'unconfirmed', reply: '已尝试把查询结果发到当前微信，暂时无法确认收件。' };
    }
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
      const owner = pairedIdentity(source.AccountId, source.From, key, context.cfg);
      const entry = await sessionEntry(key);
      if (!entry?.sessionId) throw new Error('Missing native WeChat session');
      const workspace = nativeSessionWorkspace(context.cfg, stateDirectory, key, true);
      if (!hasWorkspace(entry, workspace)) {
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
      }
      return await replyWithTravelProducts(event, context, owner, workspace);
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
      const secrets = [config.gateway?.auth?.token, process.env.XMY_MASK_COMPANY_SERVICE_KEY,
        travelSearch && readColumbusToken(stateDirectory), proof.token, proof.contextToken];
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

  return { reply, memoryOwner, deliverToolTravelProducts, normalizeReplyMedia, sending, sent: reminders.sent };
}
