import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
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
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (publicFiles.has(entry.name) && entry.isFile() && lstatSync(join(root, entry.name)).nlink === 1) continue;
    if (entry.name === 'skills' && entry.isDirectory()) continue;
    throw new Error('Unexpected item in the managed Mask public workspace');
  }
  return root;
}

function ensureDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync(directory))) {
    throw new Error('Invalid personal Mask workspace directory');
  }
  return directory;
}

function seedFolder(source, destination) {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      seedFolder(from, ensureDirectory(to));
      continue;
    }
    if (!entry.isFile() || lstatSync(from).nlink !== 1) {
      throw new Error('Linked or unsupported files cannot be copied from the public Mask workspace');
    }
    try {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

export function projectManagedMaskTurn(config, identity, stateDirectory) {
  const settings = config.plugins?.entries?.['xmy-mask-native']?.config;
  const mask = config.agents?.entries?.mask;
  if (!settings?.managedAccountIds) return config;
  if (!mask || !settings.managedAccountIds.includes(identity?.accountId) ||
      !identity?.principalId || mask.memory?.search?.rememberAcrossConversations !== false) {
    throw new Error('Managed Mask requires verified identity and disabled cross-session recall');
  }
  const publicWorkspace = verifyPublicWorkspace(stateDirectory, settings.publicWorkspace);
  const personalRoot = ensureDirectory(join(realpathSync(stateDirectory), 'xmy-native-workspaces'));
  const principalKey = createHash('sha256').update(identity.principalId, 'utf8').digest('hex');
  const workspace = ensureDirectory(join(personalRoot, principalKey));
  seedFolder(publicWorkspace, workspace);
  const memory = { ...config.memory, search: { ...config.memory?.search, rememberAcrossConversations: false } };
  return {
    ...config, memory,
    agents: {
      ...config.agents,
      defaults: { ...config.agents.defaults, workspace, skipBootstrap: true },
      entries: {
        ...config.agents.entries,
        mask: { ...mask, workspace, skipBootstrap: true },
      },
    },
  };
}
