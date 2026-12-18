import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consumeSharedReminderPermit, hasSharedReminderPermit } from '../proactive.mjs';
import { guardReplyPayload, guardText, ownedAttachment, userFailure } from './output.mjs';
import { sameWechatBinding, sharedWechatManagesAccount } from './shared-identities.mjs';

const channel = 'openclaw-weixin';
const mediaFields = ['path', 'url', 'mediaUrl', 'filePath'];
const rejected = { cancel: true };

function ordinaryJson(path) {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || relative(path, realpathSync(path))) {
    throw new Error('Unverified native WeChat state');
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function readNativeProof(state, identity) {
  if (typeof identity?.accountId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,159}$/u.test(identity.accountId)) {
    throw new Error('Invalid WeChat account');
  }
  const native = join(state, channel);
  const accounts = join(native, 'accounts');
  if ([native, accounts].some(path => !lstatSync(path).isDirectory() || relative(path, realpathSync(path)))) {
    throw new Error('Unverified native WeChat state');
  }
  const listed = ordinaryJson(join(native, 'accounts.json'));
  const { accountId } = identity;
  if (!Array.isArray(listed) || listed.filter(id => id === accountId).length !== 1) {
    throw new Error('Unverified native WeChat account');
  }
  return accountProof(accounts, accountId, identity.fromUserId);
}

function accountProof(accounts, accountId, sender) {
  const account = ordinaryJson(join(accounts, accountId + '.json'));
  const fromUserId = sender ?? account?.userId;
  if (account?.userId !== fromUserId) throw new Error('Mismatched native sender');
  const contexts = ordinaryJson(join(accounts, accountId + '.context-tokens.json'));
  const contextToken = contexts && Object.hasOwn(contexts, fromUserId) ? contexts[fromUserId] : undefined;
  if (typeof fromUserId !== 'string' || !fromUserId || typeof account.token !== 'string' || !account.token.trim() ||
      typeof contextToken !== 'string' || !contextToken.trim()) {
    throw new Error('Unverified native WeChat recipient');
  }
  return { token: account.token, contextToken, fromUserId, savedAt: account.savedAt };
}

// Called once on first association, after readNativeProof verified the current
// account. A retired credential proves historical ownership, never authority to send.
export function retiredAccount(state, owner, unlinked) {
  const dir = join(state, channel);
  const listed = new Set(ordinaryJson(join(dir, 'accounts.json')));
  const accounts = join(dir, 'accounts');
  let prior;
  for (const file of readdirSync(accounts)) {
    const id = /^([a-z0-9][a-z0-9._-]{0,159})\.json$/u.exec(file)?.[1];
    if (!id || listed.has(id) || /\.(?:sync|context-tokens)$/u.test(id) || !unlinked(id)) continue;
    try {
      const old = accountProof(accounts, id, owner.fromUserId);
      if (!(Date.parse(old.savedAt) < Date.parse(owner.savedAt))) continue;
    } catch { continue; }
    if (prior) return;
    prior = id;
  }
  return prior;
}

function array(value) {
  if (!Array.isArray(value)) throw new Error('Invalid WeChat media metadata');
  return value;
}

function mediaPath(state, identity, value, convertFileUrl = false) {
  if (typeof value !== 'string') throw new Error('Invalid WeChat attachment path');
  const path = convertFileUrl && value.startsWith('file://') ? fileURLToPath(value) : value;
  if (!isAbsolute(path) || path.includes('://')) throw new Error('Expected an absolute owned WeChat attachment');
  return ownedAttachment(state, identity, path);
}

function prepareMedia(state, identity, payload) {
  const normalize = value => mediaPath(state, identity, value, true);
  if (payload.mediaUrl !== undefined) payload.mediaUrl = normalize(payload.mediaUrl);
  if (payload.mediaUrls !== undefined) payload.mediaUrls = array(payload.mediaUrls).map(normalize);
  if (payload.attachments !== undefined) payload.attachments = array(payload.attachments).map(attachment => {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
      throw new Error('Invalid WeChat attachment metadata');
    }
    const result = { ...attachment };
    for (const field of mediaFields) {
      if (Object.hasOwn(attachment, field)) result[field] = normalize(attachment[field]);
    }
    return result;
  });
  return payload;
}

