import test from 'node:test';
import assert from 'node:assert/strict';
import { MNEMONICS, people, runCeremony } from './helpers.mjs';
import { reduce } from '../src/state.mjs';
import { propose, reject, approve } from '../src/participant.mjs';
import { makeProposalBody } from '../src/proposals.mjs';
import { Session, TOPUP_FEE_ALLOWANCE } from '../src/app.mjs';

const ps = people(5);
const ROOM = 'flow-room';
const { cid, state, messages } = runCeremony(ps, { room: ROOM });
const keys = state.ceremonies[cid].result.keys;
const next = runCeremony(ps, { room: 'next-room', keys: [{ slot: 'master', keyId: 4, purpose: 'AUTHENTICATION', securityLevel: 'MASTER' }, { slot: 'high', keyId: 5, purpose: 'AUTHENTICATION', securityLevel: 'HIGH' }] });
const ID = '7nVXwBc8CH98WmLBHWbE3QooBhEdw5j6Eqie3MN39fKY';
const OTHER = '59FD7p2aXNV9AskEQM8JQ47BiM8rJjXhiPXBfwBMJfTX';
const transfer = { type: 'credit-transfer', userFeeIncrease: 0, identityId: ID, recipientId: OTHER, amount: '1000', nonce: '1', signer: { keyId: keys.transfer.keyId, cid, slot: 'transfer' } };

async function proposal() {
  const msgs = [...messages, propose(ps[0].keys, ROOM, await makeProposalBody('testnet', transfer))];
  return { msgs, id: Object.keys(reduce(msgs).proposals)[0] };
}

const summary = (msgs, id, me = ps[0]) => {
  const s = reduce(msgs);
  return Session.prototype.proposalSummary.call({ keys: me.keys }, s, s.proposals[id]);
};

test('a proposal lists which ceremony members rejected it, and whether I did', async () => {
  const { msgs, id } = await proposal();
  msgs.push(reject(ps[1].keys, ROOM, id, 'no'), reject(ps[2].keys, ROOM, id, 'no'));
  const out = summary(msgs, id, ps[1]);
  assert.deepEqual(out.requirements[0].rejected.sort(), [2, 3]);
  assert.equal(out.rejectedByMe, true);
  assert.equal(summary(msgs, id, ps[3]).rejectedByMe, false);
  assert.equal(out.requirements[0].threshold, 3);
  assert.equal(out.status, 'collecting');
});

test('a member who signed and then rejected still counts as a signature, not a rejection', async () => {
  const { msgs, id } = await proposal();
  msgs.push(approve(ps[1].seed, ps[1].keys, ROOM, reduce(msgs), id), reject(ps[1].keys, ROOM, id, 'changed my mind'));
  assert.deepEqual(summary(msgs, id).requirements[0].rejected, []);
});

function session() {
  const s = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' });
  const identities = { [OTHER]: { id: OTHER } };
  const sdk = { identities: { balance: async () => 5000n, fetch: async (x) => identities[x] ?? null } };
  Object.assign(s, {
    sync: async () => {},
    identity: () => ({ identityId: ID, network: 'testnet', keys: Object.fromEntries(Object.values(keys).map((k) => [k.keyId, { keyId: k.keyId, cid, slot: k.slot, securityLevel: k.securityLevel }])) }),
    ceremony: (c) => (c === next.cid ? next.state.ceremonies[next.cid] : state.ceremonies[cid]),
    chainContext: async () => ({ sdk, nonce: 0n, revision: 1n, protocolVersion: 15 }),
    propose: async (network, intent) => ({ network, intent }),
  });
  return s;
}

