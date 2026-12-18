import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dashcore from '@dashevo/dashcore-lib';
import { MNEMONICS, people, runCeremony } from './helpers.mjs';
import { BinaryReader, BinaryWriter } from '@bufbuild/protobuf/wire';
import { approve } from '../src/participant.mjs';
import { Session } from '../src/app.mjs';
import { openRoom, addMessages } from '../src/store.mjs';
import { buildTransition, validateIntent } from '../src/platform/transitions.mjs';
import * as core from '../src/platform/core.mjs';

const { Transaction, Script, Address } = dashcore;
const NET = 'testnet';
const ROOM = 'recovery-room';
const ps = people(3);
const { cid, state, messages } = runCeremony(ps, { room: ROOM, threshold: 2, network: NET });
const funder = ps[0];
const funding = core.fundingAccount(funder.seed, NET);
const p2pkh = (address) => Script.buildPublicKeyHashOut(Address.fromString(address, 'testnet')).toHex();

let coin = 0;
function fundingCoin(satoshis) {
  const tx = new Transaction().from({ txId: (++coin).toString(16).padStart(64, '0'), outputIndex: 0, script: p2pkh(funding.address), satoshis: satoshis + 1000 }).to(funding.address, satoshis);
  return { txid: tx.id, vout: 0, satoshis, confirmations: 6, rawtx: tx.serialize(true), scriptPubKey: p2pkh(funding.address) };
}

function lockTx(kind, index, duffs) {
  const credit = (kind === 'registration' ? core.registrationKey : core.topUpKey)(funder.seed, NET, index);
  const built = core.buildAssetLock({ network: NET, funding, utxoList: [fundingCoin(duffs + 50000)], creditAddress: credit.address, duffs });
  return { ...built, kind, index, duffs };
}

function fakeChain({ locks = [], fillers = 0, utxos = [], evicted = new Set(), instant = false } = {}) {
  const raw = new Map();
  const history = [];
  for (let i = 0; i < fillers; i++) history.push({ txid: `f${i}`.padStart(64, '0'), blockheight: 50 });
  for (const l of locks) {
    raw.set(l.txid, l.rawtx);
    history.push({ txid: l.txid, type: 8, blockheight: 100 });
  }
  for (const u of utxos) raw.set(u.txid, u.rawtx);
  const sent = [];
  let feed, filter;
  let mined = false;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/masternodes') return Response.json({ data: instant ? [{ address: '68.67.122.7:19999', status: 'ENABLED', versionCheck: 'success', platformHTTPPort: 1443 }] : [] });
    if (u.pathname.endsWith('/getBestBlockHeight')) return new Response(frame([8, 100]));
    if (u.pathname.endsWith('/subscribeToTransactionsWithProofs')) {
      const request = new BinaryReader(init.body.subarray(5));
      assert.equal(request.uint32(), 10);
      const bloom = new BinaryReader(request.bytes());
      assert.equal(request.uint32(), 24);
      assert.equal(request.uint32(), 98);
      const fields = {};
      while (bloom.pos < bloom.len) {
        const [field, wire] = bloom.tag();
        fields[field] = wire === 2 ? Array.from(bloom.bytes()) : bloom.uint32();
      }
      filter = new dashcore.BloomFilter({ vData: fields[1], nHashFuncs: fields[2], nTweak: fields[3], nFlags: fields[4] });
      return new Response(new ReadableStream({ start(controller) {
        feed = controller;
        feed.enqueue(frame([26, 0]));
      } }));
    }
    const p = u.pathname.replace(/^\/insight-api/, '');
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    let m;
    if ((m = p.match(/^\/addrs\/([^/]+)\/txs$/))) {
      assert.equal(m[1], funding.address);
      const from = Number(u.searchParams.get('from'));
      const to = Number(u.searchParams.get('to'));
      if (to - from > 50) return json({ error: 'range' }, 400);
      return json({ totalItems: history.length, from, to: Math.min(to, history.length), items: history.slice(from, to) });
    }
    if ((m = p.match(/^\/rawtx\/(\w+)$/))) return raw.has(m[1]) ? json({ rawtx: raw.get(m[1]) }) : json({}, 404);
    if (p === '/tx/send' && init.method === 'POST') {
      const { rawtx } = JSON.parse(init.body);
      const tx = new Transaction(rawtx);
      if (instant) {
        assert.ok(feed, 'subscribe before broadcast');
        assert.ok(filter.contains(Buffer.from(tx.id, 'hex')));
        assert.ok(filter.contains(Buffer.from(tx.id, 'hex').reverse()));
        for (const input of tx.inputs) assert.ok(filter.contains(input.toBufferWriter().toBuffer().subarray(0, 36)));
        const mock = mockInstantLock(rawtx);
        const batch = new BinaryWriter().tag(2, 2).fork().tag(1, 2).bytes(Uint8Array.of(0))
          .tag(1, 2).bytes(Buffer.from(instant === 'wrong' ? mock.replace(/.{64}(?=.{256}$)/, '00'.repeat(32)) : mock, 'hex')).join().finish();
        const message = frame(batch);
        feed.enqueue(message.subarray(0, 3));
        feed.enqueue(message.subarray(3, 18));
        feed.enqueue(message.subarray(18));
        feed.close();
      }
      sent.push(tx);
      raw.set(tx.id, rawtx);
      evicted.delete(tx.id);
      return json({ txid: tx.id });
    }
    if ((m = p.match(/^\/tx\/(\w+)$/))) return raw.has(m[1]) && !evicted.has(m[1]) ? json({ txid: m[1], blockheight: instant === true && !mined ? -1 : 100 }) : json({}, 404);
    if ((m = p.match(/^\/addr\/([^/]+)\/utxo$/))) return json(utxos.map(({ rawtx, scriptPubKey, ...x }) => ({ ...x, address: m[1] })));
    return json({ error: `unexpected ${p}` }, 500);
  };
  return { fetch, sent, mine: () => { mined = true; } };
}

