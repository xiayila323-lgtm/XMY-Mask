import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectManagedMaskTurn } from '../services/mask-weixin/managed-turn.mjs';

test('managed turns get separate workspaces and preserve native capabilities', t => {
  const state = mkdtempSync(join(tmpdir(), 'xmy-workspace-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const workspace = join(state, 'public');
  const skill = join(workspace, 'skills', 'xmy-office');
  mkdirSync(skill, { recursive: true });
  const sharedSkill = join(workspace, 'skills', 'another-shared-skill');
  mkdirSync(join(sharedSkill, 'references'), { recursive: true });
  writeFileSync(join(sharedSkill, 'SKILL.md'), 'Shared instructions');
  writeFileSync(join(sharedSkill, 'references', 'sample.txt'), 'Shared resource');
  writeFileSync(join(workspace, 'AGENTS.md'), 'Public Mask role');
  writeFileSync(join(skill, 'SKILL.md'), 'Office instructions');
  const legacyMask = {
    workspace: 'PrivateMaskContext',
    memory: { search: { rememberAcrossConversations: false } },
    tools: { allow: ['read', 'knowledge_lookup', 'skill_workshop'] },
  };
  const cfg = {
    memory: { search: { rememberAcrossConversations: true } },
    agents: { defaults: {}, entries: { mask: legacyMask, main: { workspace: 'MainPrivate' } } },
    tools: { byProvider: { 'openclaw-weixin': { allow: ['exec'] } }, elevated: { enabled: true } },
    plugins: { entries: { 'xmy-mask-native': { config: { managedAccountIds: ['bot-a', 'bot-b'], publicWorkspace: workspace, publicSkills: ['xmy-office'] } } } },
  };
  const identity = { accountId: 'bot-a', principalId: 'principal-a' };
  const result = projectManagedMaskTurn(cfg, identity, state);
  const personalWorkspace = result.agents.entries.mask.workspace;
  assert.notEqual(personalWorkspace, workspace);
  assert.equal(readFileSync(join(personalWorkspace, 'skills', 'xmy-office', 'SKILL.md'), 'utf8'), 'Office instructions');
  assert.equal(readFileSync(join(personalWorkspace, 'skills', 'another-shared-skill', 'references', 'sample.txt'), 'utf8'), 'Shared resource');
  const other = projectManagedMaskTurn(cfg, { accountId: 'bot-b', principalId: 'principal-b' }, state);
  assert.notEqual(other.agents.entries.mask.workspace, personalWorkspace);
  assert.equal(result.agents.entries.mask.skipBootstrap, true);
  assert.equal(Object.hasOwn(result.agents.entries.mask, 'skills'), false);
  assert.equal(result.agents.entries.mask.tools, legacyMask.tools);
  assert.equal(result.tools, cfg.tools);
  assert.equal(result.commands, cfg.commands);
  assert.equal(result.memory.search.rememberAcrossConversations, false);
  assert.equal(result.agents.entries.main, cfg.agents.entries.main);
  assert.equal(cfg.agents.entries.mask.workspace, 'PrivateMaskContext');
  assert.equal(projectManagedMaskTurn({ ...cfg, plugins: {} }, {}, state).agents.entries.mask, legacyMask);
  assert.throws(() => projectManagedMaskTurn(cfg, { ...identity, accountId: 'bot-c' }, state), /verified identity/u);
  legacyMask.memory.search.rememberAcrossConversations = true;
  assert.throws(() => projectManagedMaskTurn(cfg, identity, state), /disabled cross-session recall/u);
  legacyMask.memory.search.rememberAcrossConversations = false;
  writeFileSync(join(workspace, 'MEMORY.md'), 'Private data');
  assert.throws(() => projectManagedMaskTurn(cfg, identity, state), /Unexpected item/u);
});
