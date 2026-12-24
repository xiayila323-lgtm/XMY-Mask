import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectManagedMaskTurn } from '../plugins/xmy-mask-native/weixin/managed-turn.mjs';

test('local coaching resources are shared without OPC and working drafts remain separate', t => {
  const state = mkdtempSync(join(tmpdir(), 'xmy-coaching-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const publicWorkspace = join(state, 'public');
  const shared = join(publicWorkspace, 'skills');
  cpSync(new URL('../agent/skills/', import.meta.url), shared, { recursive: true });
  const config = {
    agents: { entries: { mask: { memory: { search: { rememberAcrossConversations: false } } } } },
    plugins: { entries: { 'xmy-mask-native': { config: { publicWorkspace, managedAccountIds: ['a', 'b'] } } } },
  };
  const drafts = ['a', 'b'].map(accountId => {
    const turn = projectManagedMaskTurn(config, { accountId, principalId: accountId }, state);
    const [skills] = turn.skills.load.extraDirs;
    assert.equal(skills, shared);
    for (const name of ['xmy-channel-sales', 'xmy-mentor-90d', 'xmy-office', 'xmy-net-slang']) {
      const content = readFileSync(join(skills, name, 'SKILL.md'), 'utf8');
      assert.ok(content.includes('name: ' + name));
      if (name === 'xmy-net-slang') assert.match(content, /web_fetch/u);
      if (name === 'xmy-mentor-90d') assert.doesNotMatch(content, /最近一次，身边的人找你帮忙办什么事/u);
      if (name === 'xmy-channel-sales') assert.doesNotMatch(content, /周二下午可以试试小型摄影交流|你最想知道谁能带着做/u);
    }
    const plan = readFileSync(join(skills, 'xmy-mentor-90d', 'references', 'plan.md'), 'utf8');
    assert.ok(plan.includes('xmy-office'));
    const draft = join(turn.agents.entries.mask.workspace, 'plan.md');
    writeFileSync(draft, accountId);
    return draft;
  });
  assert.deepEqual(drafts.map(draft => readFileSync(draft, 'utf8')), ['a', 'b']);
  assert.equal(existsSync(join(shared, 'plan.md')), false);
});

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
    skills: { load: { extraDirs: [join(state, 'extra')], watch: true } },
    agents: { defaults: { workspace: 'SharedWorkspace', skipBootstrap: false }, entries: { mask: legacyMask, main: { workspace: 'MainPrivate' } } },
    tools: { byProvider: { 'openclaw-weixin': { allow: ['exec'] } }, elevated: { enabled: true } },
    plugins: { entries: { 'xmy-mask-native': { config: { managedAccountIds: ['bot-a', 'bot-b'], publicWorkspace: workspace } } } },
  };
  const identity = { accountId: 'bot-a', principalId: 'principal-a' };
  const result = projectManagedMaskTurn(cfg, identity, state);
  const personalWorkspace = result.agents.entries.mask.workspace;
  assert.notEqual(personalWorkspace, workspace);
  const sharedDirectory = join(workspace, 'skills');
  assert.deepEqual(result.skills.load, { watch: true, extraDirs: [join(state, 'extra'), sharedDirectory] });
  assert.deepEqual(cfg.skills.load.extraDirs, [join(state, 'extra')]);
  assert.equal(existsSync(join(personalWorkspace, 'skills')), false);
  assert.equal(existsSync(join(personalWorkspace, 'AGENTS.md')), false);
  const other = projectManagedMaskTurn(cfg, { accountId: 'bot-b', principalId: 'principal-b' }, state);
  assert.notEqual(other.agents.entries.mask.workspace, personalWorkspace);
  assert.equal(existsSync(join(other.agents.entries.mask.workspace, 'skills')), false);
  assert.deepEqual(other.skills.load.extraDirs, result.skills.load.extraDirs);
  writeFileSync(join(sharedSkill, 'references', 'sample.txt'), 'Updated');
  for (const turn of [result, other]) {
    const resource = join(turn.skills.load.extraDirs.at(-1), 'another-shared-skill', 'references', 'sample.txt');
    assert.equal(readFileSync(resource, 'utf8'), 'Updated');
  }
  assert.deepEqual(projectManagedMaskTurn(result, identity, state).skills.load.extraDirs, result.skills.load.extraDirs);
  assert.equal(result.agents.entries.mask.skipBootstrap, true);
  assert.equal(Object.hasOwn(result.agents.entries.mask, 'skills'), false);
  assert.equal(result.agents.entries.mask.tools, legacyMask.tools);
  assert.equal(result.tools, cfg.tools);
  assert.equal(result.commands, cfg.commands);
  assert.equal(result.memory, cfg.memory);
  assert.equal(result.agents.defaults, cfg.agents.defaults);
  assert.equal(result.agents.entries.mask.memory.search.rememberAcrossConversations, false);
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
