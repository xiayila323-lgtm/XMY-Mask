import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWechatIdentityIndex } from '../plugins/xmy-mask-native/wechat-identities.mjs';

const channelId = 'openclaw-weixin';
const accountId = 'bot-test';
const alice = { channelId, accountId, fromUserId: 'Fixture-A@im.wechat', principalId: 'owner-a', bindingVersion: '1' };
const bob = { ...alice, fromUserId: 'Fixture-B@im.wechat', principalId: 'owner-b' };
const otherAlice = { ...alice, accountId: 'another-bot-test', fromUserId: 'Another-A@im.wechat' };
const nativeSession = ({ agentId, channel, accountId, peer }) =>
  ['agent', agentId, channel, accountId, peer.kind, peer.id.toLowerCase()].join(':');

function ingress({ accountId, fromUserId }, change = {}) {
  return {
    agentId: 'mask', channelId, accountId, fromUserId, chatType: 'direct',
    sessionKey: nativeSession({ agentId: 'mask', channel: channelId, accountId, peer: { kind: 'direct', id: fromUserId } }),
    ...change,
  };
}

const owners = new Map([alice, bob, otherAlice].map(binding => [ingress(binding).sessionKey, binding.principalId]));
function localIndex(now = () => 10) {
  return createWechatIdentityIndex({ buildAgentSessionKey: nativeSession, getSessionOwner: key => owners.get(key), now });
}

test('one Mask resolves independent native sessions and preserves the original WeChat recipient', () => {
  const index = localIndex();
  index.replace([alice, bob, otherAlice], { expiresAt: 100, revision: 1 });
  const a = index.resolve(ingress(alice));
  assert.equal(a.principalId, 'owner-a');
  assert.equal(a.fromUserId, 'Fixture-A@im.wechat');
  assert.equal(a.normalizedFromUserId, a.fromUserId);
  assert.equal(index.resolve(ingress(bob)).principalId, 'owner-b');
  assert.equal(index.resolve(ingress(alice, { principalId: 'owner-b' })).principalId, 'owner-a');
  assert.equal(index.resolve(ingress(otherAlice)).principalId, a.principalId);
  assert.notEqual(index.resolve(ingress(otherAlice)).sessionKey, a.sessionKey);
  assert.equal(index.resolve(ingress(alice, { sessionKey: ingress(bob).sessionKey })), undefined);
});

test('opaque recipients, other agents, non-direct traffic and missing runtime facts fail closed', () => {
  const index = localIndex();
  index.replace([alice], { expiresAt: 100, revision: 1 });
  for (const change of [
    { fromUserId: alice.fromUserId.toLowerCase() }, { fromUserId: ' ' + alice.fromUserId },
    { fromUserId: undefined }, { accountId: 'another-bot-test' }, { agentId: 'main' },
    { chatType: 'group' }, { channelId: 'some-other-channel' }, { sessionKey: undefined },
  ]) {
    assert.equal(index.resolve(ingress(alice, change)), undefined);
  }
  assert.equal(index.resolve(undefined), undefined);
});

test('the index rejects duplicated identities and aliases that collide in the native session key', () => {
  const index = localIndex();
  index.replace([alice], { expiresAt: 100, revision: 1 });
  assert.throws(() => index.replace([alice, { ...alice, principalId: bob.principalId }], { expiresAt: 100, revision: 2 }), /Duplicate/u);
  assert.equal(index.resolve(ingress(alice)), undefined);
  const alias = { ...bob, fromUserId: alice.fromUserId.toLowerCase() };
  assert.throws(() => index.replace([alice, alias], { expiresAt: 100, revision: 3 }), /session/u);
  assert.equal(index.resolve(ingress(alice)), undefined);
});

test('the authoritative expiry and a removed binding end access without reusing a previous snapshot', () => {
  let now = 10;
  const index = localIndex(() => now);
  index.replace([alice, bob], { expiresAt: 20, revision: 1 });
  index.replace([bob], { expiresAt: 30, revision: 2 });
  assert.throws(() => index.replace([alice, bob], { expiresAt: 20, revision: 1 }), /revision/u);
  assert.equal(index.resolve(ingress(alice)), undefined);
  assert.equal(index.resolve(ingress(bob)).bindingVersion, '1');
  now = 30;
  assert.equal(index.resolve(ingress(bob)), undefined);
  assert.throws(() => index.replace([bob], { expiresAt: 29, revision: 3 }), /expiry/u);
});

test('a revoked native session cannot be moved to another principal, including after a worker restart', () => {
  const index = localIndex();
  index.replace([alice], { expiresAt: 100, revision: 1 });
  index.replace([], { expiresAt: 100, revision: 2 });
  const rebound = { ...alice, principalId: bob.principalId };
  const alias = { ...rebound, fromUserId: rebound.fromUserId.toLowerCase() };
  for (const candidate of [rebound, alias]) {
    const restarted = localIndex();
    assert.throws(() => restarted.replace([candidate], { expiresAt: 100, revision: 3 }), /ownership/u);
    assert.equal(restarted.resolve(ingress(candidate)), undefined);
  }
  const unowned = { ...alice, fromUserId: 'unknown-fixture@im.wechat' };
  assert.throws(() => index.replace([unowned], { expiresAt: 100, revision: 3 }), /ownership/u);
});
