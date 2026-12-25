import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const publicFiles = new Set(['AGENTS.md', 'SOUL.md', 'IDENTITY.md', 'CAPABILITIES.md']);

function verifyPublicWorkspace(stateDirectory, workspace) {
  if (!isAbsolute(stateDirectory ?? '') || !isAbsolute(workspace ?? '')) {
    throw new Error('Managed Mask public workspace settings are invalid');
  }
  const state = realpathSync(stateDirectory);
  const root = realpathSync(workspace);
  const location = relative(state, root);
  if (!location || location === '..' || location.startsWith('..' + sep) || isAbsolute(location) ||
      !lstatSync(workspace).isDirectory() || relative(workspace, root)) {
    throw new Error('Managed Mask public workspace is outside its approved state');
  }
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (publicFiles.has(entry.name) && entry.isFile() && lstatSync(join(root, entry.name)).nlink === 1) {
      files.push(entry.name);
      continue;
    }
    if (entry.name === 'skills' && entry.isDirectory()) continue;
    throw new Error('Unexpected item in the managed Mask public workspace');
  }
  return { root, files };
}

function ensureDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync(directory))) {
    throw new Error('Invalid personal Mask workspace directory');
  }
  return directory;
}

function isWechatSession(agentId, key, settings) {
  if (agentId && agentId !== 'mask') return false;
  const account = /^agent:mask:openclaw-weixin:([^:]+):direct:.+$/u.exec(key)?.[1];
  // Official QR binding adds a native route, not a business identity record.
  return Boolean(account && (settings?.officialTransport === true || settings?.managedAccountIds?.includes(account)));
}

const hostTools = new Set(['gateway', 'openclaw', 'plugins', 'nodes', 'computer', 'terminal', 'portal', 'secrets', 'process']);

// Work on the provider copy only. Cut at whole user turns, never in a
// tool call/result chain. Consecutive user parts can be one upload batch.
export function compactWechatRequest(event, ctx, settings) {
  if (event.runtime !== 'embedded' || event.requestKind !== 'turn' || event.provider !== 'volcengine' ||
      !isWechatSession(ctx.agentId, ctx.sessionKey, settings)) return;
  const { payload } = event;
  const messages = payload?.messages;
  if (!Array.isArray(messages)) return;
  const turns = [];
  for (const [i, message] of messages.entries()) {
    if (message?.role === 'user') {
      if (messages[i - 1]?.role !== 'user') turns.push(i);
    } else if (message?.role === 'system' || message?.role === 'developer') {
      // Unknown layouts with interleaved instructions are left intact.
      if (turns.length) return;
    } else if (!turns.length || !['assistant', 'tool'].includes(message?.role)) return;
  }
  if (turns.length <= 4) return;
  return { payload: { ...payload, messages: [
    ...messages.slice(0, turns[0]), ...messages.slice(turns.at(-4)),
  ] } };
}

// Only the transcript copy of a native tool catalogue needs an index. The
// model executing this search still gets the full, current descriptions.
export function compactWechatToolSearch({ message, isSynthetic }, ctx, settings) {
  if (message?.toolName !== 'tool_search' || message.role !== 'toolResult' || isSynthetic || message.isError ||
      !isWechatSession(ctx.agentId, ctx.sessionKey, settings) || message.content?.length !== 1) return;
  const block = message.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length < 1500) return;
  let tools;
  try { tools = JSON.parse(block.text); } catch { return; }
  if (!Array.isArray(tools) || !tools.length || !tools.every(t =>
    t?.source === 'openclaw' && typeof t.id === 'string' && t.id.startsWith('openclaw:') &&
    typeof t.name === 'string' && typeof t.description === 'string' && typeof t.input === 'string' &&
    Object.keys(t).every(k => ['id', 'source', 'sourceName', 'name', 'label', 'description', 'input', 'output'].includes(k)))) return;
  const index = tools.map(({ id, name, label }) => ({ id, name, label }));
  const text = JSON.stringify({ tools: index, note: '历史工具索引，参数按需用 tool_describe 查看。' });
  if (text.length >= block.text.length) return;
  return { message: { ...message, content: [{ ...block, text }], details: index } };
}