export function createOfficialWechatOutput({ stateDirectory, current, resolve, activeTurn, report }) {
  const state = realpathSync(stateDirectory);

  function note(source, code) {
    try { report?.({ source, code, diagnostic: 'Official WeChat delivery policy' }); } catch { /* Cancellation still applies. */ }
  }

  function protectedValues(config, proof = {}) {
    return [config?.gateway?.auth?.token, process.env.XMY_MASK_COMPANY_SERVICE_KEY, proof.token, proof.contextToken]
      .filter(value => typeof value === 'string' && value.length >= 12);
  }

  function checkText(text, source, values) {
    return guardText(text, row => note(source, row.code), source, values);
  }

  function prepare(payload, identity) {
    if (!payload || payload.isReasoning || payload.isCommentary) return null;
    let config;
    try {
      config = current();
      if (!identity || !sharedWechatManagesAccount(config, identity.accountId) ||
          !sameWechatBinding(identity, resolve(config, identity))) return null;
    } catch {
      note('official-reply', 'REPLY_DENIED');
      return null;
    }
    try {
      const values = protectedValues(config);
      const safe = guardReplyPayload(payload, {}, {
        report: row => note('official-reply', row.code), protectedValues: values,
      });
      const result = { ...safe };
      if (safe.fallbackText) {
        result.fallbackText = { ...safe.fallbackText,
          text: checkText(safe.fallbackText.text, 'official-reply', values).content };
      }
      if (typeof safe.spokenText === 'string') result.spokenText = checkText(safe.spokenText, 'official-reply', values).content;
      return prepareMedia(state, identity, result);
    } catch {
      note('official-reply', 'ATTACHMENT_DENIED');
      return { text: userFailure({ phase: 'artifact' }) };
    }
  }

  function sending(event, context) {
    if (context?.channelId !== channel) return undefined;
    try {
      const config = current();
      const { accountId, conversationId, sessionKey } = context;
      const turn = activeTurn();
      if (!sharedWechatManagesAccount(config, accountId)) return turn ? rejected : undefined;
      if (typeof event?.to !== 'string' || !event.to ||
          (conversationId !== undefined && conversationId !== event.to) ||
          (event.metadata?.accountId !== undefined && event.metadata.accountId !== accountId)) return rejected;
      const identity = resolve(config, { accountId, fromUserId: event.to, sessionKey });
      if (!identity || identity.accountId !== accountId || identity.fromUserId !== event.to ||
          (sessionKey !== undefined && identity.sessionKey !== sessionKey)) return rejected;
      const proof = readNativeProof(state, identity);
      const paths = event.metadata?.mediaUrls === undefined ? [] : array(event.metadata.mediaUrls);
      if (turn) {
        if (!sameWechatBinding(turn.identity, identity)) return rejected;
        const key = createHash('sha256').update(identity.principalId, 'utf8').digest('hex');
        const workspace = join(state, 'xmy-native-workspaces', key);
        if (turn.workspace !== workspace) return rejected;
        for (const path of paths) mediaPath(state, identity, path);
      } else {
        if (paths.length) return rejected;
        const permit = { binding: identity, contextToken: proof.contextToken, message: event.content };
        // Core preflight provides the conversation. Tencent's final send hook only
        // supplies channel and account, and is where the one-shot permit is consumed.
        const allowed = conversationId === undefined ? consumeSharedReminderPermit : hasSharedReminderPermit;
        if (!allowed(state, permit)) return rejected;
      }
      const safe = checkText(event.content, 'official-send', protectedValues(config, proof));
      return safe.replaced ? { content: safe.content } : undefined;
    } catch {
      note('official-send', 'DELIVERY_DENIED');
      return rejected;
    }
  }

  function sent(event, context) {
    if (context?.channelId !== channel || event?.success !== false) return;
    try {
      if (sharedWechatManagesAccount(current(), context.accountId)) note('official-sent', 'DELIVERY_FAILED');
    } catch { /* Observation never changes delivery. */ }
  }

  return { prepare, sending, sent };
}
