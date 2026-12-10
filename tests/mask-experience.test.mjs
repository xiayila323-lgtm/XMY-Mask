import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openProactive } from '../plugins/xmy-mask-native/proactive.mjs';
import { maskDirect, queueMaskTurn, checkNativeSend } from '../plugins/xmy-mask-native/weixin/experience.mjs';

const bound = { accountId: 'bot-a', peerId: 'peer-a' };
const t0 = Date.parse('2026-11-30T20:00:00+08:00');
const hour = 3_600_000;

function fixtures(t) {
  const base = mkdtempSync(join(tmpdir(), 'mask-experience-'));
  const workspace = join(base, 'workspace');
  const handles = [];
  mkdirSync(workspace);
  t.after(() => {
    for (const store of handles) store.close();
    rmSync(base, { recursive: true, force: true });
  });
  return {
    workspace,
    open(binding = bound) {
      const store = openProactive(base, binding, workspace);
      handles.push(store);
      return store;
    },
  };
}

test('a disabled, paused or quiet-time subscriber receives no autonomous sends', async (t) => {
  const store = fixtures(t).open();
  store.add({ kind: 'reminder', dueAt: t0, text: '核对资料', basis: '用户要求检查清单' }, t0);
  let sends = 0;
  const probe = { hasContext: () => true, send: () => { sends++; return { messageId: 'test-ack' }; } };
  assert.equal((await store.tick(t0, probe)).status, 'disabled');
  store.configure({ enabled: true, pauseUntil: t0 + hour });
  assert.equal((await store.tick(t0, probe)).status, 'paused');
  store.configure({ pauseUntil: null, quietStart: '18:00', quietEnd: '08:00' });
  assert.equal((await store.tick(t0, probe)).status, 'quiet');
  assert.equal(sends, 0);
  assert.equal((await store.tick(t0 + 13 * hour, probe)).status, 'sent');
  assert.equal(sends, 1);
});

test('a daily limit and a minimum interval apply across hours and reset by the local calendar date', async (t) => {
  const store = fixtures(t).open();
  store.configure({ enabled: true, quietStart: null, quietEnd: null, maxPerDay: 1, minIntervalMinutes: 90 });
  for (const text of ['第一项', '第二项']) store.add({ kind: 'followup', dueAt: t0, text, basis: '已约定核对进度' }, t0);
  const outcomes = [];
  const probe = { hasContext: () => true, send: (row) => { outcomes.push(row.text); return { messageId: 'fixture-' + outcomes.length }; } };
  assert.equal((await store.tick(t0, probe)).status, 'sent');
  assert.equal((await store.tick(t0 + hour, probe)).status, 'frequency');
  assert.equal((await store.tick(t0 + 5 * hour, probe)).status, 'sent');
  assert.equal(outcomes.length, 2);
});

test('completion waits for a new real file and an ambiguous delivery is never sent again', async (t) => {
  const { open, workspace } = fixtures(t);
  const current = Date.now();
  const store = open();
  store.configure({ enabled: true, quietStart: null, quietEnd: null });
  assert.throws(() => store.add({ kind: 'completion', text: '完成', basis: '文件任务', dueAt: current, artifact: '../another-owner.txt' }, current));
  const event = store.add({ kind: 'completion', text: '会议纪要', basis: '用户要求交付文件', dueAt: current, artifact: 'minutes.md' }, current);
  const probe = { hasContext: () => true, send: () => { throw new Error('Timeout after send'); } };
  assert.equal((await store.tick(current, probe)).status, 'idle');
  writeFileSync(join(workspace, 'minutes.md'), '验收文件');
  assert.equal((await store.tick(current + 1, { ...probe, hasContext: () => false })).status, 'no-context');
  assert.equal((await store.tick(current + 2, probe)).status, 'unconfirmed');
  assert.equal((await store.tick(current + hour, probe)).status, 'idle');
  assert.equal(store.status().events.find(row => row.id === event.id).status, 'unconfirmed');
});

test('two principals keep distinct pending work and a duplicate reminder keeps its original state', async (t) => {
  const { open } = fixtures(t);
  const a = open();
  const b = open({ accountId: 'bot-b', peerId: 'peer-b' });
  const item = { kind: 'advice', dueAt: t0, text: '复查目标', basis: '已确认的获客目标' };
  const first = a.add(item, t0);
  assert.equal(a.add(item, t0).id, first.id);
  assert.equal(b.status().events.length, 0);
  assert.equal(a.cancel(first.id), true);
  assert.equal(a.add(item, t0).status, 'cancelled');
  assert.equal(b.cancel(first.id), false);
});

test('only the authorized Mask direct route may bypass the vendor serial wait', async () => {
  const config = { agents: { entries: { mask: {} } }, plugins: { entries: { 'xmy-mask-native': { config: { binding: bound } } } } };
  assert.equal(maskDirect(config, 'bot-a', 'peer-a'), true);
  assert.equal(maskDirect(config, 'bot-a', 'peer-b'), false);
  assert.equal(maskDirect(config, 'bot-b', 'peer-a'), false);
  assert.equal(maskDirect({ ...config, agents: { entries: { main: {}, mask: {} } } }, 'bot-a', 'peer-a'), false);
  const pending = new Set();
  let release;
  const work = new Promise(resolve => { release = resolve; });
  let entered = 0;
  await queueMaskTurn(pending, true, async () => { entered++; await work; }, () => {});
  await queueMaskTurn(pending, true, async () => { entered++; }, () => {});
  assert.equal(entered, 2);
  release();
  await Promise.all(pending);
  assert.equal(pending.size, 0);
});

test('Tencent transport rejects provider failure envelopes without treating them as sends', () => {
  assert.doesNotThrow(() => checkNativeSend({ ret: 0, errcode: 0 }));
  assert.throws(() => checkNativeSend({ ret: 0, errcode: -14 }), /-14/u);
  assert.throws(() => checkNativeSend({ ret: -100, errcode: 0 }), /-100/u);
});