function fakeSdk(existing = new Set()) {
  return {
    system: { status: async () => ({ toJSON: () => ({ chain: { coreChainLockedHeight: 200 } }) }) },
    identities: { fetch: async (id) => (existing.has(id) ? { id } : undefined) },
  };
}

function session(t, chain, sdk, home = fs.mkdtempSync(path.join(os.tmpdir(), 'dti-recovery-'))) {
  process.env.DTI_HOME = home;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', chain.fetch);
  const logs = [];
  const s = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR', log: (m) => logs.push(m) });
  s.sdks[NET] = Promise.resolve(sdk);
  s.data = openRoom(ROOM);
  addMessages(s.data, messages);
  return { s, logs, home };
}

const identityCreates = (s) => Object.values(s.state().proposals).filter((p) => p.body.intent.type === 'identity-create');

test('the identity id of an asset lock is the one the identity-create transition derives', async () => {
  const txid = lockTx('registration', 0, 200000).txid;
  const built = await buildTransition({
    type: 'identity-create',
    assetLockProof: { coreChainLockedHeight: 1234, txid, vout: 0, keyIndex: 0, funder: funder.keys.authPub },
    keys: Object.values(state.ceremonies[cid].result.keys).map((k) => ({ cid, slot: k.slot, keyId: k.keyId, purpose: k.purpose, securityLevel: k.securityLevel, publicKey: k.groupPublicKey })),
    userFeeIncrease: 0,
  });
  assert.equal(await core.assetLockIdentityId(txid, 0), built.derived.identityId);
});

