import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createWechatIntake } from '../plugins/xmy-mask-native/weixin/intake.mjs';
import { createWechatTasks } from '../plugins/xmy-mask-native/weixin/tasks.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queued = [], reports = [];
  const tasks = createWechatTasks({ enqueue: item => queued.push(item), report: () => reports.push(true) });
  const start = (key = 'A', verify = async () => {}) => tasks.begin({
    owner: { sessionKey: key }, sessionId: key, lane: { scope: key, controller: new AbortController() }, verify,
  }, crypto.randomUUID(), () => false);
  return { tasks, queued, reports, start };
}

test('one slow request yields once at 20 seconds, then owns its result until the separate reply settles', async t => {
  const { tasks, queued, start } = fixture(t);
  const stream = Promise.withResolvers();
  const a = start();
  const pending = a.dispatch('design', '改图', async ({ onSubmit }) => {
    onSubmit();
    return stream.promise;
  });
  t.mock.timers.tick(19_999);
  assert.equal(a.deferred, false);
  t.mock.timers.tick(1);
  assert.equal((await pending).localNotice.action, 'pending');
  assert.equal(a.announce, true);
  tasks.end('A', a);
  const follow = start();
  const refused = () => assert.fail('duplicate submission');
  assert.equal((await follow.dispatch('design', '处理了吗', refused)).localNotice.action, 'pending');
  assert.equal((await follow.dispatch('products', '三亚海报', async () => ({ action: 'completed' }))).action, 'completed');
  stream.resolve({ action: 'completed', sourceText: '成图' });
  await tasks.drain();
  assert.equal(queued.length, 1);
  assert.equal((await follow.dispatch('design', '再看一下', refused)).localNotice.action, 'received');
  const item = queued[0];
  const receipt = tasks.begin(item, 'reply', () => false);
  assert.equal((await receipt.dispatch('design', '重新画', refused)).localNotice.action, 'result_only');
  tasks.end('A', receipt, item.job);
  assert.equal(start().busy, false);
});

test('a message during upload yields immediately, keeps the original order and ignores a closed tool handle', async t => {
  const { tasks, queued, start } = fixture(t);
  const upload = Promise.withResolvers(), invocation = new AbortController();
  const turn = start();
  let submissions = 0;
  const pending = turn.dispatch('design', '改图', async ({ signal, onSubmit }) => {
    await upload.promise;
    signal.throwIfAborted();
    onSubmit();
    submissions++;
    return { action: 'timeout', timeoutPhase: 'idle' };
  }, invocation.signal);
  tasks.interrupt('B');
  assert.equal(turn.deferred, false);
  tasks.interrupt('A');
  assert.equal((await pending).localNotice.action, 'pending');
  invocation.abort();
  t.mock.timers.tick(25_000);
  assert.equal(turn.announce, false);
  upload.resolve();
  await tasks.drain();
  assert.equal(submissions, 1);
  assert.equal(queued[0].completion.result.action, 'timeout');
});

test('timeout and uncertain errors cannot be retried by rephrasing the same submitted task', async t => {
  const { start, queued } = fixture(t);
  for (const action of ['timeout', 'unavailable']) {
    const turn = start();
    let calls = 0;
    const invoke = async ({ onSubmit }) => { calls++; onSubmit(); return { action }; };
    assert.equal((await turn.dispatch('design', '改图', invoke)).action, action);
    assert.equal((await turn.dispatch('design', '换个说法再试', invoke)).localNotice.action, 'already_submitted');
    assert.equal(calls, 1);
  }
  assert.deepEqual(queued, []);
});

test('a failed receipt releases only its own order before delivery, never announcing a pending or successful result', async t => {
  const { tasks, queued, start } = fixture(t);
  for (const action of ['timeout', 'unavailable', 'empty']) {
    const old = Promise.withResolvers();
    const other = Promise.withResolvers();
    const calls = [];
    const run = (turn, name, pending) => turn.dispatch('design', name, ({ onSubmit }) => {
      onSubmit();
      calls.push(name);
      return pending.promise;
    });
    const first = start(), b = start('B');
    const orders = [run(first, 'old', old), run(b, 'other', other)];
    t.mock.timers.tick(20_000);
    await Promise.all(orders);
    tasks.end('A', first);
    tasks.end('B', b);
    old.resolve({ action });
    await setImmediate();
    const item = queued.shift();
    assert.equal(item.completion.result.action, action);
    const next = start();
    assert.equal(next.busy, false);
    assert.equal(start('B').busy, true);
    assert.equal((await start('B').dispatch('design', '处理了吗', assert.fail)).localNotice.action, 'pending');
    assert.deepEqual(calls, ['old', 'other']);
    const fresh = Promise.withResolvers();
    const retry = run(next, 'fresh', fresh);
    tasks.end('A', undefined, item.job);
    assert.equal(start().busy, true);
    fresh.resolve({ action: 'completed' });
    assert.equal((await retry).action, 'completed');
    assert.deepEqual(calls, ['old', 'other', 'fresh']);
    tasks.stop('B');
    other.resolve({ action: 'completed' });
    await setImmediate();
    assert.equal(queued.length, 0);
  }
});

