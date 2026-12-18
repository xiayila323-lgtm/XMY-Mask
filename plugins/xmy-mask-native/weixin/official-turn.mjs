import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readColumbusToken } from '../columbus.mjs';
import { trustedDelivery } from '../personal-data.mjs';
import { createOfficeTool } from '../office/tool.mjs';
import { createOfficeInbox } from '../office/inbox.mjs';
import { nativeSessionWorkspace } from './managed-turn.mjs';
import { createOfficialWechatOutput, readNativeProof, retiredAccount } from './official-output.mjs';
import { guardText, logException, ownedAttachment, redactDiagnostic } from './output.mjs';
import { recordWechatInput } from './workbench.mjs';

const channel = 'openclaw-weixin';
const prefix = 'agent:mask:' + channel + ':';
const nativeReplyId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const workspaceModes = new Set(['read-only', 'guarded', 'workspace']);
const samePath = (a, b) => typeof a === 'string' && isAbsolute(a) && !relative(a, b);
const cancel = { cancel: true };
const downloadConcurrency = 4;
const imageExtensions = new Map([['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'], ['image/gif', '.gif']]);
const documentExtensions = new Map([
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ['application/msword', '.doc'], ['application/vnd.ms-excel', '.xls'], ['application/vnd.ms-powerpoint', '.ppt'],
  ['application/pdf', '.pdf'], ['text/plain', '.txt'], ['text/markdown', '.md'], ['text/csv', '.csv'],
  ['video/mp4', '.mp4'], ['audio/mpeg', '.mp3'], ['application/zip', '.zip'],
]);

