import { randomUUID } from 'node:crypto';
import { logException } from './output.mjs';

const channel = 'openclaw-weixin';
const prefix = 'mask-batch-';
const scope = (o, id) => JSON.stringify([o.sessionKey, id, o.accountId, o.fromUserId, o.savedAt, o.storageKey]);

// Tencent waits for dispatch to settle before polling again. Never keep its
// dispatcher, adoption handle or abort signal past that point. The SDK owns
// the quiet window and serializes fresh dispatches for the same conversation.
export function createWechatIntake({ runtime, send, report }) {
  if (!runtime?.debounce?.createInboundDebouncer || !runtime.reply?.dispatchReplyWithBufferedBlockDispatcher || !send) return;
  const open = new Map();
  const admitted = new Map();
  const queue = runtime.debounce.createInboundDebouncer({
    debounceMs: 900, maxWaitMs: 4500,
    buildKey: item => item.owner.sessionKey,
    canAppend: (item, pending) => pending[0].lane === item.lane,
    onFlush: (items, createFlush) => createFlush({ dispatch: () => flush(items) }),
    onError: () => logException(report, 'wechat-intake', 'WeChat batch dispatch failed'),
  });

  function joining(owner, sessionId) {
    return open.get(owner.sessionKey)?.scope === scope(owner, sessionId);
  }

  function stopped({ sessions }) {
    for (const { agentId, sessionKey } of sessions ?? []) {
      if (agentId !== 'mask' || !open.has(sessionKey)) continue;
      queue.cancelKey(sessionKey);
      open.get(sessionKey).controller.abort();
      open.delete(sessionKey);
    }
  }

  // A native dispatch re-enters reply_dispatch. Only an in-flight batch from
  // this instance may do so, once, with its original verified recipient.
  function claim(source, owner, sessionId) {
    if (typeof source.MessageSid !== 'string' || !source.MessageSid.startsWith(prefix)) return false;
    const expected = admitted.get(source.MessageSid);
    if (expected !== scope(owner, sessionId)) throw Error('Stale WeChat batch');
    admitted.delete(source.MessageSid);
    return true;
  }

  async function accept(item) {
    const { owner, sessionId, uploads } = item;
    const key = owner.sessionKey;
    let lane = open.get(key);
    if (!joining(owner, sessionId)) {
      if (uploads.waiting) return;
      lane = { scope: scope(owner, sessionId), queued: 0, controller: new AbortController() };
      open.set(key, lane);
    }
    lane.queued++;
    await queue.enqueue({ ...item, lane });
  }

  async function flush(items) {
    const { owner, lane, verify, attach, begin } = items[0];
    const { sessionKey: key, accountId, fromUserId: to } = owner;
    const signal = lane.controller.signal;
    lane.queued -= items.length;
    // Several quiet windows may already be waiting behind one slow model
    // call. Fold them before starting any more inference or tool calls.
    if (lane.queued) {
      (lane.backlog ??= []).push(...items);
      return;
    }
    if (lane.backlog) {
      items = lane.backlog.concat(items);
      delete lane.backlog;
    }
    const sid = prefix + randomUUID();
    const runId = randomUUID();
    const finish = () => {
      if (!lane.queued && open.get(key) === lane) open.delete(key);
    };
    let visible = false, dispatched = false;
    const superseded = (payload, info) => !visible && lane.queued && info.kind === 'final' &&
      payload.text && !payload.isError && !payload.mediaUrl && !payload.mediaUrls?.length;
    try {
      signal.throwIfAborted();
      const text = items.filter(i => !i.uploads.waiting).map(i => i.source.agentText ?? i.source.Body).join('\n');
      const source = items.at(-1).source;
      const ctx = {
        Provider: channel, OriginatingChannel: channel, ChatType: 'direct',
        AccountId: accountId, From: to, To: to, OriginatingTo: to, SessionKey: key,
        Timestamp: source.Timestamp, MessageSid: sid, MessageSidFull: source.MessageSidFull,
        // Real messages already passed through the provider's inbound hooks.
        Body: text || lane.previous?.text || source.Body,
        CommandInterpretationSuppressed: true, SuppressMessageReceivedHooks: true,
      };
      if (lane.previous) {
        if (text) {
          ctx.ReplyToBody = lane.previous.text;
          ctx.ReplyToIsQuote = true;
        }
        ctx.ChannelPromptContext = ['上一轮回复尚未发出，主理人又有补充。结合前面的需求、已有结果和本次补充一次答完。不要重复派单或重发已交付的文件。'];
      }
      const batch = [...(lane.previous?.batch ?? []), ...items.flatMap(i => i.uploads.batch)];
      if (batch.length) await attach(ctx, batch, signal);
      const { cfg } = await verify();
      signal.throwIfAborted();
      begin?.(Boolean(lane.previous));
      lane.previous = { text: [lane.previous?.text, text].filter(Boolean).join('\n'), batch };
      admitted.set(sid, lane.scope);
      dispatched = true;
      await runtime.reply.dispatchReplyWithBufferedBlockDispatcher({
        ctx, cfg, replyOptions: { runId, abortSignal: signal, disableBlockStreaming: true },
        dispatcherOptions: {
          async beforeDeliver(payload, info) {
            await verify();
            signal.throwIfAborted();
            // Only withhold a still-private text draft. Never replay a tool
            // invocation, a dispatched file or a failed/ambiguous send.
            return superseded(payload, info) ? null : payload;
          },
          async deliver(payload, info) {
            const live = await verify();
            signal.throwIfAborted();
            if (superseded(payload, info)) return;
            visible = true;
            lane.previous = undefined;
            finish();
            const result = await send({
              cfg: live.cfg, channel, accountId, to, runId, payloads: [payload], signal, skipQueue: true,
              session: { key, agentId: 'mask', conversationType: 'direct',
                requesterAccountId: accountId, requesterSenderId: to },
            });
            if (result.status !== 'sent') throw Error('Unconfirmed WeChat delivery');
          },
          onError: () => {
            if (!signal.aborted) logException(report, 'wechat-intake', 'WeChat delivery failed');
          },
        },
      });
    } catch {
      if (!signal.aborted) logException(report, 'wechat-intake', visible ? 'Unconfirmed WeChat delivery' :
        dispatched ? 'WeChat batch dispatch failed' : 'WeChat batch preparation failed');
    } finally {
      admitted.delete(sid);
      finish();
    }
  }

  return { joining, accept, claim, stopped, drain: queue.drain };
}