test('a lock found on chain with no journal is resumed, not rebuilt, and history is paged', async (t) => {
  const lock = lockTx('registration', 0, 250000);
  const chain = fakeChain({ locks: [lock], fillers: 120, utxos: [fundingCoin(5000000)] });
  const { s, logs } = session(t, chain, fakeSdk());
  const out = await s.proposeIdentityCreate({ cid, duffs: 400000 });
  assert.equal(chain.sent.length, 0, 'no second asset lock is broadcast');
  const [p] = identityCreates(s);
  assert.equal(p.id, out.id);
  assert.deepEqual({ txid: p.body.intent.assetLockProof.txid, vout: p.body.intent.assetLockProof.vout, keyIndex: p.body.intent.assetLockProof.keyIndex }, { txid: lock.txid, vout: 0, keyIndex: 0 });
  assert.ok(logs.some((m) => m === `resuming an unused asset lock of 0.0025 tDASH from ${lock.txid}`), logs.join('\n'));
  const rec = s.assetLockJournal(NET).get()['registration/0'];
  assert.equal(rec.txid, lock.txid);
  assert.equal(rec.proposedBy, out.id);
});

test('used locks are skipped and a new lock takes the next index above every lock on chain', async (t) => {
  const used0 = lockTx('registration', 0, 200000);
  const used2 = lockTx('registration', 2, 200000);
  const topup = lockTx('topup', 0, 300000);
  const existing = new Set([await core.assetLockIdentityId(used0.txid, 0), await core.assetLockIdentityId(used2.txid, 0)]);
  const chain = fakeChain({ locks: [used0, used2, topup], utxos: [fundingCoin(5000000)] });
  const { s } = session(t, chain, fakeSdk(existing));
  const found = await s.findAssetLocks(NET);
  assert.deepEqual(found.map((l) => [l.kind, l.index, l.used]), [['registration', 0, true], ['registration', 2, true], ['topup', 0, null]]);
  const lock = await s.assetLock(NET, { duffs: 200000 });
  assert.equal(chain.sent.length, 1);
  assert.equal(lock.index, 3);
  assert.equal(chain.sent[0].extraPayload.creditOutputs[0].script.toHex(), p2pkh(core.registrationKey(funder.seed, NET, 3).address));
  await assert.rejects(s.assetLock(NET, { duffs: 200000, index: 2 }), /registration\/2 was already used/);
});

test('an earlier top-up lock is reported but not reused unless its index is given', async (t) => {
  const topup = lockTx('topup', 0, 300000);
  const chain = fakeChain({ locks: [topup], utxos: [fundingCoin(5000000)] });
  const { s, logs } = session(t, chain, fakeSdk());
  const fresh = await s.assetLock(NET, { duffs: 150000, kind: 'topup' });
  assert.equal(fresh.index, 1);
  assert.equal(chain.sent.length, 1);
  assert.ok(logs.some((m) => m.includes('top-up lock') && m.includes(topup.txid)));
  fs.rmSync(path.join(process.env.DTI_HOME, 'journal'), { recursive: true });
  const again = await s.assetLock(NET, { duffs: 150000, kind: 'topup', index: 0 });
  assert.deepEqual([again.txid, again.state, chain.sent.length], [topup.txid, 'chainlocked', 1]);
});

test('proposing again with the same asset lock returns the open proposal instead of posting another', async (t) => {
  const lock = lockTx('registration', 0, 250000);
  const chain = fakeChain({ locks: [lock] });
  const { s, logs, home } = session(t, chain, fakeSdk());
  const first = await s.proposeIdentityCreate({ cid, duffs: 250000 });
  const rerun = await s.proposeIdentityCreate({ cid, duffs: 250000 });
  fs.rmSync(path.join(home, 'journal'), { recursive: true });
  const fresh = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR', log: (m) => logs.push(m) });
  fresh.sdks[NET] = Promise.resolve(fakeSdk());
  fresh.data = s.data;
  const recovered = await fresh.proposeIdentityCreate({ cid });
  assert.deepEqual([rerun.id, rerun.existing, recovered.id, recovered.existing], [first.id, true, first.id, true]);
  assert.equal(identityCreates(s).length, 1);
  assert.equal(chain.sent.length, 0);
});

