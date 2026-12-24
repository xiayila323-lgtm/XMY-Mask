import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkbenchReplies, openWorkbench, recordWechatInput, registerWorkbench } from '../plugins/xmy-mask-native/weixin/workbench.mjs';

const origin = 'https://workbench.example.invalid';
const token = 'fixture-only';
const start = 1797451200000;
const success = () => Response.json({ ok: true, duplicate: false, applied: true });
function bind(accountId, suffix = '1') {
  return { accountId, senderId: 'peer-' + accountId, savedAt: new Date(start).toISOString(), mobile: '139' + '0'.repeat(7) + suffix };
}
const owner = b => ({ accountId: b.accountId, savedAt: b.savedAt, fromUserId: b.senderId, sessionKey: 'dm:' + b.accountId });
const user = { content: '请给我云南行程。', id: '微信消息/1' };

function directory(t, close) {
  const base = tmpdir();
  const dir = mkdtempSync(join(base, 'mask-workbench-'));
  t.after(() => {
    close();
    if (dir.startsWith(join(base, 'mask-workbench-'))) rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function fixture(t, reply = success, onExhausted) {
  let store;
  const stateDirectory = directory(t, () => store?.close());
  const calls = [], warnings = [];
  let clock = start;
  const opts = { stateDirectory, origin, token, onExhausted, warn: value => warnings.push(value), now: () => clock,
    async request(url, init) {
      calls.push({ url, ...init, data: JSON.parse(init.body) });
      return reply(calls.at(-1), calls.length);
    } };
  store = openWorkbench(opts);
  return {
    get wb() { return store; }, calls, warnings, stateDirectory,
    advance: ms => { clock += ms; },
    restart: () => { store.close(); store = openWorkbench(opts); },
  };
}

test('workbench queues the correct owners, only sends after applied and persists each issued ID', async t => {
  const gate = Promise.withResolvers();
  const f = fixture(t, call => call.data.status && call.data.robot_id === 'one' ? gate.promise : success());
  const a = bind('one'), b = bind('two', '2'), c = bind('three');
  for (const link of [a, b, c]) {
    f.wb.bound(link);
    f.wb.bound(link);
    f.wb.userMessage(owner(link), user);
    f.wb.userMessage(owner(link), user);
    f.wb.userMessage(owner(link), { id: '微信消息/2', content: '几天合适？' });
  }
  assert.throws(() => f.wb.bound({ ...a, mobile: b.mobile }));
  f.wb.userMessage({ ...owner(a), fromUserId: b.senderId }, user);
  f.wb.userMessage({ ...owner(a), savedAt: 'other' }, user);
  f.wb.userMessage(owner(bind('existing')), user);
  const pending = f.wb.flush();
  assert.equal(f.calls.filter(e => e.url.endsWith('/message') && e.data.robot_id === 'one').length, 0);
  gate.resolve(Response.json({ ok: true, applied: true, duplicate: true }));
  await Promise.all([pending, f.wb.flush()]);
  assert.equal(f.calls.length, 9);
  for (const { url, method, redirect, headers, data } of f.calls) {
    assert.equal(url, origin + '/api/mask/robot/' + (data.status ? 'bind' : 'message'));
    assert.equal(method, 'POST');
    assert.equal(redirect, 'error');
    assert.equal(headers.Authorization, 'Bearer ' + token);
    assert.equal(headers['Content-Type'], 'application/json; charset=utf-8');
    assert.match(data.event_id ?? data.message_id, /^[a-z0-9_.:@-]{1,128}$/iu);
  }
  for (const b of [a, bind('two', '2'), c]) {
    const [bound, inbound, followup] = f.calls.map(v => v.data).filter(v => v.robot_id === b.accountId);
    assert.deepEqual([bound.mobile, inbound.mobile, followup.mobile], [b.mobile, b.mobile, b.mobile]);
    assert.equal(bound.status, 'bound');
    assert.equal(bound.event_time, start);
    assert.equal(inbound.content, user.content);
    assert.deepEqual([inbound.role, followup.role], ['user', 'user']);
    assert.equal(inbound.conversation_id, followup.conversation_id);
    assert.equal(inbound.message_time, start);
    assert.notEqual(inbound.message_id, followup.message_id);
  }
  assert.equal(new Set(f.calls.map(c => c.data.conversation_id).filter(Boolean)).size, 3);
  f.restart();
  f.wb.userMessage(owner(a), user);
  await f.wb.flush();
  assert.equal(f.calls.length, 9);
});

test('assistant usage stays with the delivered message across retries and restarts', async t => {
  const f = fixture(t, (_, n) => n === 3 ? new Response(null, { status: 503 }) : success());
  const a = bind('one');
  const usage = { input: 1000, cacheRead: 180, cacheWrite: 20, output: 350, total: 1550, cost: { total: 99 } };
  const reply = { id: user.id, content: '建议先去大理。', usage };
  f.wb.bound(a);
  f.wb.userMessage(owner(a), { ...user, role: 'assistant', usage });
  f.wb.assistantMessage(owner(a), reply);
  await f.wb.flush();
  const [, inbound, sent] = f.calls;
  assert.equal(inbound.data.role, 'user');
  assert.ok(!('usage' in inbound.data));
  assert.notEqual(sent.data.message_id, inbound.data.message_id);
  assert.equal(sent.url, origin + '/api/mask/robot/message');
  assert.deepEqual(sent.data, { ...inbound.data, role: 'assistant', content: reply.content,
    message_id: sent.data.message_id, usage: { input_tokens: 1200, output_tokens: 350, total_tokens: 1550 } });
  f.restart();
  f.advance(1000);
  f.wb.assistantMessage(owner(a), reply);
  await f.wb.flush();
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[3].body, sent.body);
});

test('assistant messages omit unknown or inconsistent usage and retain real zeros, binding and content checks', async t => {
  const f = fixture(t);
  const a = bind('one');
  f.wb.bound(a);
  const send = (id, usage, content = '收到', target = owner(a)) =>
    f.wb.assistantMessage(target, { id, content, usage });
  const counts = { input: 23, output: 4 };
  send('missing');
  send('unknown', { total: 99 });
  send('negative', { ...counts, cacheRead: -1 });
  send('string', { ...counts, input: '23' });
  send('bad-total', { ...counts, total: 1.5 });
  send('mismatch', { ...counts, total: 26 });
  send('overflow', { ...counts, input: 2 ** 32 });
  send('unavailable', { ...counts, usageReport: { state: 'unavailable' } });
  send('secret', counts, '验证码 123456');
  send('empty', counts, '');
  send('stale', counts, '收到', { ...owner(a), savedAt: 'expired' });
  send('zero', { input: 0, output: 0 });
  send('valid', counts);
  await f.wb.flush();
  assert.equal(f.calls.length, 11);
  for (const { data } of f.calls.slice(1, -2)) {
    assert.equal(data.role, 'assistant');
    assert.equal(data.content, '收到');
    assert.ok(!('usage' in data));
  }
  assert.deepEqual(f.calls.at(-2).data.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
  assert.deepEqual(f.calls.at(-1).data.usage, { input_tokens: 23, output_tokens: 4, total_tokens: 27 });
});

test('a delivered reply without reported usage is recorded once after the WeChat receipt', async t => {
  const f = fixture(t), a = bind('one'), peer = owner(a);
  const replies = createWorkbenchReplies(f.wb, text => text);
  f.wb.bound(a);
  replies.begin(peer, 'session', 'run');
  replies.capture(peer.sessionKey, 'session', 'run', '收到');
  await replies.sending(peer, 'run', '收到');
  await f.wb.flush();
  assert.equal(f.calls.length, 1);
  for (let i = 0; i < 2; i++) {
    replies.sent({ to: a.senderId, runId: 'run', content: '收到', success: true }, peer);
  }
  await f.wb.flush();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].data.content, '收到');
  assert.ok(!('usage' in f.calls[1].data));
});

const allowed = { ok: true, billing_enabled: true, can_continue: true, remaining_points: 1.23, message: '可用' };
const denied = { ...allowed, can_continue: false, remaining_points: 0, message: '积分已用完，请充值。' };

test('quota checks only the confirmed mobile and rechecks every round, independently of the outbox', async t => {
  const a = bind('one'), peer = owner(a);
  let result = denied;
  const f = fixture(t, call => call.url.endsWith('/quota') ? Response.json(result) : success());
  assert.equal((await f.wb.quota(peer)).status, 'unlinked');
  f.wb.bound(a);
  assert.equal((await f.wb.quota(peer)).status, 'unavailable');
  await f.wb.flush();
  for (const changes of [{ savedAt: 'old' }, { fromUserId: 'other' }]) {
    assert.equal((await f.wb.quota({ ...peer, ...changes })).status, 'unavailable');
  }
  assert.equal(f.calls.length, 1);
  f.wb.userMessage(peer, user);
  assert.deepEqual(await f.wb.quota({ ...peer, mobile: bind('other', '2').mobile }),
    { status: 'deny', billingEnabled: true, remainingPoints: 0, message: denied.message });
  const call = f.calls[1];
  assert.equal(call.url, origin + '/api/mask/robot/quota');
  assert.equal(call.method, 'POST');
  assert.equal(call.redirect, 'error');
  assert.equal(call.headers.Authorization, 'Bearer ' + token);
  assert.equal(call.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.deepEqual(call.data, { mobile: a.mobile });
  result = allowed;
  assert.equal((await f.wb.quota(peer)).status, 'allow');
  result = { ...allowed, billing_enabled: false, remaining_points: 0 };
  assert.equal((await f.wb.quota(peer)).status, 'allow');
  result = { ...denied, message: denied.message + a.mobile + ' ' + token };
  const redacted = (await f.wb.quota(peer)).message;
  assert.ok(redacted.startsWith(denied.message) && !redacted.includes(a.mobile) && !redacted.includes(token));
  await f.wb.flush();
  assert.deepEqual(f.calls.map(c => c.url.split('/').at(-1)), ['bind', 'quota', 'quota', 'quota', 'quota', 'message']);
});

test('quota failures and stale grants cannot allow a model run or become queued retries', async t => {
  const a = bind('one'), peer = owner(a);
  const gate = Promise.withResolvers();
  let reply;
  const f = fixture(t, call => call.url.endsWith('/quota') ? reply(call) : success());
  f.wb.bound(a);
  await f.wb.flush();
  for (const failure of [
    () => { throw Error('timeout ' + token); },
    () => Response.json(allowed, { status: 503 }),
    () => new Response('not json'),
    ...Object.keys(allowed).map(key => () => Response.json({ ...allowed, [key]: undefined })),
    ...[{ ok: false }, { can_continue: 'true' }, { remaining_points: -1 }, { billing_enabled: 0 }].map(
      patch => () => Response.json({ ...allowed, ...patch })),
  ]) {
    reply = failure;
    assert.deepEqual(await f.wb.quota(peer), { status: 'unavailable' });
  }
  const cancel = new AbortController();
  reply = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const interrupted = f.wb.quota(peer, cancel.signal);
  cancel.abort();
  assert.deepEqual(await interrupted, { status: 'unavailable' });
  reply = () => gate.promise;
  const pending = f.wb.quota(peer);
  f.wb.expired(a);
  gate.resolve(Response.json(allowed));
  assert.deepEqual(await pending, { status: 'unavailable' });
  const before = f.calls.length;
  f.advance(60000);
  f.restart();
  await f.wb.flush();
  assert.equal(f.calls.length, before + 1);
  assert.equal(f.calls.at(-1).data.status, 'expired');
  assert.doesNotMatch(JSON.stringify(f.warnings), new RegExp(token + '|' + a.mobile));
});

test('saving a balance answer cannot cause a second recharge notice or submit usage', async t => {
  const notices = [], a = bind('one');
  const f = fixture(t, ({ data }) => data.status ? success() : Response.json(denied),
    identity => notices.push(identity));
  f.wb.bound(a);
  await f.wb.flush();
  f.wb.assistantMessage(owner(a), { id: 'balance', content: '你现在还剩 0 积分。' + denied.message });
  await f.wb.flush();
  assert.equal(f.calls[1].data.role, 'assistant');
  assert.equal('usage' in f.calls[1].data, false);
  assert.deepEqual(notices, []);
});

test('only the current assistant receipt notifies exhaustion and notice failure cannot replay a charge', async t => {
  const notices = [], a = bind('one'), b = bind('two', '2');
  const f = fixture(t, ({ data }) => data.status ? success() : Response.json(denied),
    async (identity, result) => { notices.push([identity, result]); throw Error('notice ' + token); });
  f.wb.bound(a);
  f.wb.bound(b);
  await f.wb.flush();
  f.wb.userMessage(owner(a), user);
  const item = { ...user, usage: { input: 3, output: 1 } };
  f.wb.assistantMessage(owner(a), item);
  f.wb.assistantMessage(owner(b), item);
  f.wb.expired(b);
  await f.wb.flush();
  f.restart();
  f.wb.assistantMessage(owner(a), item);
  await f.wb.flush();
  assert.equal(f.calls.filter(c => c.data.role === 'assistant').length, 2);
  assert.deepEqual(notices, [[{ accountId: a.accountId, fromUserId: a.senderId, savedAt: a.savedAt },
    { status: 'deny', billingEnabled: true, remainingPoints: 0, message: denied.message }]]);
  assert.ok(!JSON.stringify(f.warnings).includes(token));
});

test('an accepted but lost message response can notify once on a duplicate acknowledgment', async t => {
  const a = bind('one'), notices = [];
  const f = fixture(t, ({ data }, n) => {
    if (data.status) return success();
    if (n === 2) throw Error('Lost response');
    return Response.json({ ...denied, duplicate: true });
  }, identity => notices.push(identity.accountId));
  f.wb.bound(a);
  f.wb.assistantMessage(owner(a), { ...user, usage: { input: 5, output: 2 } });
  await f.wb.flush();
  assert.deepEqual(notices, []);
  f.advance(1000);
  await Promise.all([f.wb.flush(), f.wb.flush()]);
  assert.deepEqual(notices, [a.accountId]);
  assert.equal(f.calls[1].body, f.calls[2].body);
});

test('only an applied binding with the precise native grant can reuse a durable phone space', async t => {
  const f = fixture(t, ({ data }) => Response.json({ ok: true, applied: data.robot_id !== 'refused' }));
  const first = bind('first');
  const later = (account, delta) => ({ ...bind(account), savedAt: new Date(start + delta).toISOString() });
  const key = b => f.wb.storageKey(owner(b));
  f.wb.bound(first);
  await f.wb.flush();
  const original = key(first);
  assert.equal(original, owner(first).sessionKey);
  for (const change of [{ senderId: 'not-owner' }, { savedAt: 'other' }]) {
    assert.notEqual(key({ ...first, ...change }), original);
  }
  const refused = later('refused', 1);
  f.wb.bound(refused);
  await f.wb.flush();
  assert.notEqual(key(refused), original);
  assert.equal(key(first), original);
  const renewed = { ...later('renewed', 5), mobile: '0086' + first.mobile };
  f.wb.bound(renewed);
  assert.notEqual(key(renewed), original);
  await f.wb.flush();
  assert.equal(key(renewed), original);
  assert.notEqual(key(first), original);
  const late = later('older', 2);
  f.wb.bound(late);
  await f.wb.flush();
  f.restart();
  assert.notEqual(key(late), original);
  assert.equal(key(renewed), original);
  f.wb.expired(renewed);
  assert.notEqual(key(renewed), original);
  assert.notEqual(key(first), original);
  assert.notEqual(key({ ...first, savedAt: 'public-reauthorization' }), original);
  assert.equal(key(bind('public')), owner(bind('public')).sessionKey);
});

test('unbind matches a confirmed event, phone and public robot digest and survives a service restart', async t => {
  const f = fixture(t);
  const a = bind('a'.repeat(140)), b = bind('second');
  f.wb.bound(a);
  f.wb.bound(b);
  await f.wb.flush();
  const [first, second] = f.calls.map(c => c.data);
  const input = { mobile: '0086' + a.mobile, robot_id: first.robot_id, binding_event_id: first.event_id };
  assert.match(input.robot_id, /^wx:/u);
  assert.equal(f.wb.unbindTarget({ ...input, binding_event_id: second.event_id }), undefined);
  assert.equal(f.wb.unbindTarget(input).accountId, a.accountId);
  f.wb.unbound(input);
  f.restart();
  f.wb.unbound(input);
  assert.equal(f.wb.unbindTarget(input).status, 'unbound');
  assert.equal(f.wb.unbindTarget({ ...input, robot_id: second.robot_id, binding_event_id: second.event_id }).status, 'bound');
  await f.wb.flush();
  assert.deepEqual(f.calls.map(c => c.data.status), ['bound', 'bound', 'unbound']);
  assert.equal(f.calls[2].data.robot_id, first.robot_id);
  assert.notEqual(f.calls[2].data.event_id, first.event_id);
});

test('timeouts, 503 and duplicate acknowledgments keep the exact bytes after reopening', async t => {
  const f = fixture(t, (_, n) => {
    if (n === 1) throw Error('connection closed ' + token);
    if (n === 2 || n === 4) return new Response('', { status: 503 });
    return Response.json({ ok: true, duplicate: true, applied: true });
  });
  const link = bind('retry');
  f.wb.bound(link);
  f.wb.userMessage(owner(link), user);
  await f.wb.flush();
  f.restart();
  f.advance(999);
  await f.wb.flush();
  assert.equal(f.calls.length, 1);
  for (const wait of [1, 3000, 1000]) { f.advance(wait); await f.wb.flush(); }
  assert.equal(f.calls.length, 5);
  assert.equal(new Set(f.calls.slice(0, 3).map(v => v.body)).size, 1);
  assert.equal(f.calls[3].body, f.calls[4].body);
  assert.equal(f.calls[4].data.message_time, start);
  assert.deepEqual(f.warnings, []);
});

test('a stale, refused or malformed binding never releases messages and other robots continue', async t => {
  const f = fixture(t, ({ data }) => {
    if (data.robot_id === 'inactive') return Response.json({ ok: true, duplicate: true, applied: false });
    if (data.robot_id === 'incomplete') return Response.json({ ok: true });
    if (data.robot_id === 'unauthorized') return Response.json({ message: data.mobile }, { status: 401 });
    if (data.robot_id === 'conflict') return new Response('', { status: 409 });
    return success();
  });
  for (const id of ['inactive', 'incomplete', 'unauthorized', 'conflict', 'working']) {
    f.wb.bound(bind(id));
    f.wb.userMessage(owner(bind(id)), user);
  }
  await f.wb.flush();
  f.wb.userMessage(owner(bind('inactive')), { ...user, id: 'second' });
  await f.wb.flush();
  assert.deepEqual(f.calls.filter(v => v.data.role).map(v => v.data.robot_id), ['working']);
  assert.equal(f.calls.length, 6);
  assert.match(f.warnings.join(' '), /401/);
  assert.ok(!f.warnings.join(' ').includes(bind('one').mobile));
});

test('removal, token expiry and rebind follow pending messages in order with a new conversation', async t => {
  const a = bind('one'), b = bind('two');
  const f = fixture(t);
  const dir = join(f.stateDirectory, 'openclaw-weixin');
  const index = join(dir, 'accounts.json');
  mkdirSync(join(dir, 'accounts'), { recursive: true });
  for (const link of [a, b]) {
    f.wb.bound(link);
    writeFileSync(join(dir, 'accounts', link.accountId + '.json'), JSON.stringify({ userId: link.senderId, savedAt: link.savedAt }));
  }
  writeFileSync(index, '["two"]');
  await f.wb.reconcile(() => false);
  f.wb.userMessage(owner(a), user);
  unlinkSync(join(dir, 'accounts', 'one.json'));
  await f.wb.reconcile(id => id === 'two');
  await f.wb.reconcile(() => true);
  f.wb.userMessage(owner(b), user);
  f.wb.userMessage(owner(a), { ...user, id: 'after-unbound' });
  f.advance(10);
  const newer = { ...bind('one', '3'), savedAt: new Date(start + 10).toISOString() };
  f.wb.bound(newer);
  f.wb.userMessage(owner(a), { ...user, id: 'old' });
  f.wb.userMessage(owner(newer), user);
  await f.wb.flush();
  const one = f.calls.map(c => c.data).filter(c => c.robot_id === 'one');
  assert.deepEqual(one.map(e => e.status ?? e.role), ['bound', 'user', 'unbound', 'bound', 'user']);
  assert.equal(one[2].event_time, start + 1);
  assert.equal(new Set(one.map(e => e.event_id).filter(Boolean)).size, 3);
  assert.notEqual(one[1].conversation_id, one[4].conversation_id);
  assert.equal(one[4].mobile, newer.mobile);
  assert.deepEqual(f.calls.filter(c => c.data.robot_id === 'two').map(c => c.data.status), ['bound', 'expired']);
});

test('rescan expires only the exact old robot authorization once and keeps its original mobile', async t => {
  const f = fixture(t);
  const old = bind('old');
  const next = { ...bind('new', '2'), senderId: old.senderId };
  const { accountId, senderId, savedAt } = old;
  const proof = { accountId, senderId, savedAt };
  f.wb.bound(old);
  f.wb.bound(next);
  await f.wb.flush();
  f.wb.expired({ ...proof, accountId: 'missing' });
  f.wb.expired({ ...proof, senderId: 'other' });
  f.wb.expired({ ...proof, savedAt: new Date(start - 1).toISOString() });
  await f.wb.flush();
  assert.equal(f.calls.length, 2);
  f.wb.expired(proof);
  f.wb.expired(proof);
  f.advance(10);
  f.wb.userMessage(owner(old), user);
  f.wb.userMessage(owner(next), user);
  await f.wb.flush();
  assert.deepEqual(f.calls.slice(2).map(({ data }) => [data.robot_id, data.status ?? data.role, data.mobile]), [
    [old.accountId, 'expired', old.mobile], [next.accountId, 'user', next.mobile],
  ]);
});

test('a newer login within a single status check interval closes the old conversation first', async t => {
  const f = fixture(t);
  const first = bind('one');
  const next = { ...bind('one', '2'), savedAt: new Date(start + 500).toISOString() };
  f.wb.bound(first);
  f.wb.userMessage(owner(first), user);
  f.advance(500);
  f.wb.bound(next);
  f.advance(10);
  f.wb.userMessage(owner(first), { content: 'late item' });
  f.wb.userMessage(owner(next), user);
  await f.wb.flush();
  const data = f.calls.map(c => c.data);
  assert.deepEqual(data.map(d => d.status ?? d.role), ['bound', 'user', 'expired', 'bound', 'user']);
  assert.deepEqual(data.map(d => d.mobile), [first.mobile, first.mobile, first.mobile, next.mobile, next.mobile]);
  assert.ok(data[2].event_time < data[3].event_time);
  assert.notEqual(data[1].conversation_id, data[4].conversation_id);
  assert.throws(() => f.wb.bound(first));
});

test('only valid content and credential-free HTTPS media leave the host', async t => {
  const f = fixture(t), a = bind('x'.repeat(150));
  f.wb.bound(a);
  const send = item => f.wb.userMessage(owner(a), item);
  for (const content of [token, 'Bearer mock', '验证码是123456', '密钥: abc12345', '123456', 'x'.repeat(65536), '云'.repeat(21846)]) send({ content });
  for (const mediaUrl of ['C:\\Users\\x\\photo.png', 'http://example.invalid/1', 'https://a:b@example.invalid/1',
    'https://example.invalid/1#test', 'https://example.invalid/a?signature=abc', 'https://example.invalid/a?access_token=1']) {
    send({ type: 'image', mediaUrl });
  }
  send({ time: start - 1, content: 'earlier' });
  send({ time: start + 300001, content: 'later' });
  for (const type of ['image', 'file', 'voice', 'video']) send({ type, mediaUrl: 'https://media.example.invalid/' + type });
  await f.wb.flush();
  assert.deepEqual(f.calls.slice(1).map(c => c.data.message_type), ['image', 'file', 'voice', 'video']);
  assert.ok(f.calls.every(c => c.data.robot_id.length <= 128 && c.data.robot_id === f.calls[0].data.robot_id));
  assert.ok(!JSON.stringify(f.warnings).includes(token));
});

test('raw input and attachment links keep only business fields, even when a local-only attachment has a caption', async t => {
  const f = fixture(t), a = bind('one');
  f.wb.bound(a);
  function receive(id, text, extra = {}) {
    recordWechatInput(f.wb, owner(a), {
      MessageSidFull: id, Timestamp: start, CommandBody: text.trim(), Body: text,
      BodyForAgent: 'internal', context_token: 'private', ReplyToBody: 'history', ...extra,
    });
  }
  receive('m1', '5000');
  receive('m2', '  查云南\n亲子团  ', { MediaPath: '/private/local.pdf', MediaType: 'application/pdf' });
  receive('m3', '[图片]', { MediaPath: '/private/local.jpg' });
  const media = ['https://example.invalid/photo1', 'https://example.invalid/photo2'];
  receive('m4', '[图片]', { MediaUrls: media });
  receive('m4', '[图片]', { MediaUrls: media });
  await f.wb.flush();
  const records = f.calls.slice(1).map(c => c.data);
  assert.deepEqual(records.map(r => r.content ?? r.media_url), ['5000', '  查云南\n亲子团  ', ...media]);
  assert.ok(records.every(r => r.role === 'user'));
  assert.equal(new Set(records.map(r => r.message_id)).size, 4);
  assert.equal(new Set(records.map(r => r.conversation_id)).size, 1);
  assert.doesNotMatch(JSON.stringify(records), /private|internal|history|\[图片\]/u);
});

test('gateway service registers only with valid private configuration and runs on its scheduler', async t => {
  let service;
  const stateDirectory = directory(t, () => service?.stop());
  const file = join(stateDirectory, 'temporary');
  writeFileSync(file, token);
  const jobs = new Map(), warnings = [], calls = [];
  const api = { registerService: s => { service = s; }, logger: { warn: value => warnings.push(value) } };
  const cfg = { MASK_WORKBENCH_ORIGIN: origin, MASK_WORKBENCH_TOKEN_FILE: file };
  assert.equal(registerWorkbench(api, { stateDirectory }, {}), undefined);
  const invalid = registerWorkbench(api, { stateDirectory }, { ...cfg, MASK_WORKBENCH_ORIGIN: 'http://example.invalid' });
  assert.equal((await invalid.quota(owner(bind('one')))).status, 'unavailable');
  assert.equal(service, undefined);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return url.endsWith('/quota') ? Response.json(allowed) : success();
  });
  const wb = registerWorkbench(api, { stateDirectory }, cfg);
  const ctx = { scheduler: { signal: t.signal, schedule: job => jobs.set(job.id, job) }, logger: api.logger };
  assert.equal(wb.bound, undefined);
  assert.equal((await wb.quota(owner(bind('one')))).status, 'unavailable');
  service.start(ctx);
  wb.bound(bind('one'));
  await jobs.get('callbacks').run();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], origin + '/api/mask/robot/bind');
  const tools = registerWorkbench({ ...api, registerService() {} }, { stateDirectory }, cfg);
  const prior = tools.storageKey(owner(bind('one')));
  assert.equal(prior, owner(bind('one')).sessionKey);
  service.stop();
  assert.equal(wb.bound, undefined);
  assert.notEqual(tools.storageKey(owner(bind('one'))), prior);
  service.start(ctx);
  assert.equal(tools.storageKey(owner(bind('one'))), prior);
  wb.userMessage(owner(bind('one')), user);
  await jobs.get('callbacks').run();
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], origin + '/api/mask/robot/message');
  tools.assistantMessage(owner(bind('one')), { id: 'turn', content: '收到', usage: { input: 12, output: 3 } });
  await jobs.get('callbacks').run();
  assert.equal(calls[2][1].role, 'assistant');
  assert.equal(calls[2][1].usage.total_tokens, 15);
  assert.equal((await tools.quota(owner(bind('one')))).status, 'allow');
  assert.equal(calls[3][0], origin + '/api/mask/robot/quota');
  wb.expired(bind('one'));
  await jobs.get('callbacks').run();
  assert.equal(calls[4][1].status, 'expired');
  assert.ok(!warnings.join(' ').includes(token));
});
