import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sourceModule = fileURLToPath(new URL('../services/mask-weixin/experience.mjs', import.meta.url));
const outputModule = fileURLToPath(new URL('../services/mask-weixin/output.mjs', import.meta.url));
const sharedIdentities = fileURLToPath(new URL('../services/mask-weixin/shared-identities.mjs', import.meta.url));
const managedTurn = fileURLToPath(new URL('../services/mask-weixin/managed-turn.mjs', import.meta.url));
const identityIndex = fileURLToPath(new URL('../plugins/xmy-mask-native/wechat-identities.mjs', import.meta.url));
const personalData = fileURLToPath(new URL('../plugins/xmy-mask-native/personal-data.mjs', import.meta.url));
const proactive = fileURLToPath(new URL('../plugins/xmy-mask-native/proactive.mjs', import.meta.url));
const packageName = '@tencent-weixin/openclaw-weixin';
const sharedResolverModule = `
import { buildAgentSessionKey, resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveConfigPath } from "openclaw/plugin-sdk/state-paths";
import { createSharedWechatResolver } from "./shared-identities.mjs";
import { resolveStateDir } from "./dist/src/storage/state-dir.js";

const stateDirectory = resolveStateDir();
const resolveIdentity = createSharedWechatResolver({ buildAgentSessionKey, resolveAgentRoute, stateDirectory });
const runtimeEnv = {
    OPENCLAW_STATE_DIR: stateDirectory,
    OPENCLAW_CONFIG_PATH: resolveConfigPath(process.env, stateDirectory),
    getActiveOpenClawConfig: getRuntimeConfigSnapshot,
    get XMY_MASK_COMPANY_SERVICE_KEY() { return process.env.XMY_MASK_COMPANY_SERVICE_KEY; },
};
export { resolveIdentity, runtimeEnv };
`;

function replaceOnce(content, original, next) {
  const first = content.indexOf(original);
  if (first < 0 || content.indexOf(original, first + original.length) >= 0) {
    throw new Error('Unrecognized source for the pinned Tencent adapter');
  }
  return content.slice(0, first) + next + content.slice(first + original.length);
}

