import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sourceModule = fileURLToPath(new URL('../services/mask-weixin/experience.mjs', import.meta.url));
const outputModule = fileURLToPath(new URL('../services/mask-weixin/output.mjs', import.meta.url));
const packageName = '@tencent-weixin/openclaw-weixin';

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
  const monitor = 'dist/src/monitor/monitor.js';
  const api = 'dist/src/api/api.js';
  const edits = new Map([
    [reply, transform(join(source, reply), [
      ['import path from "node:path";', 'import path from "node:path";\nimport { maskDirect } from "../../../mask-experience.mjs";'],
      ['import { sendWeixinErrorNotice } from "./error-notice.js";',
        'import { sendWeixinErrorNotice } from "./error-notice.js";\nimport { guardReplyPayload, providerFailureNotice } from "../../../mask-output.mjs";'],
      ['    const contextToken = getContextTokenFromMsgContext(ctx);',
        '    const xmyMask = route.agentId === "mask" && maskDirect(deps.config, deps.accountId, full.from_user_id);\n    const contextToken = getContextTokenFromMsgContext(ctx);'],
      ['resolveReplyProgressMessagesEnabled(deps.config)', '!xmyMask && resolveReplyProgressMessagesEnabled(deps.config)'],
      ['disableBlockStreaming: true,', 'disableBlockStreaming: !xmyMask,'],
      ['if (debug && contextToken) {', 'if (debug && contextToken && !xmyMask) {'],
      ['        deliver: async (payload) => {', '        deliver: async (payload) => {\n            if (xmyMask) {\n                if (deps.abortSignal?.aborted) return;\n                payload = guardReplyPayload(payload);\n                if (!payload) return;\n            }'],
      ['            if (errMsg.includes("remote media download failed") || errMsg.includes("fetch")) {',
        '            if (xmyMask) {\n                notice = providerFailureNotice(err);\n            }\n            else if (errMsg.includes("remote media download failed") || errMsg.includes("fetch")) {'],
    ])],
    [monitor, transform(join(source, monitor), [
      ['    const configManager = new WeixinConfigManager', '    const maskTurns = new Set();\n    const configManager = new WeixinConfigManager'],
      ['                await processOneMessage(full, {',
        '                await queueMaskTurn(maskTurns, maskDirect(config, accountId, fromUserId), () => processOneMessage(full, {\n                    abortSignal,'],
      ['                    errLog,\n                });', '                    errLog,\n                }), (error) => errLog(error?.stack ?? String(error)));'],
    ])],
    [api, transform(join(source, api), [
      ['endpoint: "ilink/bot/sendmessage",\n        body: JSON.stringify({ ...params.body, base_info: buildBaseInfo() }),',
        'endpoint: "ilink/bot/sendmessage",\n        body: JSON.stringify({ ...guardWechatRequest(params), base_info: buildBaseInfo() }),'],
      ['    if (resp.ret && resp.ret !== 0) {\n        throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? "(none)"}`);\n    }',
        '    checkNativeSend(resp);'],
    ])],
  ]);
  edits.set(monitor, 'import { maskDirect, queueMaskTurn } from "../../../mask-experience.mjs";\n' + edits.get(monitor));
  edits.set(api, 'import { checkNativeSend } from "../../../mask-experience.mjs";\nimport { guardWechatRequest } from "../../../mask-output.mjs";\n' + edits.get(api));
  const dependencies = Object.keys(manifest.dependencies ?? {}).map(name =>
    [name, dirname(native.resolve(name + '/package.json'))]);
  dependencies.push(['openclaw', dirname(gatewayEntry)]);

  mkdirSync(destination, { recursive: true });
  for (const name of ['LICENSE', 'openclaw.plugin.json', 'dist']) {
    cpSync(join(source, name), join(destination, name), { recursive: name === 'dist', errorOnExist: true });
  }
  cpSync(sourceModule, join(destination, 'mask-experience.mjs'), { errorOnExist: true });
  cpSync(outputModule, join(destination, 'mask-output.mjs'), { errorOnExist: true });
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
