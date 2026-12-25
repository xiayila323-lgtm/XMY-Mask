import { createHash, randomUUID } from 'node:crypto';
import { lstat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readColumbusToken } from '../columbus.mjs';
import { trustedDelivery } from '../personal-data.mjs';
import { createOfficeTool } from '../office/tool.mjs';
import { createOfficeInbox } from '../office/inbox.mjs';
import { nativeSessionWorkspace, publicWechatReply } from './managed-turn.mjs';
import { createOfficialWechatOutput, readNativeProof, retiredAccount } from './official-output.mjs';
import { guardText, logException, ownedAttachment, redactDiagnostic } from './output.mjs';
import { createWorkbenchReplies, recordWechatInput } from './workbench.mjs';
import { createWechatIntake, sendWechatPayload } from './intake.mjs';
import { createWechatTyping } from './typing.mjs';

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
  ['text/tab-separated-values', '.tsv'], ['audio/wav', '.wav'], ['audio/mp4', '.m4a'], ['video/webm', '.webm'],
  ['video/mp4', '.mp4'], ['audio/mpeg', '.mp3'], ['application/zip', '.zip'],
]);

function mediaExtension(item, contentType, buffer) {
  const type = contentType?.split(';')[0].trim().toLowerCase();
  // Expired links can serve login pages or JSON errors with HTTP 200 and a misleading file type.
  if (!buffer?.length || /^(?:text\/html|application\/xhtml\+xml|(?:text|application)\/(?:[^;]+\+)?json)$/u.test(type)) return;
  const start = Buffer.from(buffer.subarray(0, 512)).toString('utf8').trimStart();
  if (/^<(?:!doctype\s+html|html|head|body|form)\b/iu.test(start) ||
      /^\{\s*"(?:error|detail|code|message|status|ok)"\s*:/iu.test(start)) return;
  if (imageExtensions.has(type)) return imageExtensions.get(type);
  if (!type || type === 'application/octet-stream') {
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
    if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return '.png';
    if (/^GIF8[79]a/u.test(start)) return '.gif';
    if (start.startsWith('RIFF') && start.slice(8, 12) === 'WEBP') return '.webp';
  }
  if (item.image) return;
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

// Only a standalone request for the sender's own points. Leave other accounts,
// loyalty schemes, rules, arithmetic and combined tasks to normal conversation.
function asksForBalance(text) {
  if (typeof text !== 'string' || text.length > 100) return false;
  const query = text.replace(/\s+/gu, '').replace(/[呀啊呢吗啦了]?[？?。！!～~]*$/u, '')
    .replace(/^(?:请问|麻烦|请)?(?:帮我|给我|替我)?(?:查[询看]?|看看|看|告诉我)?(?:一下|下)?/u, '')
    .replace(/^(?:现在|目前|当前)?(?:我(?:的|账户里?)?)?(?:现在|目前|当前)?/u, '')
    .replace(/^(?:工作台(?:AI助理)?|Mask|OPC)的?/iu, '');
  return /^(?:(?:剩余|可用)?积分(?:余额)?|余额)(?:查询|(?:现在|目前|当前)?(?:是|为|还)?(?:剩下?|有)?多少(?:个?积分|分|点)?)?$/u.test(query) ||
    /^(?:还)?(?:剩下?|有|能用)?多少个?(?:可用)?积分$/u.test(query);
}

export function createOfficialWechatTurn({ stateDirectory, current, resolve, session, route, report, opc, workbench, pluginDir, vision, runtime, send, stockPackage, renderWechatText = text => text }) {
  const reminders = createOfficialWechatOutput({ stateDirectory, current, resolve, activeTurn: () => undefined, report });
  const approvedReplies = new Map();
  const replies = workbench?.assistantMessage && createWorkbenchReplies(workbench, renderWechatText);
  const inbox = createOfficeInbox(stateDirectory, pluginDir, vision);
  const intake = createWechatIntake({ runtime, send, report,
    checkQuota: workbench?.quota && checkQuota,
    deliverOriginals,
    prepareResult: ({ owner, sessionId, ...options }) =>
      opc.material(options, data => inbox.rememberResult(owner, sessionId, data)),
    startTyping: createWechatTyping({ stockPackage, stateDirectory, report }) });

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

  function workspaceAccess(owner, context, assertCurrent) {
    let sessionId = context.sessionId;
    return async (writing = false) => {
      const entry = await sessionEntry(owner.sessionKey);
      assertCurrent();
      const cfg = current(context);
      const root = nativeSessionWorkspace(cfg, stateDirectory, owner.storageKey);
      sessionId ??= entry?.sessionId;
      if (!sessionId || entry?.sessionId !== sessionId || !hasWorkspace(entry, root) ||
          (writing && entry.permissionMode === 'read-only')) {
        throw new Error('Current workspace unavailable');
      }
      return { root, sessionId, cfg };
    };
  }

  function officeTools(owner, context, assertCurrent) {
    const access = workspaceAccess(owner, context, assertCurrent);
    async function workspace() {
      const { root } = await access(true);
      if (!trustedDelivery(owner, context)) throw new Error('Unverified delivery');
      return root;
    }
    const writer = createOfficeTool({
      pluginDir, workspace,
      prepareImages: (ids, signal) => prepareImages(ids, owner, context, assertCurrent, signal),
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
    return [writer, inbox.reader(owner, access, (item, signal) =>
      stageOpc(item, access, () => { signal?.throwIfAborted(); assertCurrent(); }, signal),
      sessionId => intake?.turnFor(owner, sessionId, context.runId))];
  }

  function prepareImages(ids, owner, context, assertCurrent, signal, taskAccess) {
    const access = taskAccess ?? workspaceAccess(owner, context, assertCurrent);
    const stage = item => stageOpc(item, access, () => {
      signal?.throwIfAborted();
      if (!taskAccess) return assertCurrent();
      const fresh = pairedIdentity(owner.accountId, owner.fromUserId, owner.sessionKey);
      if (fresh.savedAt !== owner.savedAt || fresh.storageKey !== owner.storageKey) throw Error('WeChat grant changed');
    }, signal);
    return inbox.prepareImages(owner, access, stage, ids, signal);
  }

  async function rememberResult(result, owner, context, assertCurrent) {
    try {
      const { sessionId } = await workspaceAccess(owner, context, assertCurrent)();
      inbox.rememberResult(owner, sessionId, result);
    } catch {
      // The task already ran. A missing reference must not trigger a second dispatch.
      assertCurrent();
      logException(report, 'opc-reference', 'Could not index this result');
    }
  }

  // Reads and deliveries share the same verified original.
  async function stageOpc(item, access, check, signal) {
    let phase = 'verify';
    try {
      check();
      if (!item.local) {
        item.loading ??= (async () => {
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
          phase = 'save';
          const { root } = await access(true);
          check();
          const path = join(root, (item.viewOnly ? 'opc-view-' : 'opc-') + randomUUID() + extension);
          await writeFile(path, buffer, { flag: 'wx', mode: 0o600, signal });
          item.local = { path, stat: await lstat(path) };
          delete item.url;
        })().finally(() => { delete item.loading; });
        await item.loading;
      }
      check();
      const { root } = await access();
      const { path, stat } = item.local;
      ownedAttachment(stateDirectory, undefined, path, root);
      const currentStat = await lstat(path);
      if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => currentStat[key] !== stat[key])) return;
      return path;
    } catch {
      logException(report, 'opc-media', 'OPC media failed during ' + phase);
    }
  }

  async function deliverOpcMedia(media, owner, context, assertCurrent, signal) {
    if (!media.length) return {};
    if (!opc || !trustedDelivery(owner, context)) {
      return { mediaAvailable: media.length, mediaSubmitted: 0, mediaNotice: '附件无法从当前会话提交。' };
    }
    return deliverOriginals(media, workspaceAccess(owner, context, assertCurrent),
      payload => context.delivery.send(payload), signal, assertCurrent);
  }

  async function deliverOriginals(media, access, submit, signal, assertCurrent) {
    const mediaAvailable = media.length;
    let mediaSubmitted = 0;

    function check() {
      signal?.throwIfAborted();
      assertCurrent?.();
    }

    try {
      check();
      await access(true);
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
          staged[index].resolve(await stageOpc(media[index], access, check, signal));
        }
      });
      try {
        for (const entry of staged) {
          const mediaUrl = await entry.promise;
          check();
          if (!mediaUrl) { unreadable++; continue; }
          try {
            await submit({ mediaUrl });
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

  async function attachWorkspace(owner, config, entry) {
    const { sessionKey, storageKey } = owner;
    entry ??= await sessionEntry(sessionKey);
    if (!entry?.sessionId) throw new Error('Missing native WeChat session');
    const workspace = nativeSessionWorkspace(config, stateDirectory, storageKey, true);
    if (!hasWorkspace(entry, workspace)) {
      const updated = await session.prepareSessionEntryPatch({
        agentId: 'mask', sessionKey, preserveActivity: true, requireWriteSuccess: true,
        prepare(live) {
          const fresh = pairedIdentity(owner.accountId, owner.fromUserId, sessionKey, config);
          if (live.sessionId !== entry.sessionId || live.lifecycleRevision !== entry.lifecycleRevision ||
              fresh.storageKey !== storageKey || fresh.savedAt !== owner.savedAt) {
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

  // Verify both sides of the query. A grant may change while it is in flight.
  async function checkQuota(owner, verify, signal, question, ctx) {
    await verify();
    signal?.throwIfAborted();
    let result;
    try { result = await workbench.quota(owner, signal); }
    catch { /* Treat faults like an unavailable reply; never log the request. */ }
    const { cfg, sessionId } = await verify();
    signal?.throwIfAborted();
    const denial = result?.status === 'deny' ? result.message?.trim() || '积分已用完，充值后就能继续了。' : '';
    if ((result?.status === 'allow' || denial) && Number.isFinite(result.remainingPoints) && asksForBalance(question)) {
      const text = '你的工作台 AI 助理还剩 ' + result.remainingPoints + ' 积分。' + denial;
      // Register only after the quiet window settles. The normal Tencent receipt
      // confirms delivery before the workbench saves the reply without usage.
      return { cfg, text, track(runId) {
        replies?.begin(owner, sessionId, runId);
        replies?.capture(owner.sessionKey, sessionId, runId || randomUUID(), text, undefined, result.remainingPoints);
      } };
    }
    if (result?.status === 'allow') {
      const previous = ctx && replies?.lastBalance(owner, sessionId);
      if (previous !== undefined && Number.isFinite(result.remainingPoints)) {
        (ctx.ChannelPromptContext ??= []).push(
          '你上次在微信告知本人工作台 AI 助理可用 ' + previous + ' 积分，本轮回复前工作台返回 ' +
          result.remainingPoints + ' 积分。仅在相关追问时使用，未核实小程序、活动积分或差异原因。');
      }
      return;
    }
    if (denial) return { cfg, text: denial };
    if (result?.status === 'unlinked') return { cfg, text: '请先从工作台绑定微信，再继续使用。' };
    logException(report, 'workbench-quota', 'Could not verify workbench quota');
    return { cfg, text: '暂时查不到积分，请稍后再试。' };
  }

  async function balanceNotice({ accountId, fromUserId, savedAt }) {
    const owner = pairedIdentity(accountId, fromUserId);
    if (owner.savedAt !== savedAt) return;
    const { cfg } = await workspaceAccess(owner, {}, () => {
      const live = pairedIdentity(accountId, fromUserId, owner.sessionKey);
      if (live.savedAt !== savedAt || live.storageKey !== owner.storageKey) throw Error('WeChat grant changed');
    })();
    await sendWechatPayload(send, cfg, owner, { text: '这次回复后积分已用完，下次使用前请先充值。' });
  }

  // OpenClaw can clear both directory fields after reply_dispatch on idle
  // rollover. Restore only the same native session, never an unrelated path.
  async function resumeWorkspace(event, ctx) {
    if (!event.resumedFrom || event.resumedFrom !== event.sessionId || ctx.agentId !== 'mask') return;
    const key = ctx.sessionKey;
    const account = /^agent:mask:openclaw-weixin:([^:]+):direct:.+$/u.exec(key)?.[1];
    if (!account || event.sessionKey !== key) return;
    const entry = await sessionEntry(key);
    if (entry?.sessionId !== event.sessionId || entry.sessionRoot || entry.spawnedCwd) return;
    const cfg = current(ctx);
    await attachWorkspace(pairedIdentity(account, undefined, key, cfg), cfg, entry);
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
      if (event.sendPolicy === 'allow' && !event.isTailDispatch) {
        const { storageKey, ...routeOwner } = owner;
        if (intake?.claim(source, owner, sessionId)) return;
        const text = source.agentText ?? source.Body;
        // Leave commands, explicit quotes, transcribed audio and captioned
        // messages in their original native turn with all provider metadata.
        const ordinary = intake && !event.suppressUserDelivery && !event.shouldRouteToOriginating &&
          !event.toolsAllow && !event.images?.length && !event.suppressReplyLifecycle &&
          !source.ReplyToIsQuote && !source.Transcript && !event.inboundAudio;
        const uploads = inbox.remember(owner, sessionId, source, ordinary && intake.joining(owner, sessionId));
        const group = ordinary && (uploads.waiting || (!uploads.media.size && text?.trim() &&
          !text.trimStart().startsWith('/') && !runtime.commands?.isControlCommandMessage?.(text, context.cfg)));
        if (workbench?.userMessage) {
          try {
            recordWechatInput(workbench, routeOwner, source);
          }
          catch { logException(report, 'workbench-message', 'Could not record WeChat input'); }
        }
        const verify = workspaceAccess(owner, { sessionId, sessionKey: key }, () => {
          const fresh = pairedIdentity(owner.accountId, owner.fromUserId, key);
          if (fresh.savedAt !== owner.savedAt || fresh.storageKey !== storageKey) throw Error('WeChat owner changed');
        });
        if (group && (!uploads.waiting || uploads.batch)) {
          context.abortSignal?.throwIfAborted();
          await intake.accept({
            owner, sessionId, source, uploads, verify,
            // Core queued delivery and Tencent's receipt can both omit runId.
            // The SDK serializes these batches by session, including delivery.
            begin: continued => replies?.begin(routeOwner, sessionId, undefined, continued),
            attach: (ctx, batch, signal) => inbox.attachUploads(owner, sessionId, ctx, { batch, media: new Map() }, verify, signal),
          });
        }
        if (group || uploads.waiting) {
          context.recordProcessed?.('completed', { reason: uploads.waiting ? 'attachment_received' : 'wechat_buffered' });
          context.markIdle?.('message_completed');
          return stop();
        }
        if (workbench?.quota) {
          const question = !uploads.media.size && !event.images?.length && !event.suppressUserDelivery
            ? (source.ReplyToIsQuote ? source.CommandBody : text) : undefined;
          const notice = await checkQuota(owner, verify, context.abortSignal, question, event.suppressUserDelivery ? undefined : source);
          if (notice) {
            for (const item of uploads.batch) item.pending = true;
            notice.track?.(event.runId);
            const queuedFinal = context.dispatcher.sendFinalReply({ text: notice.text });
            context.recordProcessed?.('completed', { reason: 'wechat_quota' });
            context.markIdle?.('message_completed');
            return { ...stop(), queuedFinal };
          }
        }
        replies?.begin(routeOwner, sessionId, event.runId);
        if (uploads.batch.length) {
          await inbox.attachUploads(owner, sessionId, source, uploads, verify, context.abortSignal);
          context.abortSignal?.throwIfAborted();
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

  // Tencent 2.4.10 uses low-level dispatch, which can skip reply_payload_sending.
  function modelOutput(event, context) {
    if ((context.channel ?? context.messageProvider) !== channel || !context.sessionKey?.startsWith(prefix) ||
        (context.trigger && context.trigger !== 'user') || (context.agentId && context.agentId !== 'mask')) return;
    const failed = ['aborted', 'error', 'toolUse'].includes(event.lastAssistant?.stopReason);
    replies?.capture(context.sessionKey, event.sessionId, event.runId,
      failed ? undefined : publicWechatReply(event.assistantTexts?.at(-1)), event.usage);
  }

  function normalizeReplyMedia(event, context) {
    const sessionKey = event.sessionKey ?? context.sessionKey;
    if ((event.channel ?? context.channelId) !== channel || !sessionKey?.startsWith(prefix)) return;
    const payload = event.payload;
    if (event.kind === 'final' && event.usageState) {
      const text = payload.isReasoning || payload.isCommentary || payload.isError ? undefined : payload.text;
      replies?.capture(sessionKey, event.usageState.sessionId, event.runId ?? context.runId, publicWechatReply(text), event.usageState.usage);
    }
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
      const content = publicWechatReply(event.content);
      const safe = guardText(content, row => report?.({
        ...row, diagnostic: redactDiagnostic(row.diagnostic, secrets),
      }), 'stock-native-send', secrets);
      // Queued replies use the core delivery hook before Tencent calls this again
      // without a session key. Carry only the exact, rendered reply to its paired peer.
      const queued = preparedByCore && !directReply;
      let rendered = content;
      if (queued) {
        // OpenClaw sends one media item at a time and captions the first.
        // Tencent keeps that caption, but sendText filters Markdown.
        const body = safe.content ?? '';
        rendered = media.length ? body : await renderWechatText(body);
        const parts = media.length
          ? media.map((path, index) => permitId(index === 0 ? body : '', [path]))
          : [permitId(rendered, [])];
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
      if (replies && (directReply || queued) && !safe.replaced) {
        try { await replies.sending(identity, queued ? ctx.runId : event.metadata.runId, rendered, queued); }
        catch { logException(report, 'workbench-message', 'Could not match WeChat reply'); }
      }
      return safe.replaced || content !== event.content ? { content: safe.content } : undefined;
    } catch (error) {
      logException(report, 'stock-native-send', error);
      return cancel;
    }
  }

  function sent(event, context) {
    reminders.sent(event, context);
    if (context?.channelId !== channel) return;
    try { replies?.sent(event, context); }
    catch { logException(report, 'workbench-message', 'Could not record WeChat reply'); }
  }

  return { reply, intake, restoreWorkspace, resumeWorkspace, balanceNotice, memoryOwner, officeTools, prepareImages, rememberResult, deliverOpcMedia, modelOutput, normalizeReplyMedia, sending, sent };
}
