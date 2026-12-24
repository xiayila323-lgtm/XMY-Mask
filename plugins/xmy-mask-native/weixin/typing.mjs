import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readNativeProof } from './official-output.mjs';
import { logException } from './output.mjs';

async function loadTencent(stockPackage) {
  const load = file => import(pathToFileURL(join(stockPackage, 'dist/src', file)).href);
  const [typing, api, types, accounts, guard] = await Promise.all([
    load('messaging/typing.js'), load('api/api.js'), load('api/types.js'),
    load('auth/accounts.js'), load('api/session-guard.js'),
  ]);
  return {
    createTypingCallbacks: await typing.loadTypingCallbacksFactory(),
    getConfig: api.getConfig, sendTyping: api.sendTyping, status: types.TypingStatus,
    resolveAccount: accounts.resolveWeixinAccount, assertActive: guard.assertSessionActive,
  };
}

// Tencent has already closed the incoming dispatcher when the batch starts.
// One native typing lifecycle covers all drafts, never a silent upload.
export function createWechatTyping({ stockPackage, stateDirectory, report, load = loadTencent }) {
  if (!stockPackage) return;
  let sdk;
  return (owner, verify) => {
    let closed = false, callbacks;
    const { accountId, fromUserId, savedAt } = owner;
    const failed = () => logException(report, 'wechat-typing', 'WeChat typing indicator unavailable');
    async function start() {
      const wx = await (sdk ??= load(stockPackage).catch(error => {
        sdk = undefined;
        throw error;
      }));
      if (closed) return;
      const { cfg } = await verify();
      if (closed) return;
      const account = wx.resolveAccount(cfg, accountId);
      const { token, baseUrl } = account;
      if (!account.enabled || account.accountId !== accountId || !token) return;
      const proof = () => {
        wx.assertActive(accountId);
        const current = readNativeProof(stateDirectory, owner);
        if (current.savedAt !== savedAt || current.token !== token) throw Error('WeChat grant changed');
        return current;
      };
      const info = await wx.getConfig({
        baseUrl, token, ilinkUserId: fromUserId, contextToken: proof().contextToken, timeoutMs: 3000,
      });
      if (closed || info.ret !== 0 || !info.typing_ticket) return;
      const notify = status => {
        proof();
        return wx.sendTyping({ baseUrl, token, timeoutMs: 3000,
          body: { ilink_user_id: fromUserId, typing_ticket: info.typing_ticket, status } });
      };
      callbacks = wx.createTypingCallbacks({
        start: () => notify(wx.status.TYPING), stop: () => notify(wx.status.CANCEL),
        keepaliveIntervalMs: 5000, onStartError: failed, onStopError: failed,
      });
      await callbacks.onReplyStart();
    }
    // Typing is best effort. Neither fetching a ticket nor cancelling it can
    // block a reply. Never start after a fast completion or cancellation.
    start().catch(() => { if (!closed) failed(); });
    return {
      resume() {
        if (!closed && callbacks) callbacks.onReplyStart().catch(failed);
      },
      stop() {
        if (closed) return;
        closed = true;
        callbacks?.onCleanup();
      },
    };
  };
}