test('a journal record whose identity another member created is marked used and skipped', async (t) => {
  const lock = lockTx('registration', 0, 250000);
  const chain = fakeChain({ locks: [lock], utxos: [fundingCoin(5000000)] });
  const existing = new Set();
  const { s, logs } = session(t, chain, fakeSdk(existing));
  await s.assetLock(NET, { duffs: 250000 });
  existing.add(await core.assetLockIdentityId(lock.txid, 0));
  const next = await s.assetLock(NET, { duffs: 250000 });
  assert.equal(next.index, 1);
  assert.equal(chain.sent.length, 1);
  assert.match(s.assetLockJournal(NET).get()['registration/0'].usedBy, /^identity:/);
  assert.ok(logs.some((m) => m.includes('marked it used')));
});

test('locks too small for an identity, or skipped with newLock, are not resumed', async (t) => {
  const small = lockTx('registration', 0, 150000);
  const big = lockTx('registration', 1, 300000);
  const chain = fakeChain({ locks: [small, big], utxos: [fundingCoin(5000000)] });
  const { s, logs } = session(t, chain, fakeSdk());
  const fresh = await s.assetLock(NET, { duffs: 200000, newLock: true });
  assert.deepEqual([fresh.index, chain.sent.length], [2, 1]);
  assert.ok(logs.some((m) => m.includes(big.txid) && m.includes('a new lock was asked for')));
  fs.rmSync(path.join(process.env.DTI_HOME, 'journal'), { recursive: true });
  const resumed = await s.assetLock(NET, { duffs: 200000 });
  assert.equal(resumed.txid, big.txid);
  fs.rmSync(path.join(process.env.DTI_HOME, 'journal'), { recursive: true });
  const onlySmall = fakeChain({ locks: [small], utxos: [fundingCoin(5000000)] });
  t.mock.method(globalThis, 'fetch', onlySmall.fetch);
  const built = await s.assetLock(NET, { duffs: 200000 });
  assert.deepEqual([built.index, onlySmall.sent.length], [1, 1]);
  assert.ok(logs.some((m) => m.includes(small.txid) && m.includes('at least 200000 duffs')));
});

test('an explicit index far past the others still finds the lock there', async (t) => {
  const far = lockTx('registration', 100, 250000);
  const chain = fakeChain({ locks: [far], utxos: [fundingCoin(5000000)] });
  const { s } = session(t, chain, fakeSdk());
  const lock = await s.assetLock(NET, { duffs: 250000, index: 100 });
  assert.deepEqual([lock.txid, chain.sent.length], [far.txid, 0]);
});

test('a recovered lock that left the mempool is broadcast again', async (t) => {
  const lock = lockTx('registration', 0, 250000);
  const chain = fakeChain({ locks: [lock], evicted: new Set([lock.txid]) });
  const { s } = session(t, chain, fakeSdk());
  const out = await s.assetLock(NET, { duffs: 250000 });
  assert.deepEqual([out.txid, out.state, chain.sent.map((x) => x.id)], [lock.txid, 'chainlocked', [lock.txid]]);
});

test('without an address history from Insight no new lock is built', async (t) => {
  const chain = fakeChain({ utxos: [fundingCoin(5000000)] });
  const insight = chain.fetch;
  const { s } = session(t, { fetch: (url, init) => (String(url).includes('/addrs/') ? Promise.resolve(new Response('{}', { status: 404 })) : insight(url, init)) }, fakeSdk());
  await assert.rejects(s.assetLock(NET, { duffs: 200000 }), /cannot check it for earlier asset locks/);
  assert.equal(chain.sent.length, 0);
});

test('asset locks with many inputs pay at least the minimum relay fee', () => {
  const utxoList = Array.from({ length: 8 }, () => fundingCoin(100000));
  const built = core.buildAssetLock({ network: NET, funding, utxoList, creditAddress: core.registrationKey(funder.seed, NET, 0).address, duffs: 700000 });
  const tx = new Transaction(built.rawtx);
  const fee = 800000 - tx.outputs.reduce((a, o) => a + o.satoshis, 0);
  assert.equal(fee, built.fee);
  assert.ok(fee >= built.rawtx.length / 2, `fee ${fee} for ${built.rawtx.length / 2} bytes`);
  assert.equal(tx.outputs[0].satoshis, 700000);
  assert.equal(tx.outputs[1].script.toAddress('testnet').toString(), funding.address);
});