function mediaExtension(item, contentType, buffer) {
  const type = contentType?.split(';')[0].trim().toLowerCase();
  // Expired links can serve login pages or JSON errors with HTTP 200 and a misleading file type.
  if (!buffer?.length || /^(?:text\/html|application\/xhtml\+xml|(?:text|application)\/(?:[^;]+\+)?json)$/u.test(type)) return;
  const start = Buffer.from(buffer.subarray(0, 512)).toString('utf8').trimStart();
  if (/^<(?:!doctype\s+html|html|head|body|form)\b/iu.test(start) ||
      /^\{\s*"(?:error|detail|code|message|status|ok)"\s*:/iu.test(start)) return;
  if (item.image || imageExtensions.has(type)) return imageExtensions.get(type);
  // Office downloads are sometimes served as opaque bytes or ZIP. Never use a remote filename as a path.
  if (!type || type === 'application/octet-stream' || type === 'application/zip') {
    const advertised = documentExtensions.get(item.mime?.split(';')[0].trim().toLowerCase());
    const suffix = extname(item.name || '').toLowerCase();
    return advertised ?? ([...documentExtensions.values()].includes(suffix) ? suffix : documentExtensions.get(type) ?? '.bin');
  }
  return documentExtensions.get(type) ?? '.bin';
}

function hasWorkspace(entry, workspace) {
  return samePath(entry?.spawnedCwd, workspace) && samePath(entry?.sessionRoot, workspace) &&
    workspaceModes.has(entry.permissionMode);
}

export function createOfficialWechatTurn({ stateDirectory, current, resolve, session, route, report, opc, workbench, pluginDir, renderWechatText = text => text }) {
  const reminders = createOfficialWechatOutput({ stateDirectory, current, resolve, activeTurn: () => undefined, report });
  const approvedReplies = new Map();
  const inbox = createOfficeInbox(stateDirectory, pluginDir);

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
    const owner = { channelId: channel, accountId, fromUserId: proof.fromUserId, sessionKey: target.sessionKey, savedAt: proof.savedAt };
    owner.storageKey = workbench?.storageKey?.(owner, unlinked => {
      const prior = retiredAccount(stateDirectory, owner, unlinked);
      if (!prior) return;
      try {
        const old = routeFor(config, prior, owner.fromUserId);
        if (old.agentId !== 'mask' || !old.sessionKey?.startsWith(prefix + prior + ':direct:')) return;
        nativeSessionWorkspace(config, stateDirectory, old.sessionKey);
        return old.sessionKey;
      } catch { /* An absent or unsafe old workspace is never claimed. */ }
    }) ?? owner.sessionKey;
    return owner;
  }

  function sessionEntry(sessionKey) {
    return session.getSessionEntryAsync({ agentId: 'mask', sessionKey, readConsistency: 'latest' });
  }

  function officeTools(owner, context, assertCurrent) {
    let sessionId = context.sessionId;
    async function workspace(writing = true) {
      const entry = await sessionEntry(owner.sessionKey);
      assertCurrent();
      const root = nativeSessionWorkspace(current(context), stateDirectory, owner.storageKey);
      sessionId ??= entry?.sessionId;
      if (!sessionId || entry?.sessionId !== sessionId || !hasWorkspace(entry, root) ||
          (writing && (entry.permissionMode === 'read-only' || !trustedDelivery(owner, context)))) {
        throw new Error('Office delivery requires the current writable WeChat session');
      }
      return root;
    }
    const writer = createOfficeTool({
      pluginDir, workspace,
      async submit(mediaUrl, signal) {
        ownedAttachment(stateDirectory, undefined, mediaUrl, await workspace());
        signal?.throwIfAborted();
        try {
          await context.delivery.send({ mediaUrl });
          return 'submitted';
        } catch {
          logException(report, 'office-delivery', 'WeChat submission unconfirmed');
          return 'unconfirmed';
        }
      },
    });
    return [writer, inbox.reader(owner, async () => {
      await workspace(false);
      return sessionId;
    })];
  }

  // Mask writes the final answer. Only original files use the live WeChat delivery handle.
  async function deliverOpcMedia(result, owner, context, assertCurrent, signal) {
    const media = [
      ...(result.mediaUrls ?? []).map(url => ({ url, image: true })),
      ...(result.files ?? []),
    ];
    const mediaAvailable = media.length;
    if (!mediaAvailable) return {};
    const unavailable = { mediaAvailable, mediaSubmitted: 0, mediaNotice: '附件无法从当前会话提交。' };
    if (!opc || !trustedDelivery(owner, context)) return unavailable;
    let mediaSubmitted = 0;

    function check() {
      signal?.throwIfAborted();
      assertCurrent();
    }

    async function stage(item) {
      let phase = 'verify';
      try {
        check();
        const url = new URL(item.url);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid media URL');
        phase = 'download';
        const { buffer, contentType } = await opc.readMedia({
          url: item.url, requireHttps: url.protocol === 'https:',
          beforeRequest: check, requestInit: { signal },
        });
        phase = 'validate';
        const extension = mediaExtension(item, contentType, buffer);
        if (!extension) throw new Error('OPC media is empty or invalid');
        check();
        phase = 'save';
        const workspace = nativeSessionWorkspace(current(context), stateDirectory, owner.storageKey);
        const path = join(workspace, 'opc-' + randomUUID() + extension);
        await writeFile(path, buffer, { flag: 'wx', mode: 0o600 });
        return path;
      } catch {
        // A downloader error may include signed links in its message, stack, code or stderr.
        logException(report, 'opc-media', 'OPC media failed during ' + phase);
      }
    }

    try {
      check();
      const workspace = nativeSessionWorkspace(current(context), stateDirectory, owner.storageKey);
      if (!hasWorkspace(await sessionEntry(owner.sessionKey), workspace)) return unavailable;
      check();
      let unreadable = 0;
      let unconfirmed = 0;
      // Keep downloads moving while WeChat sends each original in provider order.
      const staged = media.map(() => Promise.withResolvers());
      let next = 0;
      let finished = false;
      const downloads = Array.from({ length: Math.min(downloadConcurrency, media.length) }, async () => {
        while (!finished && next < media.length) {
          const index = next++;
          staged[index].resolve(await stage(media[index]));
        }
      });
      try {
        for (const entry of staged) {
          const mediaUrl = await entry.promise;
          check();
          if (!mediaUrl) { unreadable++; continue; }
          try {
            await context.delivery.send({ mediaUrl });
            mediaSubmitted++;
          } catch (error) {
            check();
            logException(report, 'opc-delivery', error);
            unconfirmed++;
          }
        }
      } finally {
        finished = true;
        await Promise.all(downloads);
      }
      const notices = [
        unreadable ? '有 ' + unreadable + ' 个附件暂时无法读取，可以稍后再试。' : '',
        unconfirmed ? '有 ' + unconfirmed + ' 个附件的微信发送未能确认。' : '',
      ].filter(Boolean).join('\n');
      return { mediaAvailable, mediaSubmitted, ...(notices && { mediaNotice: notices }) };
    } catch (error) {
      check();
      logException(report, 'opc-delivery', error);
      return { mediaAvailable, mediaSubmitted, mediaNotice: '附件提交未完成，请先核对微信收件。' };
    }
  }

  async function attachWorkspace(owner, config) {
    const { sessionKey, storageKey } = owner;
    const entry = await sessionEntry(sessionKey);
    if (!entry?.sessionId) throw new Error('Missing native WeChat session');
    const workspace = nativeSessionWorkspace(config, stateDirectory, storageKey, true);
    if (!hasWorkspace(entry, workspace)) {
      const updated = await session.prepareSessionEntryPatch({
        agentId: 'mask', sessionKey, preserveActivity: true, requireWriteSuccess: true,
        prepare(live) {
          const fresh = pairedIdentity(owner.accountId, owner.fromUserId, sessionKey, config);
          if (live.sessionId !== entry.sessionId || fresh.storageKey !== storageKey || fresh.savedAt !== owner.savedAt) {
            throw new Error('Native session changed');
          }
          return {
            spawnedCwd: workspace,
            sessionRoot: workspace,
            permissionMode: workspaceModes.has(live.permissionMode) ? live.permissionMode : 'workspace',
          };
        },
      });
      if (!hasWorkspace(updated, workspace)) throw new Error('Native WeChat workspace was not saved');
    }
    return entry.sessionId;
  }

  async function restoreWorkspace(accountId, sender, savedAt) {
    const config = current();
    const owner = pairedIdentity(accountId, sender, undefined, config);
    if (owner.savedAt === savedAt && owner.storageKey !== owner.sessionKey) await attachWorkspace(owner, config);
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
      const sessionId = await attachWorkspace(owner, context.cfg);
      if (event.sendPolicy === 'allow') {
        inbox.remember(owner, sessionId, source);
        if (workbench && !event.isTailDispatch) {
          const { storageKey, ...routeOwner } = owner;
          try { recordWechatInput(workbench, routeOwner, source); }
          catch { logException(report, 'workbench-message', 'Could not record WeChat input'); }
        }
      }
      // Let OpenClaw hand the original turn to Mask for intent and capability selection.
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
        .update(JSON.stringify([identity.sessionKey, identity.savedAt, identity.storageKey, content ?? '', files])).digest('hex');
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
        const workspace = nativeSessionWorkspace(config, stateDirectory, identity.storageKey);
        if (!hasWorkspace(await sessionEntry(identity.sessionKey), workspace)) return cancel;
        for (const value of media) {
          if (typeof value !== 'string') return cancel;
          const path = value.startsWith('file://') ? fileURLToPath(value) : value;
          ownedAttachment(stateDirectory, undefined, path, workspace);
        }
      }
      const proof = readNativeProof(stateDirectory, identity);
      const secrets = [config.gateway?.auth?.token, process.env.XMY_MASK_COMPANY_SERVICE_KEY,
        opc && readColumbusToken(stateDirectory), opc?.currentToken?.(), proof.token, proof.contextToken]
        .filter(value => typeof value === 'string' && value);
      const safe = guardText(event.content, row => report?.({
        ...row, diagnostic: redactDiagnostic(row.diagnostic, secrets),
      }), 'stock-native-send', secrets);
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

  return { reply, restoreWorkspace, memoryOwner, officeTools, deliverOpcMedia, normalizeReplyMedia, sending, sent: reminders.sent };
}