test('a timeout during acknowledgement delivers one failure, no stale progress or second inference', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queue = [], sent = [], answer = Promise.withResolvers();
  const owner = { sessionKey: 'A', accountId: 'account', fromUserId: 'sender' };
  let flush, runs = 0;
  const intake = createWechatIntake({
    runtime: {
      debounce: { createInboundDebouncer({ onFlush }) {
        flush = () => onFlush([queue.shift()], ({ dispatch }) => dispatch());
        return { enqueue: item => queue.push(item) };
      } },
      reply: { async dispatchReplyWithBufferedBlockDispatcher({ replyOptions }) {
        runs++;
        const turn = intake.turnFor(owner, 'session', replyOptions.runId);
        const call = turn.dispatch('opc/tours', '比较', () => answer.promise, undefined, 'compose');
        t.mock.timers.tick(20_000);
        turn.status = (await call).localNotice.action;
        answer.resolve({ action: 'timeout' });
        await setImmediate();
      } },
    },
    prepareResult: ({ result }) => ({ reply: result.action }),
    send({ payloads }) { sent.push(...payloads); return { status: 'sent' }; },
    report: assert.fail,
  });
  await intake.accept({ owner, sessionId: 'session', source: { Body: '比较' }, uploads: { batch: [] },
    verify: async () => ({ cfg: {} }) });
  await flush();
  assert.deepEqual(sent, []);
  await flush();
  assert.deepEqual(sent, [{ text: 'timeout' }]);
  assert.equal(runs, 1);
  assert.equal(queue.length, 0);
});

test('unbind and owner changes discard late results without cancelling a different owner', async t => {
  const { start, tasks, queued, reports } = fixture(t);
  const done = Promise.withResolvers();
  const run = async ({ onSubmit }) => { onSubmit(); return done.promise; };
  const a = start().dispatch('app', 'A', run);
  const b = start('B').dispatch('app', 'B', run);
  const c = start('C', async () => { throw Error('changed'); }).dispatch('app', 'C', run);
  t.mock.timers.tick(20_000);
  await Promise.all([a, b, c]);
  tasks.stop('A');
  done.resolve({ action: 'completed' });
  await tasks.drain();
  await setImmediate();
  assert.deepEqual(queued.map(item => item.owner.sessionKey), ['B']);
  assert.equal(reports.length, 1);
});

test('a late receipt leaves the retired tool scope and rejected queue admission releases only its own task', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = new AsyncLocalStorage();
  const queued = [];
  const tasks = createWechatTasks({ enqueue: item => queued.push([scope.getStore(), item]), report: assert.fail });
  const start = () => scope.run('ingress', () => tasks.begin({
    owner: { sessionKey: 'A' }, sessionId: 'A', lane: { scope: 'A', controller: new AbortController() },
    verify: async () => {},
  }, crypto.randomUUID(), () => false));
  const turn = start();
  const reply = Promise.withResolvers();
  const submitted = scope.run('tool', () => ['tours', 'photo'].map(name => turn.dispatch(name, name, () => reply.promise)));
  t.mock.timers.tick(20_000);
  await Promise.all(submitted);
  tasks.end('A', turn);
  reply.resolve({ action: 'completed', reply: '原结果' });
  await tasks.drain();
  assert.deepEqual(queued.map(([name]) => name), ['ingress', 'ingress']);
  const job = queued[0][1].job;
  tasks.discard(job);
  assert.ok(job.controller.signal.aborted);
  assert.equal(queued[1][1].job.controller.signal.aborted, false);
  const follow = start();
  assert.equal((await follow.dispatch('tours', '新查询', async () => ({ action: 'completed' }))).action, 'completed');
  assert.equal((await follow.dispatch('photo', '进度', assert.fail)).localNotice.action, 'received');
});
