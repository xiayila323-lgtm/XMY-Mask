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

function seedPublicRoleFiles(source, workspace) {
  for (const name of publicFiles) {
    try {
      copyFileSync(join(source, name), join(workspace, name), constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EEXIST') throw error;
    }
  }
}

// The host owns the session record. A directory key is never a business identity.
export function nativeSessionWorkspace(config, stateDirectory, sessionKey, initialize = false) {
  const root = join(realpathSync(stateDirectory), 'xmy-native-workspaces');
  const workspace = join(root, createHash('sha256').update(sessionKey, 'utf8').digest('hex'));
  if (initialize) {
    const shared = verifyPublicWorkspace(stateDirectory, config.plugins.entries['xmy-mask-native'].config.publicWorkspace);
    ensureDirectory(root);
    ensureDirectory(workspace);
    seedPublicRoleFiles(shared, workspace);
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
  const publicWorkspace = verifyPublicWorkspace(stateDirectory, settings.publicWorkspace);
  const personalRoot = ensureDirectory(join(realpathSync(stateDirectory), 'xmy-native-workspaces'));
  const principalKey = createHash('sha256').update(identity.principalId, 'utf8').digest('hex');
  const workspace = ensureDirectory(join(personalRoot, principalKey));
  seedPublicRoleFiles(publicWorkspace, workspace);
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
