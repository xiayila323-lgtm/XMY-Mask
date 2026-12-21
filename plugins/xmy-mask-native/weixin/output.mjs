import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { sharedWechatEnabled } from './experience.mjs';
import { sameWechatBinding, sharedWechatManagesAccount } from './shared-identities.mjs';

const sensitiveAssignment = /((?:\b(?:access[_-]?token|bot[_-]?token|context[_-]?token|gateway[_-]?token|api[_-]?key|client[_-]?secret|password|secret|authorization)\b["']?|[?&#](?:(?:id[_-]?|refresh[_-]?)?token|auth[_-]?key|sign?|(?:(?:x-(?:amz|oss|goog|cos)|q)-)?signature))\s*[:=]\s*)(?:["'][^"'\r\n]*["']|Bearer\s+\S+|[^\s,;}]+)/giu;
const secrets = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[A-Za-z0-9_-]{16,}|\bhttps?:\/\/[^\s/?#@]+@/giu;
// Match a drive letter at a word boundary, never the "s:/" in https://.
const internalPath = /(?:\b(?:[a-z]|file):[\\/]|\\\\[^\\/\s]+[\\/]|(?:^|[ "'=(])\/(?:Users|home|root|var|private|mnt|opt|tmp|etc|srv)(?:\/|$)|(?:\.openclaw|AppData|node_modules)[\\/])/imu;
const diagnostic = /(?:\b(?:EPERM|EACCES|ENOENT|EBUSY|ETIMEDOUT|ECONNRESET|ECONNREFUSED|SQLITE_(?:BUSY|LOCKED|ERROR))\b|\b(?:[A-Z]\w*Error|Error|Exception|Traceback)(?::|\s+\[ERR_[A-Z_]+\]|\s*\(most recent call last\))|\bnode:(?:internal|fs|module|path)(?:[/:]|\b)|^\s*Node\.js\s+v\d+(?:\.\d+)+\s*$|^\s*at\s+[^\r\n]+(?:\(|:\d+|\[eval\])|\b(?:stderr|stdout|exitCode|syscall|errno)\b\s*[:=]|\bcommand exited with code\b|\bwas auto-disabled\b|^\s*(?:⚠️?\s*)?消息发送失败\s*:)/imu;
// Markdown headings and dollar prices share prefixes with terminal prompts.
const prompt = /(?:^|[\r\n>])[ \t]*(?:[Pp][Ss][ \t]+[^\r\n]+>|\$[ \t]+[^\s\d]|#[ \t]+(?:[~./]\S+|(?:sudo|pwd|ls|cd|cat|echo|env|whoami|hostname|uname|id|wget|rm|mv|cp|chmod|chown|systemctl)(?:[ \t]|$)|[a-z][\w.-]*[ \t]+(?:--?[a-zA-Z]|[.~]?\/\S|\$[a-zA-Z_])))/mu;
const command = /(?:^|[\r\n>])[ \t]*(?:#[ \t]+)?(?:sudo[ \t]+)?(?:openclaw|powershell(?:\.exe)?|pwsh|cmd(?:\.exe)?|node(?:\.exe)?|npm|npx|git|curl|bash|pip3?|python3?)(?=[ \t]*$|[ \t]+(?:[\w./\\"'~$-]|\S+\.(?:py|ps1|sh|m?js)\b))|\bopenclaw\s+(?:automations|cron|gateway|config|plugins|channels)\s+\S+|\b(?:Remove-Item|Set-ExecutionPolicy|Invoke-Expression|Start-Process)\s+|[\x60]{3,}\s*(?:terminal|shell|bash|sh|console|cmd|powershell|ps1|zsh)\b/imu;
const diagnosticFile = /(?:\.(?:log|jsonl|env|key|pem|pfx|sqlite(?:3)?|db|dump|stacktrace)$|(?:^|[._-])(?:auth|credentials|secrets?|tokens?|openclaw)(?:[._-]|$))/iu;
const transient = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'SQLITE_BUSY', 'SQLITE_LOCKED']);
const protectedNotice = '这段结果还需整理。可以先在聊天里看能直接使用的内容。';
const accountPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,159}$/u;
const wechatRemoteMediaSubdir = 'outbound/weixin';
const replyOrigin = new AsyncLocalStorage();
const attachmentIdentity = new AsyncLocalStorage();
const reminderOrigin = new AsyncLocalStorage();

export function redactDiagnostic(value, protectedValues = []) {
  let text = String(value);
  for (const value of protectedValues) text = text.replaceAll(value, '[已隐藏]');
  return text.replace(sensitiveAssignment, '$1[已隐藏]').replace(secrets, '[已隐藏]');
}

export function privateReporter(directory, protectedValues = []) {
  return row => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(join(directory, 'mask-exceptions.jsonl'), JSON.stringify({
      at: new Date().toISOString(), source: row.source, code: row.code,
      diagnostic: redactDiagnostic(row.diagnostic, protectedValues),
    }) + '\n', { encoding: 'utf8', mode: 0o600 });
  };
}

function record(report, row) {
  try { report?.(row); } catch { /* The protected output still applies when logging is unavailable. */ }
}

export function logException(report, source, error) {
  const diagnostic = [error?.stack ?? String(error), error?.stderr, error?.stdout].filter(Boolean).join('\n');
  record(report, { source, code: error?.code ?? 'FAILED', diagnostic });
}

function runtimeReporter(env) {
  if (typeof env.OPENCLAW_STATE_DIR !== 'string' || !isAbsolute(env.OPENCLAW_STATE_DIR)) return undefined;
  return privateReporter(join(env.OPENCLAW_STATE_DIR, 'private-output'));
}

export function userFailure({ phase, code, artifactVerified = false }) {
  if (code === 'EXPIRED_CONTEXT') return '这次提醒暂时没能送达。你可以在这个对话里发一句话，再接着处理。';
  if (phase === 'delivery') return (artifactVerified ? '成果已经准备好。' : '') +
    '微信送达暂时没能确认。你可以在这条对话里问我进展。';
  if (phase === 'artifact') {
    return '这次没能保存成果。可以改到工作区再试，也可以先把能用的内容发在这里。';
  }
  if (['EPERM', 'EACCES'].includes(code)) return '这一步遇到权限限制。可以先用已有资料继续，或者换一种处理方式。';
  return '这项操作暂时没完成。可以先把已经拿到的部分整理出来，或换一种方式继续。';
}

function classify(text, protectedValues) {
  const scan = text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]|\u001B\[[0-?]*[ -/]*[@-~]/gu, '');
  const code = scan.match(/\b(?:EPERM|EACCES|ENOENT|EBUSY|ETIMEDOUT|ECONNREFUSED|ECONNRESET|SQLITE_BUSY)\b/iu)?.[0]?.toUpperCase();
  if (diagnostic.test(scan)) {
    const phase = /^\s*(?:⚠️?\s*)?消息发送失败\s*:/u.test(scan) ? 'delivery' :
      /\b(?:writeFileSync|writeFile|writeSync)\b/u.test(scan) ? 'artifact' : 'execution';
    return { code: code ?? 'DIAGNOSTIC', notice: userFailure({ phase, code }) };
  }
  if (internalPath.test(scan) || prompt.test(scan) || command.test(scan) || redactDiagnostic(scan, protectedValues) !== scan) {
    return { code: 'PROTECTED_OUTPUT', notice: protectedNotice };
  }
  return undefined;
}

export function guardText(text, report, source = 'weixin', protectedValues = []) {
  if (typeof text !== 'string') return { content: '', replaced: false };
  const decision = classify(text, protectedValues);
  if (!decision) return { content: text, replaced: false };
  record(report, { diagnostic: text, code: decision.code, source });
  return { content: decision.notice, replaced: true };
}

export function guardReplyPayload(payload, env = process.env, { report = runtimeReporter(env), protectedValues = [] } = {}) {
  if (payload.isReasoning || payload.isCommentary) return null;
  const result = guardText(payload.text, report, 'reply', protectedValues);
  if (result.replaced) return { text: result.content };
  if (!payload.isError) return payload;
  logException(report, 'reply', payload.text ?? 'The runtime marked the reply as failed');
  return { text: userFailure({ phase: 'execution' }) };
}

export function providerFailureNotice(error, env = process.env) {
  logException(runtimeReporter(env), 'provider-delivery', error);
  return userFailure({ phase: 'delivery' });
}

export function wechatOutputHook(event, context, binding, report) {
  if (context?.channelId !== 'openclaw-weixin' || context.accountId !== binding?.accountId) return undefined;
  if (!binding.peerId || event?.to !== binding.peerId) return { cancel: true };
  try {
    const safe = guardText(event.content, report, 'message_sending');
    return safe.replaced ? { content: safe.content } : undefined;
  } catch {
    return { content: protectedNotice };
  }
}

export function guardWechatItems(items, report, protectedValues = []) {
  if (!Array.isArray(items) || !items.length) throw new Error('Mask output has no authorized message items');
  const safe = [];
  for (const item of items) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') {
      const result = guardText(item.text_item.text, report, 'provider-send', protectedValues);
      if (result.replaced) return [{ type: 1, text_item: { text: result.content } }];
      safe.push({ type: 1, text_item: { text: result.content } });
    } else if ([2, 3, 4, 5].includes(item?.type)) {
      const name = item.file_item?.file_name ?? item.file_item?.filename ?? '';
      if (typeof name !== 'string' || internalPath.test(name) || diagnosticFile.test(name) || redactDiagnostic(name, protectedValues) !== name) {
        record(report, { diagnostic: name, code: 'PROTECTED_ATTACHMENT', source: 'provider-send' });
        return [{ type: 1, text_item: { text: '这个文件包含运行记录。可以改发整理后的成果。' } }];
      }
      safe.push(item);
    } else {
      record(report, { diagnostic: JSON.stringify(item), code: 'INTERNAL_ITEM', source: 'provider-send' });
    }
  }
  if (safe.length) return safe;
  throw new Error('Mask output contained only internal provider items');
}

function readGuardedRuntime(env) {
  const directory = env.OPENCLAW_STATE_DIR;
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('Mask requires a verified outbound state');
  const state = realpathSync(directory);
  const activeConfig = env.getActiveOpenClawConfig?.();
  if (activeConfig) return { state, config: activeConfig };
  const configFile = env.OPENCLAW_CONFIG_PATH;
  if (typeof configFile !== 'string' || !isAbsolute(configFile) || dirname(realpathSync(configFile)) !== state) {
    throw new Error('Untrusted Mask configuration');
  }
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  return { state, config };
}

function readNativeAuthorization(state, { accountId, to, token }, singleAccount) {
  if (typeof accountId !== 'string' || !accountPattern.test(accountId) || typeof token !== 'string' || !token) {
    throw new Error('Mask refused an unverified WeChat authorization');
  }
  const folder = join(state, 'openclaw-weixin');
  const listed = JSON.parse(readFileSync(join(folder, 'accounts.json'), 'utf8'));
  if (!Array.isArray(listed) || (singleAccount && listed.length !== 1) ||
      listed.filter(value => value === accountId).length !== 1) {
    throw new Error('Mask refused an unverified WeChat authorization');
  }
  const native = JSON.parse(readFileSync(join(folder, 'accounts', accountId + '.json'), 'utf8'));
  if (native.userId !== to || native.token !== token) throw new Error('Mask refused an unverified WeChat authorization');
}

function ownerKey(identity) {
  return createHash('sha256').update(identity.principalId, 'utf8').digest('hex');
}

export async function stageWechatRemoteAttachment(url, saveMediaSource) {
  const origin = replyOrigin.getStore();
  if (!origin) throw new Error('Mask requires a verified WeChat attachment origin');
  if (!/^https?:\/\//u.test(url)) throw new Error('Expected an HTTP(S) WeChat attachment');
  const subdir = wechatRemoteMediaSubdir + '/' + ownerKey(origin.identity);
  const { path } = await saveMediaSource(url, undefined, subdir, 100 * 1024 * 1024);
  origin.remoteAttachments.set(path, lstatSync(path));
  return path;
}

function authorizeShared(runtime, { accountId, to, token, contextToken }, resolveIdentity, getContextToken) {
  const { state, config } = runtime;
  readNativeAuthorization(state, { accountId, to, token }, false);
  const identity = resolveIdentity?.(config, { accountId, fromUserId: to });
  if (!identity || typeof identity.principalId !== 'string' || !identity.principalId ||
      identity.accountId !== accountId || identity.fromUserId !== to) {
    throw new Error('Mask refused an unverified WeChat receiver');
  }
  const origin = replyOrigin.getStore()?.identity;
  if (origin && !sameWechatBinding(origin, identity)) throw new Error('Mask refused a different WeChat reply receiver');
  const current = getContextToken?.(accountId, to);
  if (typeof contextToken !== 'string' || !contextToken || contextToken !== current) {
    throw new Error('Mask could not confirm the current WeChat context');
  }
  return identity;
}

function requireSharedOrigin(identity, msg) {
  if (replyOrigin.getStore()) return;
  const reminder = reminderOrigin.getStore();
  const items = msg.item_list;
  const text = Array.isArray(items) && items.length === 1 && items[0]?.type === 1 ? items[0].text_item?.text : undefined;
  if (!reminder || reminder.used || !sameWechatBinding(reminder.identity, identity) ||
      reminder.contextToken !== msg.context_token || typeof text !== 'string' || !text) {
    throw new Error('Mask requires a verified WeChat send origin');
  }
  reminder.used = true;
}

export function runWithWechatReply(identity, processReply) {
  return replyOrigin.run({ identity, remoteAttachments: new Map() }, processReply);
}

export function managedWechatOutbound(config, accountId) {
  const managed = sharedWechatManagesAccount(config, accountId);
  if (!managed && (replyOrigin.getStore() || reminderOrigin.getStore())) {
    throw new Error('Mask cannot send a managed WeChat turn through a different account route');
  }
  return managed;
}

export function runWithVerifiedWechatReminder(params, send, env = process.env, resolveIdentity, getContextToken, consumePermit) {
  const runtime = readGuardedRuntime(env);
  if (!managedWechatOutbound(runtime.config, params.accountId) || replyOrigin.getStore()) return send();
  const identity = authorizeShared(runtime, params, resolveIdentity, getContextToken);
  if (typeof params.message !== 'string' || !params.message ||
      consumePermit?.(runtime.state, { binding: identity, contextToken: params.contextToken, message: params.message }) !== true) {
    throw new Error('Mask requires a verified WeChat send origin');
  }
  return reminderOrigin.run({ identity, contextToken: params.contextToken, used: false }, send);
}

export function ownedAttachment(state, identity, filePath, sessionWorkspace) {
  const owner = identity?.principalId ? ownerKey(identity) : undefined;
  const reject = () => new Error('Mask refused an unverified WeChat attachment');
  if (typeof filePath !== 'string' || !isAbsolute(filePath) || diagnosticFile.test(basename(filePath))) throw reject();
  const stagedRemote = replyOrigin.getStore()?.remoteAttachments.get(filePath);
  const roots = owner ? [
    join(state, 'xmy-principals', owner, 'files'),
    join(state, 'xmy-native-workspaces', owner),
  ] : [];
  if (sessionWorkspace && /^[a-f0-9]{64}$/u.test(relative(join(state, 'xmy-native-workspaces'), sessionWorkspace))) {
    roots.push(sessionWorkspace);
  }
  if (stagedRemote && owner) roots.push(join(state, 'media', wechatRemoteMediaSubdir, owner));
  const root = roots.find(candidate => {
    const suffix = relative(candidate, filePath);
    return suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
  });
  if (!root) throw reject();
  const suffix = relative(root, filePath);
  const segments = suffix.split(sep);
  if (segments.some(segment => segment.includes(':') || /[. ]$/u.test(segment))) throw reject();
  try {
    const canonical = realpathSync(filePath);
    if (relative(join(root, suffix), canonical) !== '') throw reject();
    let traversed = state;
    const directories = [...relative(state, root).split(sep), ...segments.slice(0, -1)];
    for (const part of directories) {
      traversed = join(traversed, part);
      if (!lstatSync(traversed).isDirectory()) throw reject();
    }
    const entry = lstatSync(join(traversed, segments.at(-1)));
    if (!entry.isFile() || entry.nlink !== 1) throw reject();
    if (stagedRemote && (entry.dev !== stagedRemote.dev || entry.ino !== stagedRemote.ino ||
        entry.size !== stagedRemote.size || entry.mtimeMs !== stagedRemote.mtimeMs)) throw reject();
    return canonical;
  } catch {
    throw reject();
  }
}

export function runWithWechatAttachment(params, sendAttachment, env = process.env, resolveIdentity, getContextToken) {
  const runtime = readGuardedRuntime(env);
  if (!managedWechatOutbound(runtime.config, params.opts?.accountId)) return sendAttachment(params.filePath);
  const identity = authorizeShared(runtime, {
    accountId: params.opts?.accountId, to: params.to, token: params.opts?.token, contextToken: params.opts?.contextToken,
  }, resolveIdentity, getContextToken);
  if (!replyOrigin.getStore()) throw new Error('Mask requires a verified WeChat attachment origin');
  const canonical = ownedAttachment(runtime.state, identity, params.filePath);
  return attachmentIdentity.run(identity, () => sendAttachment(canonical));
}

export function prepareWechatSend(params, env = process.env, resolveIdentity, getContextToken) {
  const runtime = readGuardedRuntime(env);
  const { state, config } = runtime;
  const managed = managedWechatOutbound(config, params.accountId);
  if (sharedWechatEnabled(config) && !managed) return { body: params.body, guarded: false };
  const msg = params.body?.msg;
  const agentIds = Object.keys(config.agents?.entries ?? {});
  if (!agentIds.includes('mask') || typeof msg?.to_user_id !== 'string' || !msg.to_user_id) {
    throw new Error('Mask refused an unverified WeChat receiver');
  }
  const contextToken = msg.context_token;
  if (managed) {
    const identity = authorizeShared(runtime, {
      accountId: params.accountId, to: msg.to_user_id, token: params.token, contextToken,
    }, resolveIdentity, getContextToken);
    requireSharedOrigin(identity, msg);
    if (msg.item_list?.some?.(item => [2, 3, 4, 5].includes(item?.type)) &&
        !sameWechatBinding(attachmentIdentity.getStore(), identity)) {
      throw new Error('Mask refused an unverified WeChat attachment');
    }
  } else {
    const binding = config.plugins?.entries?.['xmy-mask-native']?.config?.binding;
    if (agentIds.length !== 1 || !binding?.peerId || msg.to_user_id !== binding.peerId) {
      throw new Error('Mask refused an unverified WeChat receiver');
    }
    readNativeAuthorization(state, { accountId: binding.accountId, to: binding.peerId, token: params.token }, true);
  }
  if (typeof contextToken !== 'string' || !contextToken) {
    throw new Error('Mask could not confirm the current WeChat context');
  }
  const protectedValues = [params.token, contextToken, config.gateway?.auth?.token, env.XMY_MASK_COMPANY_SERVICE_KEY]
    .filter(value => typeof value === 'string' && value.length >= 12);
  const report = privateReporter(join(state, 'private-output'), protectedValues);
  const body = { ...params.body, msg: { ...msg, item_list: guardWechatItems(msg.item_list, report, protectedValues) } };
  return { body, guarded: true };
}

export function guardWechatRequest(params, env = process.env, resolveIdentity, getContextToken) {
  return prepareWechatSend(params, env, resolveIdentity, getContextToken).body;
}

export async function retryBeforeDelivery(work, { pause = wait, report } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      logException(report, 'execution', error);
      const sqliteLock = error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 0xff);
      if (attempt === 2 || !(sqliteLock || transient.has(error?.code))) throw error;
      await pause(120 * (attempt + 1));
    }
  }
}
