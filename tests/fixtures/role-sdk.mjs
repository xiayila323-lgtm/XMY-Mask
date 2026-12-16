import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadWechatRole } from '../../plugins/xmy-mask-native/weixin/managed-turn.mjs';

const { root, desktop, personal, cfg, sessionKey } = JSON.parse(process.argv[2]);
const sdk = name => import(pathToFileURL(join(dirname(process.env.XMY_QR_ROUTING_SDK), name)));
const { registerInternalHook } = await sdk('hook-runtime.js');
const { resolveBootstrapContextForRun } = await sdk('agent-harness-runtime.js');
registerInternalHook('agent:bootstrap', event => loadWechatRole(event, process.env.OPENCLAW_STATE_DIR, event.context.cfg));
async function run(key, executionWorkspaceDir) {
  const { contextFiles } = await resolveBootstrapContextForRun({
    sessionKey: key, agentId: 'mask', chatType: 'direct', config: cfg, workspaceDir: desktop, executionWorkspaceDir,
  });
  return contextFiles.map(file => file.content).join('\n');
}
for (const version of ['v1', 'v2']) {
  writeFileSync(join(root, 'AGENTS.md'), 'AGENTS-' + version);
  const prompt = await run(sessionKey, personal);
  assert.deepEqual(prompt.match(/AGENTS-v\d/gu), ['AGENTS-' + version]);
  assert.match(prompt, /CAPABILITIES-v1/u);
  assert.doesNotMatch(prompt, /desktop-|stale-role/u);
}
assert.match(await run('agent:mask:main'), /desktop-role/u);