test('a transfer or withdrawal is refused before anyone signs when it cannot go through', async () => {
  const s = session();
  await assert.rejects(s.prepare('credit-transfer', { recipientId: 'nope', amount: '10', signer: 'transfer' }), /not an identity id/);
  await assert.rejects(s.prepare('credit-transfer', { recipientId: ID, amount: '10', signer: 'transfer' }), /this identity itself/);
  await assert.rejects(s.prepare('credit-transfer', { recipientId: OTHER, amount: '0', signer: 'transfer' }), /more than zero/);
  await assert.rejects(s.prepare('credit-transfer', { recipientId: OTHER, amount: '5000', signer: 'transfer' }), /holds 5000 credits/);
  await assert.rejects(s.prepare('credit-transfer', { recipientId: 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec', amount: '10', signer: 'transfer' }), /no identity GWRS/);
  const ok = await s.prepare('credit-transfer', { recipientId: OTHER, amount: '10', signer: 'transfer' });
  assert.equal(ok.intent.amount, '10');
  await assert.rejects(s.prepare('credit-withdrawal', { toAddress: 'XnmSLA4cEwUYzzk9cRLQHgAYcBCYF4ZZ36', amount: '2000', signer: 'transfer' }), /not a Testnet Core address/);
  await assert.rejects(s.prepare('credit-withdrawal', { toAddress: 'yfPJczaCSeqsYgNFbFhaLw81ZGU5MHdRHv', amount: '1500', signer: 'transfer' }), /whole duffs/);
  const w = await s.prepare('credit-withdrawal', { toAddress: 'yfPJczaCSeqsYgNFbFhaLw81ZGU5MHdRHv', amount: '2000', signer: 'transfer' });
  assert.equal(w.intent.outputAddress, 'yfPJczaCSeqsYgNFbFhaLw81ZGU5MHdRHv');
});

test('a key change follows Platform\'s master key rule before anyone signs', async () => {
  const s = session();
  const add = (...slots) => slots.map((slot) => ({ cid: next.cid, slot }));
  await assert.rejects(s.prepare('identity-update', { addKeys: add('master'), disableKeyIds: [2] }), /only while disabling the old one/);
  await assert.rejects(s.prepare('identity-update', { addKeys: add('master', 'high'), disableKeyIds: [] }), /only while disabling the old one/);
  const rotated = await s.prepare('identity-update', { addKeys: add('master', 'high'), disableKeyIds: [0, 2] });
  assert.deepEqual(rotated.intent.addKeys.map((k) => k.keyId), [4, 5]);
  await assert.rejects(s.prepare('identity-update', { addKeys: [], disableKeyIds: [0] }), /only while adding a new one/);
  await assert.rejects(s.prepare('identity-update', { addKeys: [], disableKeyIds: [] }), /at least one key/);
  await assert.rejects(s.prepare('identity-update', { addKeys: [], disableKeyIds: [9] }), /no enabled key 9/);
  const ok = await s.prepare('identity-update', { addKeys: [], disableKeyIds: [2] });
  assert.deepEqual(ok.intent.disableKeyIds, [2]);
});

const LANDED = 10n + 20000000n * 1000n - TOPUP_FEE_ALLOWANCE;

function topUpSession({ broadcast, balances, wait = async () => {} }) {
  const s = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' });
  const used = [];
  const reads = [...balances];
  const sdk = {
    identities: { fetch: async () => ({ id: ID }), balance: async () => (reads.length > 1 ? reads.shift() : reads[0]) },
    stateTransitions: { broadcastStateTransition: broadcast, waitForResponse: wait },
  };
  Object.assign(s, {
    pollMs: 1,
    settleMs: 40,
    sync: async () => {},
    identity: () => ({ identityId: ID, network: 'testnet', keys: {} }),
    sdk: async () => sdk,
    assetLock: async () => ({ index: 2, duffs: 20000000, txid: '4fef4dde120ee8e24d0c8d020eb0e9ab38a6d7b77ccbe0866efb596f38ecdc1d', vout: 0, coreChainLockedHeight: 1594732, markUsed: (by) => used.push(by) }),
  });
  return { s, used };
}

test('a top-up whose lock Platform already consumed is marked used and says nothing was added from it', async () => {
  const { s, used } = topUpSession({ broadcast: async () => { throw new Error('Asset lock transaction 4fef… output 0 already completely used'); }, balances: [10n] });
  await assert.rejects(s.topUp({ identityId: ID, duffs: 20000000 }), /already added to an identity earlier, so it is now marked used and nothing was added from it this time/);
  assert.deepEqual(used, ['topup:consumed']);
  const other = topUpSession({ broadcast: async () => { throw new Error('Asset lock transaction 4fef… output 0 already completely used'); }, balances: [10n, 10n + 100000000n] });
  await assert.rejects(other.s.topUp({ identityId: ID, duffs: 20000000 }), /nothing was added from it this time/);
  assert.deepEqual(other.used, ['topup:consumed']);
  const resent = topUpSession({ broadcast: async () => { throw new Error('Asset lock transaction 4fef… output 0 already completely used'); }, balances: [10n, 10n, LANDED] });
  assert.equal((await resent.s.topUp({ identityId: ID, duffs: 20000000 })).balanceAfter, LANDED);
  assert.deepEqual(resent.used, [`topup:${ID}`]);
  for (const refusal of ['Asset lock transaction 4fef… output 0 only has 5 credits left out of 10 initial credits on the asset lock but needs 9 credits to start processing', 'Asset lock transaction 4fef… is trying to be replayed and will be discarded']) {
    const dead = topUpSession({ broadcast: async () => { throw new Error(refusal); }, balances: [10n] });
    await assert.rejects(dead.s.topUp({ identityId: ID, duffs: 20000000 }), /would refuse it again, so it is set aside.*next top-up locks new funds/);
    assert.deepEqual(dead.used, ['topup:refused']);
  }
});

test('a top-up that lands is marked used; one whose balance never rises names its lock and how to retry it', async () => {
  const ok = topUpSession({ broadcast: async () => {}, balances: [10n, 10n, LANDED] });
  const out = await ok.s.topUp({ identityId: ID, duffs: 20000000 });
  assert.equal(out.balanceAfter, LANDED);
  const moved = topUpSession({ broadcast: async () => {}, balances: [10n, LANDED] });
  let locked = 0;
  Object.assign(moved.s, { reusableTopUpLock: () => null, assetLock: async () => { locked++; } });
  await assert.rejects(moved.s.topUp({ identityId: ID, duffs: 20000000, reuseTxid: 'ab'.repeat(32) }), /no longer waiting to be added, so nothing was spent/);
  assert.equal(locked, 0);
  const tiny = topUpSession({ broadcast: async () => {}, balances: [10n] });
  tiny.s.assetLock = async () => ({ index: 2, duffs: 40000, txid: 'ab'.repeat(32), vout: 0, markUsed: (by) => tiny.used.push(by) });
  await assert.rejects(tiny.s.topUp({ identityId: ID, duffs: 40000 }), /balance has not risen yet/);
  assert.deepEqual(tiny.used, []);
  const short = topUpSession({ broadcast: async () => {}, balances: [10n, LANDED - 1n] });
  await assert.rejects(short.s.topUp({ identityId: ID, duffs: 20000000 }), /balance has not risen yet/);
  assert.deepEqual(short.used, []);
  assert.deepEqual(ok.used, [`topup:${ID}`]);
  const stuck = topUpSession({ broadcast: async () => {}, balances: [10n] });
  await assert.rejects(stuck.s.topUp({ identityId: ID, duffs: 20000000 }), /asset lock 4fef4dde.*20000000 duffs.*run the same top-up again with --duffs 20000000, or dti identity topup --identity 7nVX\w+ --index 2$/);
  const hosted = topUpSession({ broadcast: async () => {}, balances: [10n] });
  Object.assign(hosted.s, { forgetsLocks: true, relay: 'https://multisig.dashhq.org', data: { room: 'm_abc' }, identity: () => ({ identityId: ID, network: 'mainnet', keys: {} }) });
  await assert.rejects(hosted.s.topUp({ identityId: ID, duffs: 20000000 }), /before this page is reloaded or locked.*reloaded or locked, use the command-line tool with the same phrase \(add --passphrase-file FILE.*\): dti room join m_abc --name YOUR_NAME_IN_THE_GROUP --relay https:\/\/multisig\.dashhq\.org, then dti identity topup --identity 7nVX\w+ --index 2 --confirm-mainnet$/);
  assert.deepEqual(stuck.used, []);
  const refused = topUpSession({ broadcast: async () => { throw new Error('some network failure'); }, balances: [10n] });
  await assert.rejects(refused.s.topUp({ identityId: ID, duffs: 20000000 }), /may not have taken the top-up of asset lock 4fef4dde.*some network failure.*if it did not rise, to retry/);
  assert.deepEqual(refused.used, []);
  const unconfirmed = topUpSession({ broadcast: async () => { throw new Error('timeout waiting for the result'); }, balances: [10n, 10n, LANDED] });
  assert.equal((await unconfirmed.s.topUp({ identityId: ID, duffs: 20000000 })).balanceAfter, LANDED);
  assert.deepEqual(unconfirmed.used, [`topup:${ID}`]);
});

test('a top-up does not wait on a result that never comes: the balance decides', async () => {
  const never = () => new Promise(() => {});
  const risen = topUpSession({ broadcast: async () => {}, wait: never, balances: [10n, 10n, LANDED] });
  risen.s.settleMs = 60000;
  const started = Date.now();
  assert.equal((await risen.s.topUp({ identityId: ID, duffs: 20000000 })).balanceAfter, LANDED);
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(risen.used, [`topup:${ID}`]);
  const silent = topUpSession({ broadcast: async () => {}, wait: never, balances: [10n] });
  await assert.rejects(silent.s.topUp({ identityId: ID, duffs: 20000000 }), /may not have taken the top-up of asset lock 4fef4dde.*timed out waiting for Platform to confirm the top-up.*if it did not rise, to retry/);
  assert.deepEqual(silent.used, []);
});

test('a top-up retried with the same amount reuses the journaled lock instead of building another', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = process.env.DTI_HOME;
  process.env.DTI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dti-topup-'));
  t.after(() => { fs.rmSync(process.env.DTI_HOME, { recursive: true, force: true }); if (home === undefined) delete process.env.DTI_HOME; else process.env.DTI_HOME = home; });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network in this test'); });
  const s = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' });
  const rec = { kind: 'topup', index: 3, duffs: 20000000, txid: 'ab'.repeat(32), vout: 0, state: 'chainlocked', coreChainLockedHeight: 100 };
  s.assetLockJournal('testnet').update((all) => { all['topup/3'] = rec; });
  assert.deepEqual(s.reusableTopUpLock('testnet', 20000000), { txid: rec.txid, index: 3, duffs: 20000000, sent: true });
  assert.equal(s.reusableTopUpLock('testnet', 10000000), null);
  const lock = await s.assetLock('testnet', { duffs: 20000000, kind: 'topup' });
  assert.equal(lock.index, 3);
  assert.equal(lock.txid, rec.txid);
  lock.markUsed('topup:consumed');
  assert.equal(s.reusableTopUpLock('testnet', 20000000), null);
  await assert.rejects(s.assetLock('testnet', { duffs: 20000000, kind: 'topup' }), /no network in this test|Insight/);
  s.assetLockJournal('testnet').update((all) => {
    all['topup/7'] = { ...rec, index: 7, txid: 'cd'.repeat(32), state: 'built' };
    all['topup/5'] = { ...rec, index: 5, txid: 'ef'.repeat(32), state: 'built' };
    all['topup/4'] = { ...rec, index: 4, txid: '12'.repeat(32), abandoned: 'rejected' };
  });
  assert.deepEqual(s.reusableTopUpLock('testnet', 20000000), { txid: 'ef'.repeat(32), index: 5, duffs: 20000000, sent: false });
});