function transform(file, operations) {
  return operations.reduce((content, [old, next]) => replaceOnce(content, old, next),
    readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
}

export function prepareMaskWeixin(source, destination, gatewayEntry) {
  if (![source, destination, gatewayEntry].every(isAbsolute) || existsSync(destination)) throw new Error('Choose a new isolated package directory');
  const relativeDestination = relative(source, destination);
  if (!relativeDestination || (!isAbsolute(relativeDestination) && !relativeDestination.startsWith('..'))) {
    throw new Error('Choose a destination outside the installed Tencent package');
  }
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  if (manifest.name !== packageName || manifest.version !== '2.4.10') throw new Error('This adapter supports Tencent WeChat 2.4.10');
  const native = createRequire(join(source, 'package.json'));
  const reply = 'dist/src/messaging/process-message.js';
  const send = 'dist/src/messaging/send.js';
  const media = 'dist/src/messaging/send-media.js';
  const upload = 'dist/src/cdn/upload.js';
  const monitor = 'dist/src/monitor/monitor.js';
  const api = 'dist/src/api/api.js';
  const channel = 'dist/src/channel.js';
  const edits = new Map([
    [reply, transform(join(source, reply), [
      ['import path from "node:path";',
        'import path from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { maskDirect, verifiedSharedWechatIngress } from "../../../experience.mjs";\nimport { sharedWechatManagesAccount } from "../../../shared-identities.mjs";\nimport { projectManagedMaskTurn } from "../../../managed-turn.mjs";\nimport { resolveIdentity, runtimeEnv } from "../../../shared-resolver.mjs";'],
      ['import { sendWeixinErrorNotice } from "./error-notice.js";',
        'import { sendWeixinErrorNotice } from "./error-notice.js";\nimport { guardReplyPayload, providerFailureNotice, runWithWechatReply, wechatReplyMediaDirectory } from "../../../mask-output.mjs";'],
      ['import { getActiveQuoteMediaSubdir, getQuoteStore } from "./quote-store.js";',
        'import { getActiveQuoteMediaSubdir, getQuoteStore, resolveQuoteMediaSubdir } from "./quote-store.js";'],
      ['export async function processOneMessage(full, deps) {',
        `export async function processOneMessage(full, deps) {
    const activeConfig = runtimeEnv.getActiveOpenClawConfig() ?? deps?.config;
    if (!sharedWechatManagesAccount(activeConfig, deps?.accountId)) return processVerifiedMessage(full, deps);
    const sharedIngress = verifiedSharedWechatIngress({
        config: activeConfig, routing: deps.channelRuntime?.routing, accountId: deps.accountId, full, resolveIdentity,
    });
    if (!sharedIngress) return;
    return runWithWechatReply(sharedIngress.identity, () => processVerifiedMessage(full, { ...deps, config: activeConfig }, sharedIngress));
}
async function processVerifiedMessage(full, deps, sharedIngress) {`],
      ['            mediaSubdir: getActiveQuoteMediaSubdir(deps.accountId),',
        '            mediaSubdir: sharedIngress ? resolveQuoteMediaSubdir(deps.accountId) : getActiveQuoteMediaSubdir(deps.accountId),'],
      ['    if (textBody.startsWith("/")) {',
        '    if (textBody.startsWith("/")) {\n        if (sharedIngress) setContextToken(deps.accountId, sharedIngress.identity.fromUserId, full.context_token);'],
      ['    const ctx = weixinMessageToMsgContext(full, deps.accountId, mediaOpts);',
        '    const ctx = weixinMessageToMsgContext(full, deps.accountId, mediaOpts);\n    if (sharedIngress) ctx.SenderId = sharedIngress.identity.fromUserId;'],
      ['    const route = deps.channelRuntime.routing.resolveAgentRoute({',
        '    const route = sharedIngress?.route ?? deps.channelRuntime.routing.resolveAgentRoute({'],
      ['            sessionKey: route.mainSessionKey,',
        '            sessionKey: sharedIngress ? route.sessionKey : route.mainSessionKey,'],
      ['    const inboundMessageId = getWeixinMessageId(full);',
        `    const inboundMessageId = getWeixinMessageId(full);
    if (sharedIngress && mainMediaItem && ctx.MediaPath) {
        try {
            const { saveInboundAttachment } = await import("../../../personal-data.mjs");
            saveInboundAttachment(runtimeEnv.OPENCLAW_STATE_DIR,
                { ...sharedIngress.identity, channelId: "openclaw-weixin" }, {
                    path: ctx.MediaPath, name: mainMediaItem.file_item?.file_name,
                    contentType: ctx.MediaType, sourceId: inboundMessageId,
                });
        } catch (error) {
            deps.errLog(error?.stack ?? String(error));
        }
    }`],
      ['    const contextToken = getContextTokenFromMsgContext(ctx);',
        '    const xmyMask = Boolean(sharedIngress) || (route.agentId === "mask" && maskDirect(deps.config, deps.accountId, full.from_user_id));\n    const contextToken = getContextTokenFromMsgContext(ctx);'],
      ['disableBlockStreaming: true,', 'disableBlockStreaming: !xmyMask,'],
      ['if (debug && contextToken) {', 'if (debug && contextToken && !xmyMask) {'],
      ['        deliver: async (payload) => {', '        deliver: async (payload) => {\n            if (xmyMask) {\n                if (deps.abortSignal?.aborted) return;\n                payload = guardReplyPayload(payload, runtimeEnv);\n                if (!payload) return;\n            }'],
      ['                            filePath = new URL(mediaUrl).pathname;',
        '                            filePath = sharedIngress ? fileURLToPath(mediaUrl) : new URL(mediaUrl).pathname;'],
      ['filePath = await downloadRemoteImageToTemp(mediaUrl, MEDIA_OUTBOUND_TEMP_DIR);',
        'filePath = await downloadRemoteImageToTemp(mediaUrl,\n                            sharedIngress ? wechatReplyMediaDirectory(runtimeEnv) : MEDIA_OUTBOUND_TEMP_DIR,\n                            Boolean(sharedIngress));'],
      ['    logger.debug(`dispatchReplyFromConfig: starting agentId=${route.agentId ?? "(none)"}`);\n    try {',
        `    logger.debug(\`dispatchReplyFromConfig: starting agentId=\${route.agentId ?? "(none)"}\`);
    try {
        const replyConfig = sharedIngress
            ? projectManagedMaskTurn(deps.config, sharedIngress.identity, runtimeEnv.OPENCLAW_STATE_DIR)
            : deps.config;
        const configOverride = replyConfig === deps.config ? {} : { configOverride: replyConfig };`],
      ['                ctx: finalized,\n                cfg: deps.config,\n                dispatcher,',
        `                ctx: finalized,
                cfg: replyConfig,
                ...configOverride,
                dispatcher,`],
      ['            if (errMsg.includes("remote media download failed") || errMsg.includes("fetch")) {',
        '            if (xmyMask) {\n                notice = providerFailureNotice(err, runtimeEnv);\n            }\n            else if (errMsg.includes("remote media download failed") || errMsg.includes("fetch")) {'],
    ])],
    [monitor, transform(join(source, monitor), [
      ['    const configManager = new WeixinConfigManager', '    const maskTurns = new Set();\n    const configManager = new WeixinConfigManager'],
      ['            for (const full of list) {', `            for (const full of list) {
                const activeConfig = runtimeEnv.getActiveOpenClawConfig() ?? config;
                const managedAccount = sharedWechatManagesAccount(activeConfig, accountId);
                if (managedAccount && !verifiedSharedWechatIngress({
                    config: activeConfig, routing: channelRuntime?.routing, accountId, full, resolveIdentity,
                })) continue;`],
      ['                await processOneMessage(full, {',
        '                await queueMaskTurn(maskTurns, !managedAccount && maskDirect(config, accountId, fromUserId), () => processOneMessage(full, {\n                    abortSignal,'],
      ['                    config,\n                    channelRuntime,',
        '                    config: managedAccount ? activeConfig : config,\n                    channelRuntime,'],
      ['                    errLog,\n                });', '                    errLog,\n                }), (error) => errLog(error?.stack ?? String(error)));'],
    ])],
    [send, transform(join(source, send), [
      ['            body: req,\n        });\n        const serverMessageId = response?.message_id;\n        await cacheOutboundMessage',
        '            body: req,\n            accountId: opts.accountId,\n        });\n        const serverMessageId = response?.message_id;\n        await cacheOutboundMessage'],
      ['            body: req,\n        });\n        const serverMessageId = response?.message_id;\n        const itemText',
        '            body: req,\n            accountId: opts.accountId,\n        });\n        const serverMessageId = response?.message_id;\n        const itemText'],
      ['                body: req,\n            });\n            lastServerMessageId = response?.message_id;',
        '                body: req,\n                accountId: opts.accountId,\n            });\n            lastServerMessageId = response?.message_id;'],
    ])],
    [media, transform(join(source, media), [
      ['    const { filePath, to, text, opts, cdnBaseUrl } = params;',
        `    return runWithWechatAttachment(params, filePath => sendOwnedMedia(params, filePath), runtimeEnv, resolveIdentity, getContextToken);
}
async function sendOwnedMedia(params, filePath) {
    const { to, text, opts, cdnBaseUrl } = params;`],
    ])],
    [upload, transform(join(source, upload), [
      ['export async function downloadRemoteImageToTemp(url, destDir) {',
        'export async function downloadRemoteImageToTemp(url, destDir, managed = false) {\n    if (managed) {\n        const { loadWebMediaRaw } = await import("openclaw/plugin-sdk/web-media");\n        const media = await loadWebMediaRaw(url, { maxBytes: 100 * 1024 * 1024 });\n        return saveRemoteMedia(media.buffer, media.contentType, url, destDir);\n    }'],
      ['    await fs.mkdir(destDir, { recursive: true });\n    const ext = getExtensionFromContentTypeOrUrl(res.headers.get("content-type"), url);',
        '    return saveRemoteMedia(buf, res.headers.get("content-type"), url, destDir);\n}\nasync function saveRemoteMedia(buf, contentType, url, destDir) {\n    await fs.mkdir(destDir, { recursive: true });\n    const ext = getExtensionFromContentTypeOrUrl(contentType, url);'],
    ])],
    [channel, transform(join(source, channel), [
      ['import path from "node:path";',
        'import path from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { managedWechatOutbound, runWithVerifiedWechatReminder, wechatReplyMediaDirectory } from "../../mask-output.mjs";\nimport { consumeSharedReminderPermit } from "../../proactive.mjs";\nimport { resolveIdentity, runtimeEnv } from "../../shared-resolver.mjs";'],
      ['    if (!params.contextToken) {\n        aLog.warn(`sendWeixinOutbound: contextToken missing',
        `    return runWithVerifiedWechatReminder({
        accountId: account.accountId, to: params.to, token: account.token,
        contextToken: params.contextToken, message: params.text,
    }, () => sendVerifiedWeixinOutbound(params, account, aLog), runtimeEnv,
    resolveIdentity, getContextToken, consumeSharedReminderPermit);
}
async function sendVerifiedWeixinOutbound(params, account, aLog) {
    if (!params.contextToken) {
        aLog.warn(\`sendWeixinOutbound: contextToken missing`],
      ['            const mediaUrl = ctx.mediaUrl;',
        `            const mediaUrl = ctx.mediaUrl;
            const sharedMode = managedWechatOutbound(runtimeEnv.getActiveOpenClawConfig() ?? ctx.cfg, account.accountId);
            const sharedFileUrl = sharedMode && mediaUrl?.startsWith("file://");`],
      ['            if (mediaUrl && (isLocalFilePath(mediaUrl) || isRemoteUrl(mediaUrl))) {',
        '            if (mediaUrl && (sharedFileUrl || isLocalFilePath(mediaUrl) || isRemoteUrl(mediaUrl))) {'],
      ['                if (isLocalFilePath(mediaUrl)) {\n                    filePath = resolveLocalPath(mediaUrl);',
        '                if (sharedFileUrl || isLocalFilePath(mediaUrl)) {\n                    filePath = sharedFileUrl ? fileURLToPath(mediaUrl) : resolveLocalPath(mediaUrl);'],
      ['filePath = await downloadRemoteImageToTemp(mediaUrl, MEDIA_OUTBOUND_TEMP_DIR);',
        'filePath = await downloadRemoteImageToTemp(mediaUrl,\n                        sharedMode ? wechatReplyMediaDirectory(runtimeEnv) : MEDIA_OUTBOUND_TEMP_DIR, sharedMode);'],
    ])],
    [api, transform(join(source, api), [
      ['export async function sendMessage(params) {',
        'export async function sendMessage(params) {\n    const outbound = prepareWechatSend(params, runtimeEnv, resolveIdentity, getContextToken);'],
      ['endpoint: "ilink/bot/sendmessage",\n        body: JSON.stringify({ ...params.body, base_info: buildBaseInfo() }),',
        'endpoint: "ilink/bot/sendmessage",\n        body: JSON.stringify({ ...outbound.body, base_info: buildBaseInfo() }),'],
      ['    if (resp.ret && resp.ret !== 0) {\n        throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? "(none)"}`);\n    }',
        '    if (outbound.guarded) checkNativeSend(resp);\n    else if (resp.ret && resp.ret !== 0) {\n        throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? "(none)"}`);\n    }'],
    ])],
  ]);
  edits.set(monitor, 'import { maskDirect, queueMaskTurn, verifiedSharedWechatIngress } from "../../../experience.mjs";\nimport { sharedWechatManagesAccount } from "../../../shared-identities.mjs";\nimport { resolveIdentity, runtimeEnv } from "../../../shared-resolver.mjs";\n' + edits.get(monitor));
  edits.set(api, 'import { checkNativeSend } from "../../../experience.mjs";\nimport { prepareWechatSend } from "../../../mask-output.mjs";\nimport { resolveIdentity, runtimeEnv } from "../../../shared-resolver.mjs";\nimport { getContextToken } from "../messaging/inbound.js";\n' + edits.get(api));
  edits.set(media, 'import { runWithWechatAttachment } from "../../../mask-output.mjs";\nimport { resolveIdentity, runtimeEnv } from "../../../shared-resolver.mjs";\nimport { getContextToken } from "./inbound.js";\n' + edits.get(media));
  const dependencies = Object.keys(manifest.dependencies ?? {}).map(name =>
    [name, dirname(native.resolve(name + '/package.json'))]);
  dependencies.push(['openclaw', dirname(gatewayEntry)]);

  mkdirSync(destination, { recursive: true });
  for (const name of ['LICENSE', 'openclaw.plugin.json', 'dist']) {
    cpSync(join(source, name), join(destination, name), { recursive: name === 'dist', errorOnExist: true });
  }
  cpSync(sourceModule, join(destination, 'experience.mjs'), { errorOnExist: true });
  cpSync(outputModule, join(destination, 'mask-output.mjs'), { errorOnExist: true });
  cpSync(managedTurn, join(destination, 'managed-turn.mjs'), { errorOnExist: true });
  cpSync(identityIndex, join(destination, 'wechat-identities.mjs'), { errorOnExist: true });
  cpSync(personalData, join(destination, 'personal-data.mjs'), { errorOnExist: true });
  cpSync(proactive, join(destination, 'proactive.mjs'), { errorOnExist: true });
  writeFileSync(join(destination, 'shared-identities.mjs'), transform(sharedIdentities, [
    ["'../../plugins/xmy-mask-native/wechat-identities.mjs'", "'./wechat-identities.mjs'"],
  ]));
  writeFileSync(join(destination, 'shared-resolver.mjs'), sharedResolverModule);
  for (const [file, content] of edits) writeFileSync(join(destination, file), content);
  manifest.openclaw.extensions = ['./dist/index.js'];
  writeFileSync(join(destination, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  for (const [name, target] of dependencies) {
    const link = join(destination, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return destination;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [source, destination, entry] = process.argv.slice(2);
  if (![source, destination, entry].every(value => typeof value === 'string')) throw Error('Expected vendor source, isolated destination and OpenClaw entry');
  prepareMaskWeixin(source, destination, entry);
}