test('a journaled lock that left the mempool is sent again instead of waiting forever', async (t) => {
  const lock = lockTx('registration', 0, 250000);
  const chain = fakeChain({ locks: [lock], evicted: new Set([lock.txid]) });
  const { s, logs } = session(t, chain, fakeSdk());
  s.assetLockJournal(NET).update((all) => {
    all['registration/0'] = { kind: 'registration', index: 0, duffs: 250000, txid: lock.txid, vout: 0, state: 'broadcast', rawtx: lock.rawtx, fee: lock.fee };
  });
  const out = await s.assetLock(NET, { duffs: 300000 });
  assert.deepEqual([out.txid, out.state, chain.sent.map((x) => x.id)], [lock.txid, 'chainlocked', [lock.txid]]);
  assert.ok(logs.some((m) => /no longer known to the network/.test(m)));
});

test('a used journal lock is skipped for the next unused one, not a new lock', async (t) => {
  const first = lockTx('registration', 0, 250000);
  const second = lockTx('registration', 1, 250000);
  const chain = fakeChain({ locks: [first, second], utxos: [fundingCoin(5000000)] });
  const sdk = fakeSdk(new Set([await core.assetLockIdentityId(first.txid, 0)]));
  const { s } = session(t, chain, sdk);
  s.assetLockJournal(NET).update((all) => {
    for (const l of [first, second]) all[`registration/${l.index}`] = { kind: 'registration', index: l.index, duffs: 250000, txid: l.txid, vout: 0, state: 'broadcast', rawtx: l.rawtx, fee: l.fee };
  });
  const out = await s.assetLock(NET, { duffs: 250000 });
  assert.deepEqual([out.txid, chain.sent.length], [second.txid, 0]);
  assert.match(s.assetLockJournal(NET).get()['registration/0'].usedBy, /^identity:/);
});

test('a fresh InstantSend-locked payment, such as one from the faucet, can be locked before it confirms', async (t) => {
  const locked = { ...fundingCoin(300000000), confirmations: 0 };
  const pending = { ...fundingCoin(200000000), confirmations: 0 };
  const raw = new Map([[locked.txid, locked.rawtx], [pending.txid, pending.rawtx]]);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const p = new URL(url).pathname.replace(/^\/insight-api/, '');
    const json = (body) => new Response(JSON.stringify(body));
    let m;
    if ((m = p.match(/^\/addr\/([^/]+)\/utxo$/))) return json([locked, pending].map(({ rawtx, scriptPubKey, ...x }) => ({ ...x, address: m[1] })));
    if ((m = p.match(/^\/rawtx\/(\w+)$/))) return json({ rawtx: raw.get(m[1]) });
    if ((m = p.match(/^\/tx\/(\w+)$/))) return json({ txid: m[1], confirmations: 0, txlock: m[1] === locked.txid });
    return json({});
  });
  const list = await core.verifiedUtxos(NET, funding.address);
  assert.deepEqual(list.map((u) => u.txlock), [true, false]);
  const credit = core.registrationKey(funder.seed, NET, 0);
  const built = core.buildAssetLock({ network: NET, funding, utxoList: list, creditAddress: credit.address, duffs: 250000000 });
  assert.equal(new Transaction(built.rawtx).inputs[0].prevTxId.toString('hex'), locked.txid);
  assert.throws(() => core.buildAssetLock({ network: NET, funding, utxoList: list, creditAddress: credit.address, duffs: 350000000 }), /holds 300000000 spendable duffs/);
});

function frame(payload) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, Buffer.from(payload)]);
}

