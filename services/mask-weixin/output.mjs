import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const sensitiveAssignment = /(\b(?:access[_-]?token|bot[_-]?token|context[_-]?token|gateway[_-]?token|api[_-]?key|client[_-]?secret|password|secret|authorization)\b["']?\s*[:=]\s*)(?:["'][^"'\r\n]*["']|Bearer\s+\S+|[^\s,;}]+)/giu;
const secrets = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[A-Za-z0-9_-]{16,}/gu;
const internalPath = /(?:[a-z]:[\\/]|\\\\[^\\/\s]+[\\/]|(?:^|[ "'=(])\/(?:Users|home|root|var|private|mnt|opt|tmp|etc|srv)(?:\/|$)|(?:\.openclaw|AppData|node_modules)[\\/])/imu;
const diagnostic = /(?:\b(?:EPERM|EACCES|ENOENT|EBUSY|ETIMEDOUT|ECONNRESET|ECONNREFUSED|SQLITE_(?:BUSY|LOCKED|ERROR))\b|\b(?:[A-Z]\w*Error|Error|Exception|Traceback)(?::|\s+\[ERR_[A-Z_]+\]|\s*\(most recent call last\))|\bnode:(?:internal|fs|module|path)(?:[/:]|\b)|^\s*Node\.js\s+v\d+(?:\.\d+)+\s*$|^\s*at\s+[^\r\n]+(?:\(|:\d+|\[eval\])|\b(?:stderr|stdout|exitCode|syscall|errno)\b\s*[:=]|\bcommand exited with code\b|\bwas auto-disabled\b|^\s*(?:⚠️?\s*)?消息发送失败\s*:)/imu;
const command = /(?:^|[\r\n>])\s*(?:PS\s+[^\r\n]+>|[$#]\s+|(?:sudo\s+)?(?:openclaw|powershell(?:\.exe)?|pwsh|cmd(?:\.exe)?|node(?:\.exe)?|npm|npx|git|curl|bash|pip3?|python3?)(?:\s|$))|\bopenclaw\s+(?:automations|cron|gateway|config|plugins|channels)\s+\S+|\b(?:Remove-Item|Set-ExecutionPolicy|Invoke-Expression|Start-Process)\s+|[\x60]{3,}\s*(?:terminal|shell|bash|sh|console|cmd|powershell|ps1|zsh)\b/imu;
const diagnosticFile = /(?:\.(?:log|jsonl|env|key|pem|pfx|sqlite(?:3)?|db|dump|stacktrace)$|(?:^|[._-])(?:auth|credentials|secrets?|tokens?|openclaw)(?:[._-]|$))/iu;
const transient = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'SQLITE_BUSY', 'SQLITE_LOCKED']);
const protectedNotice = '这段结果还需整理。可以先在聊天里看能直接使用的内容。';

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
  if (internalPath.test(scan) || command.test(scan) || redactDiagnostic(scan, protectedValues) !== scan) {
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

export function guardReplyPayload(payload, env = process.env) {
  if (payload.isReasoning || payload.isCommentary) return null;
  const report = runtimeReporter(env);
  const result = guardText(payload.text, report, 'reply');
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

export function guardWechatRequest(params, env = process.env) {
  const directory = env.OPENCLAW_STATE_DIR;
  const configFile = env.OPENCLAW_CONFIG_PATH;
  if (![directory, configFile].every(value => typeof value === 'string' && isAbsolute(value))) {
    throw new Error('Mask requires an isolated outbound state');
  }
  const state = realpathSync(directory);
  if (dirname(realpathSync(configFile)) !== state) throw new Error('Untrusted Mask configuration');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  const agentIds = Object.keys(config.agents?.entries ?? {});
  const binding = config.plugins?.entries?.['xmy-mask-native']?.config?.binding;
  const accountPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,159}$/u;
  const msg = params.body?.msg;
  if (agentIds.length !== 1 || agentIds[0] !== 'mask' ||
    typeof binding?.accountId !== 'string' || !accountPattern.test(binding.accountId) ||
    typeof binding.peerId !== 'string' || !binding.peerId || msg?.to_user_id !== binding.peerId) {
    throw new Error('Mask refused an unverified WeChat receiver');
  }
  const folder = join(state, 'openclaw-weixin');
  const listed = JSON.parse(readFileSync(join(folder, 'accounts.json'), 'utf8'));
  const native = JSON.parse(readFileSync(join(folder, 'accounts', binding.accountId + '.json'), 'utf8'));
  if (!Array.isArray(listed) || listed.length !== 1 || listed[0] !== binding.accountId ||
    native.userId !== binding.peerId || typeof native.token !== 'string' || !native.token || params.token !== native.token) {
    throw new Error('Mask refused an unverified WeChat authorization');
  }
  if (typeof msg.context_token !== 'string' || !msg.context_token) {
    throw new Error('Mask could not confirm the current WeChat context');
  }
  const protectedValues = [native.token, msg.context_token, config.gateway?.auth?.token, env.XMY_MASK_COMPANY_SERVICE_KEY]
    .filter(value => typeof value === 'string' && value.length >= 12);
  const report = privateReporter(join(state, 'private-output'), protectedValues);
  return { ...params.body, msg: { ...msg, item_list: guardWechatItems(msg.item_list, report, protectedValues) } };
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