export function wechatToolBoundary(event, ctx, settings) {
  if (!isWechatSession(ctx.agentId, ctx.sessionKey, settings)) return;
  const channel = ctx.requester?.channel ?? ctx.channelId;
  if (channel && channel !== 'openclaw-weixin') return;
  const { toolName, params = {} } = event;
  // OpenClaw rejects explicit sandbox execution if no isolated runtime exists.
  const hostExec = toolName === 'exec' && (params.host !== 'sandbox' || params.elevated === true);
  if (hostTools.has(toolName) || hostExec) {
    return { block: true, blockReason: '微信不能操作宿主机或管理系统。请使用已授权的业务工具或隔离环境完成任务。' };
  }
  if ((toolName.startsWith('sessions_') || toolName === 'session_status') &&
      params.sessionKey && params.sessionKey !== 'current' && params.sessionKey !== ctx.sessionKey) {
    return { block: true, blockReason: '只能操作当前微信会话。' };
  }
  // An unscoped native search can include other principals on the same agent.
  if (toolName === 'sessions_search' && !params.sessionKey) {
    return { params: { ...params, sessionKey: 'current' } };
  }
}

// OpenClaw can bootstrap both the desktop agent and its execution directory.
// Use the same public paths in both passes so a legacy local AGENTS is not appended.
export async function loadWechatRole(event, stateDirectory, config) {
  const ctx = event.context;
  const key = ctx.sessionKey ?? event.sessionKey;
  const settings = config?.plugins?.entries?.['xmy-mask-native']?.config;
  if (!isWechatSession(ctx.agentId, key, settings)) return;

  // Do not inherit desktop USER/MEMORY/BOOTSTRAP, even on a failed public read.
  // The verified owner's preferences continue to come from xmy_mask_memory.
  ctx.bootstrapFiles = [];
  const { root, files } = verifyPublicWorkspace(stateDirectory, settings.publicWorkspace);
  const text = new Map(await Promise.all(files.map(async name =>
    [name, await readFile(join(root, name), 'utf8')])));
  if (!text.get('AGENTS.md')?.trim()) throw new Error('Missing public Mask WeChat role');
  // CAPABILITIES is a Mask document, not a native bootstrap file name.
  const capabilities = text.get('CAPABILITIES.md');
  if (capabilities) text.set('AGENTS.md', text.get('AGENTS.md') + '\n\n' + capabilities);
  ctx.bootstrapFiles = ['AGENTS.md', 'SOUL.md', 'IDENTITY.md']
    .filter(name => text.has(name))
    .map(name => ({ name, path: join(root, name), content: text.get(name), missing: false }));
}

// The host owns the session record. A directory key is never a business identity.
export function nativeSessionWorkspace(config, stateDirectory, sessionKey, initialize = false) {
  const root = join(realpathSync(stateDirectory), 'xmy-native-workspaces');
  const workspace = join(root, createHash('sha256').update(sessionKey, 'utf8').digest('hex'));
  if (initialize) {
    verifyPublicWorkspace(stateDirectory, config.plugins.entries['xmy-mask-native'].config.publicWorkspace);
    ensureDirectory(root);
    ensureDirectory(workspace);
  } else if (!lstatSync(workspace).isDirectory() || relative(workspace, realpathSync(workspace))) {
    throw new Error('Invalid WeChat session workspace');
  }
  return workspace;
}

export function projectManagedMaskTurn(config, identity, stateDirectory) {
  const settings = config.plugins?.entries?.['xmy-mask-native']?.config;
  const mask = config.agents?.entries?.mask;
  if (!settings?.managedAccountIds) return config;
  if (!mask || !settings.managedAccountIds.includes(identity?.accountId) ||
      !identity?.principalId || mask.memory?.search?.rememberAcrossConversations !== false) {
    throw new Error('Managed Mask requires verified identity and disabled cross-session recall');
  }
  const { root: publicWorkspace } = verifyPublicWorkspace(stateDirectory, settings.publicWorkspace);
  const personalRoot = ensureDirectory(join(realpathSync(stateDirectory), 'xmy-native-workspaces'));
  const principalKey = createHash('sha256').update(identity.principalId, 'utf8').digest('hex');
  const workspace = ensureDirectory(join(personalRoot, principalKey));
  const sharedSkills = join(publicWorkspace, 'skills');
  const load = config.skills?.load;
  const extraDirs = [...new Set([...(load?.extraDirs ?? []), sharedSkills])];
  return {
    ...config,
    skills: { ...config.skills, load: { ...load, extraDirs } },
    agents: {
      ...config.agents,
      entries: {
        ...config.agents.entries,
        mask: { ...mask, workspace, skipBootstrap: true },
      },
    },
  };
}