function mockInstantLock(rawtx) {
  const tx = new Transaction(rawtx);
  return new dashcore.InstantLock({
    version: 1, txid: tx.id, cyclehash: 'ab'.repeat(32), signature: '12'.repeat(96),
    inputs: tx.inputs.map((i) => ({ outpointHash: i.prevTxId.toString('hex'), outpointIndex: i.outputIndex })),
  }).toString();
}

test('an unmined InstantSend asset lock can be proposed, rebuilt and resumed without another spend', async (t) => {
  const chain = fakeChain({ instant: true, utxos: [fundingCoin(500000)] });
  const sdk = fakeSdk();
  const status = t.mock.method(sdk.system, 'status');
  const { s } = session(t, chain, sdk);
  const first = await s.proposeIdentityCreate({ cid, duffs: 250000 });
  const { intent } = identityCreates(s)[0].body;
  const proof = intent.assetLockProof;
  assert.equal(proof.instantLock, mockInstantLock(chain.sent[0].serialize(true)));
  assert.equal(proof.coreChainLockedHeight, undefined);
  assert.equal(first.derived.identityId, await core.assetLockIdentityId(proof.txid, 0));
  const review = await s.review(first.id, { online: false });
  assert.ok(review.ok, review.problems.join(', '));
  assert.equal((await s.proposeIdentityCreate({ cid })).id, first.id);
  assert.equal(chain.sent.length, 1);
  assert.equal(status.mock.callCount(), 0);
  const changed = (fields) => ({ ...intent, assetLockProof: { ...proof, ...fields } });
  assert.throws(() => validateIntent(changed({ coreChainLockedHeight: 2 })), /unexpected field/);
  assert.throws(() => validateIntent(changed({ rawtx: undefined })), /bad asset lock/);
  await assert.rejects(buildTransition(changed({ instantLock: '01feffffffff' })), /input count/);
  await assert.rejects(buildTransition(changed({ vout: 1 })), /wrong asset lock/);
  await assert.rejects(buildTransition(changed({ txid: 'cd'.repeat(32) })), /wrong asset lock/);
  await assert.rejects(buildTransition(changed({ instantLock: mockInstantLock(lockTx('registration', 1, 300000).rawtx) })), /does not match/);
});

test('a top-up can use a serialized InstantSend proof without a block', async (t) => {
  const chain = fakeChain({ instant: true, utxos: [fundingCoin(500000)] });
  const { s } = session(t, chain, fakeSdk());
  const proof = await s.assetLock(NET, { kind: 'topup', duffs: 250000 });
  assert.equal(proof.state, 'instantlocked');
  const identityId = await core.assetLockIdentityId('ac'.repeat(32), 0);
  const st = await core.topUpTransition({ network: NET, seed: funder.seed, index: proof.index, identityId, proof });
  assert.ok(Buffer.from(st.toBytes()).includes(Buffer.from(proof.instantLock, 'hex')));
});

test('a mismatched InstantSend proof falls back to the ChainLock for the same transaction', async (t) => {
  const chain = fakeChain({ instant: 'wrong', utxos: [fundingCoin(500000)] });
  const { s } = session(t, chain, fakeSdk());
  const proof = await s.assetLock(NET, { duffs: 250000 });
  assert.equal(proof.state, 'chainlocked');
  assert.equal(proof.coreChainLockedHeight, 200);
  assert.deepEqual(chain.sent.map((tx) => tx.id), [proof.txid]);
});

async function rejectedInstantRegistration(t, onReject) {
  const chain = fakeChain({ instant: true, utxos: [fundingCoin(500000)] });
  const sdk = fakeSdk();
  sdk.stateTransitions = { waitForResponse: async () => {}, broadcastStateTransition: async () => {
    onReject?.();
    throw new Error('10513 Instant lock proof signature is invalid');
  } };
  const { s } = session(t, chain, sdk);
  const first = await s.proposeIdentityCreate({ cid, duffs: 250000 });
  for (const p of ps.slice(0, 2)) await s.post([approve(p.seed, p.keys, ROOM, s.state(), first.id)]);
  return { s, first, chain };
}

test('an identity create whose outcome is unknown asks for neither a new lock nor a replacement proposal', async (t) => {
  const chain = fakeChain({ instant: true, utxos: [fundingCoin(500000)] });
  const sdk = fakeSdk();
  sdk.stateTransitions = { broadcastStateTransition: async () => {}, waitForResponse: async () => { throw Object.assign(new Error('Failed to wait for state transition result: 10513 Instant lock proof signature is invalid'), { name: 'Generic', code: -1 }); } };
  const { s } = session(t, chain, sdk);
  Object.assign(s, { pollMs: 1, settleMs: 40 });
  const first = await s.proposeIdentityCreate({ cid, duffs: 250000 });
  for (const p of ps.slice(0, 2)) await s.post([approve(p.seed, p.keys, ROOM, s.state(), first.id)]);
  const result = await s.execute(first.id);
  assert.equal(result.ok, false);
  assert.equal(result.unknown, true);
  assert.equal(result.replacement, undefined);
  assert.doesNotMatch(result.error, /new lock|ChainLock/);
  assert.match(result.error, /^Outcome unknown: the transaction was sent, but a proved read does not show the change yet/);
  assert.equal(identityCreates(s).length, 1);
  assert.equal(Object.values(s.assetLockJournal(NET).get()).some((r) => r.usedBy), false);
});

test('a ChainLock timeout preserves the original InstantSend rejection in the proposal history', async (t) => {
  const { s, first, chain } = await rejectedInstantRegistration(t, () => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 21 * 60 * 1000).mock.mockImplementationOnce(() => now);
  });
  const result = await s.execute(first.id);
  assert.equal(result.ok, false);
  assert.match(result.error, /10513 Instant lock proof signature is invalid/);
  assert.match(result.error, /was not confirmed within 20 minutes/);
  const { p } = s.findProposal(first.id);
  assert.equal(p.broadcasts.length, 1);
  assert.equal(p.lastBroadcastError, result.error);
  assert.equal(p.broadcasts[0].result.stHash, result.stHash);
  assert.equal(identityCreates(s).length, 1);
  assert.equal(chain.sent.length, 1);
});

test('an expired InstantSend proof needs new signatures for the same identity, never a new spend', async (t) => {
  const { s, first, chain } = await rejectedInstantRegistration(t);
  chain.mine();
  const result = await s.execute(first.id);
  assert.equal(result.ok, false);
  assert.ok(result.replacement);
  const { p } = s.findProposal(result.replacement);
  assert.equal(p.status, 'collecting');
  assert.equal(p.body.derived.identityId, first.derived.identityId);
  assert.equal(p.body.intent.assetLockProof.coreChainLockedHeight, 200);
  assert.equal((await s.proposeIdentityCreate({ cid })).id, result.replacement);
  assert.equal(chain.sent.length, 1);
});

test('a rejected InstantSend top-up can retry once with the same outpoint and a ChainLock', async (t) => {
  const chain = fakeChain({ instant: true, utxos: [fundingCoin(500000)] });
  const sdk = fakeSdk();
  const identityId = await core.assetLockIdentityId('ac'.repeat(32), 0);
  const { s } = session(t, chain, sdk);
  s.identity = () => ({ identityId, network: NET });
  let sends = 0;
  sdk.identities.fetch = async () => ({});
  sdk.identities.balance = async () => sends === 2 ? 250000000n : 0n;
  sdk.stateTransitions = { waitForResponse: async () => {}, broadcastStateTransition: async (st) => {
    if (++sends === 1) {
      chain.mine();
      throw new Error('InvalidInstantAssetLockProofSignatureError');
    }
    assert.ok(Buffer.from(st.toBytes()).includes(Buffer.from(chain.sent[0].id, 'hex').reverse()));
  } };
  assert.equal((await s.topUp({ identityId, duffs: 250000 })).balanceAfter, 250000000n);
  assert.equal(sends, 2);
  assert.equal(chain.sent.length, 1);
});
