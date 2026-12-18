import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MNEMONICS, people, runCeremony } from './helpers.mjs';
import { approve, propose, recordBroadcast } from '../src/participant.mjs';
import { Session } from '../src/app.mjs';
import { openRoom, addMessages } from '../src/store.mjs';
import { makeProposalBody } from '../src/proposals.mjs';
import { envelopeId } from '../src/envelope.mjs';

const ROOM = 'execute-room';
const NET = 'testnet';
const ps = people(3);
const { cid, state, messages } = runCeremony(ps, { room: ROOM, threshold: 2, network: NET });
const keys = state.ceremonies[cid].result.keys;
const OWNER = '7nVXwBc8CH98WmLBHWbE3QooBhEdw5j6Eqie3MN39fKY';
const OTHER = '59FD7p2aXNV9AskEQM8JQ47BiM8rJjXhiPXBfwBMJfTX';
const contract = { documentSchemas: { note: { type: 'object', properties: { message: { type: 'string', maxLength: 280, position: 0 } }, required: ['message'], additionalProperties: false } } };
const create = { type: 'contract-create', ownerId: OWNER, identityNonce: '3', protocolVersion: 15, userFeeIncrease: 0, signer: { keyId: keys.critical.keyId, cid, slot: 'critical' }, contract };
const transfer = { type: 'credit-transfer', identityId: OWNER, recipientId: OTHER, amount: '1000', nonce: '5', userFeeIncrease: 0, signer: { keyId: keys.transfer.keyId, cid, slot: 'transfer' } };
const deadline = () => Object.assign(new Error('Failed to wait for state transition result: Dapi client error: transport error: grpc error: code: \'Deadline expired before operation could complete\', message: "request timed out after 29.950s: request timed out"'), { name: 'DapiClientError', code: -1 });
const refusal = () => Object.assign(new Error('Failed to broadcast: Identity 7nVX has invalid nonce 3: nonce already present in the identity'), { name: 'StateTransitionBroadcastError', code: 10701 });
const snapshot = () => Object.assign(new Error('the proof authenticates the affected state, not the execution of this transition'), { name: 'ExecutionNotProved', code: -1 });
const never = () => new Promise(() => {});

// A room holding one proposal signed by two of three members, and a Platform that the test scripts.
async function ready(t, intent, { broadcast = async () => {}, wait = async () => {}, chain }) {
  process.env.DTI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dti-execute-'));
  const home = process.env.DTI_HOME;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const s = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' });
  const sent = [];
  s.sdks[NET] = Promise.resolve({
    contracts: { fetch: async () => (chain.contract ? { ownerId: { toBase58: () => OWNER } } : undefined) },
    identities: { nonce: async () => chain.nonce ?? 0n, balance: async () => chain.balance ?? 0n },
    stateTransitions: { broadcastStateTransition: async (st) => { sent.push(st); await broadcast(chain); }, waitForResponse: () => wait(chain) },
  });
  Object.assign(s, { pollMs: 1, settleMs: 40, sync: async () => {} });
  s.data = openRoom(ROOM);
  const envelope = propose(ps[0].keys, ROOM, await makeProposalBody(NET, intent));
  const id = envelopeId(envelope);
  addMessages(s.data, [...messages, envelope]);
  for (const p of ps.slice(0, 2)) addMessages(s.data, [approve(p.seed, p.keys, ROOM, s.state(), id)]);
  assert.equal(s.findProposal(id).p.status, 'ready');
  return { s, id, sent };
}

test('a transition that lands while the wait for its result times out is reported as done', async (t) => {
  const chain = {};
  const { s, id, sent } = await ready(t, create, { chain, broadcast: async (c) => { c.contract = true; }, wait: async () => { throw deadline(); } });
  const r = await s.execute(id);
  assert.equal(r.ok, true);
  assert.equal(r.confirmed, true);
  assert.equal(sent.length, 1);
  assert.equal(s.findProposal(id).p.status, 'executed');
});

test('a wait that never answers does not hold a transition the chain already shows', async (t) => {
  const chain = {};
  const { s, id } = await ready(t, create, { chain, broadcast: async (c) => { c.contract = true; }, wait: never });
  s.settleMs = 60000;
  const started = Date.now();
  assert.equal((await s.execute(id)).ok, true);
  assert.ok(Date.now() - started < 5000);
});

test('when the wait times out and no proved read shows the change, the outcome is reported as unknown, not as a refusal', async (t) => {
  const { s, id, sent } = await ready(t, create, { chain: {}, wait: async () => { throw deadline(); } });
  const r = await s.execute(id);
  assert.equal(r.ok, false);
  assert.equal(r.unknown, true);
  assert.match(r.error, /^Outcome unknown: the transaction was sent, but a proved read does not show the change yet/);
  assert.match(r.error, /do not propose it again\. Broadcast this same proposal again in a minute: the signed transaction cannot apply twice/);
  assert.match(r.error, /Last error from Platform: .*Deadline expired/);
  assert.equal(sent.length, 1);
  const { p } = s.findProposal(id);
  assert.equal(p.status, 'ready');
  assert.equal(s.proposalSummary(s.state(), p).broadcasts[0].unknown, true);
});

test('executing again a proposal whose transition already landed says so and sends nothing', async (t) => {
  const { s, id, sent } = await ready(t, create, { chain: { contract: true }, broadcast: async () => { throw refusal(); } });
  const r = await s.execute(id);
  assert.equal(r.ok, true);
  assert.equal(r.confirmed, true);
  assert.match(r.note, /already on Platform/);
  assert.equal(sent.length, 0);
  assert.equal(s.findProposal(id).p.status, 'executed');
});

test('a refusal by Platform is a failure with Platform\'s own message, whether it comes at the broadcast or in the result', async (t) => {
  for (const scripted of [{ broadcast: async () => { throw refusal(); } }, { wait: async () => { throw refusal(); } }]) {
    const { s, id } = await ready(t, create, { chain: {}, ...scripted });
    const r = await s.execute(id);
    assert.equal(r.ok, false);
    assert.equal(r.unknown, undefined);
    assert.match(r.error, /10701.*nonce already present in the identity/);
    assert.equal(s.findProposal(id).p.status, 'ready');
    assert.equal(s.findProposal(id).p.lastBroadcastError, r.error);
  }
});

test('a refusal in the result wins over a read that seems to show the change', async (t) => {
  const { s, id } = await ready(t, create, { chain: {}, broadcast: async (c) => { c.contract = true; }, wait: async () => { throw refusal(); } });
  const r = await s.execute(id);
  assert.equal(r.ok, false);
  assert.match(r.error, /nonce already present/);
});

test('a consensus refusal is never mistaken for a timeout because of its wording', async (t) => {
  const worded = Object.assign(new Error('Failed to broadcast: state transition timed out of its validity window'), { code: 10999 });
  const { s, id } = await ready(t, create, { chain: {}, broadcast: async () => { throw worded; } });
  const r = await s.execute(id);
  assert.equal(r.ok, false);
  assert.equal(r.unknown, undefined);
});

test('once a node took the transaction, an error that is not a consensus refusal leaves the outcome unknown', async (t) => {
  const proof = () => Object.assign(new Error('Failed to wait for state transition result: proof verification error: invalid quorum signature'), { name: 'Proof', code: -1 });
  const { s, id } = await ready(t, create, { chain: {}, wait: async () => { throw proof(); } });
  const r = await s.execute(id);
  assert.equal(r.unknown, true);
  assert.match(r.error, /Last error from Platform: .*invalid quorum signature/);
  const answered = await ready(t, create, { chain: {} });
  const quiet = await answered.s.execute(answered.id);
  assert.equal(quiet.unknown, true);
  assert.match(quiet.error, /^Outcome unknown: the transaction was sent, and Platform answered that it ran, but a proved read does not show the change yet/);
});

test('a broadcast answered "already in chain" is settled by the proved read', async (t) => {
  const dup = () => Object.assign(new Error('Failed to broadcast: state transition already in chain'), { name: 'AlreadyExists', code: -1 });
  const landed = await ready(t, create, { chain: {}, broadcast: async (c) => { c.contract = true; throw dup(); }, wait: never });
  assert.equal((await landed.s.execute(landed.id)).ok, true);
  const missing = await ready(t, create, { chain: {}, broadcast: async () => { throw dup(); }, wait: never });
  assert.equal((await missing.s.execute(missing.id)).unknown, true);
});

test('a transfer is confirmed by its nonce and the amount leaving the identity, with the snapshot answer Platform gives', async (t) => {
  for (const wait of [async () => { throw snapshot(); }, async () => { throw deadline(); }, never]) {
    const { s, id } = await ready(t, transfer, { chain: { nonce: 4n, balance: 50000n }, broadcast: async (c) => { c.nonce = 5n; c.balance = 48000n; }, wait });
    const r = await s.execute(id);
    assert.equal(r.ok, true);
    assert.equal(r.confirmed, true);
  }
});

test('the balance can confirm a transfer but never turn it into a refusal', async (t) => {
  for (const wait of [async () => { throw snapshot(); }, async () => { throw deadline(); }]) {
    const { s, id } = await ready(t, transfer, { chain: { nonce: 4n, balance: 50000n }, broadcast: async (c) => { c.nonce = 5n; c.balance = 54000n; }, wait });
    const r = await s.execute(id);
    assert.equal(r.ok, false);
    assert.equal(r.unknown, true);
    assert.equal(r.balanceBefore, '50000');
    assert.match(r.error, /^Outcome unknown: Platform used this transaction's nonce, but the identity's balance did not fall by the amount \(50000 credits before, 54000 now\)\. It was either refused when it ran, or it went through while other credits arrived\. Check the recipient before proposing it again\./);
    assert.doesNotMatch(r.error, /propose it again\.? ?$|then propose/);
    assert.equal(s.findProposal(id).p.status, 'ready');
  }
});

test('a transfer whose nonce is already used is not sent again, and is called done only on this member\'s own evidence', async (t) => {
  const spent = await ready(t, transfer, { chain: { nonce: 5n, balance: 48000n } });
  const blind = await spent.s.execute(spent.id);
  assert.equal(blind.ok, false);
  assert.equal(blind.unknown, true);
  assert.match(blind.error, /^Outcome unknown: nothing was sent now, because this transaction's nonce is already used on Platform.*now holds 48000 credits; check that and the recipient before proposing it again/);
  assert.equal(spent.sent.length, 0);

  const chain = { nonce: 4n, balance: 50000n };
  const slow = await ready(t, transfer, { chain, wait: async () => { throw deadline(); } });
  const first = await slow.s.execute(slow.id);
  assert.equal(first.unknown, true);
  assert.equal(first.balanceBefore, '50000');
  Object.assign(chain, { nonce: 5n, balance: 48500n });
  const second = await slow.s.execute(slow.id);
  assert.equal(second.ok, true);
  assert.match(second.note, /already on Platform: its nonce is used and the amount has left the identity/);
  assert.equal(slow.sent.length, 1);
  assert.equal(slow.s.findProposal(slow.id).p.status, 'executed');
  const third = await slow.s.execute(slow.id);
  assert.equal(third.ok, true);
  assert.equal(slow.sent.length, 1);
});

test('another member\'s record of the balance decides nothing', async (t) => {
  const forged = (s, id, balanceBefore) => addMessages(s.data, [recordBroadcast(ps[1].keys, ROOM, id, { ok: false, unknown: true, balanceBefore, error: 'Outcome unknown: forged' })]);
  const high = await ready(t, transfer, { chain: { nonce: 5n, balance: 49990n } });
  forged(high.s, high.id, '9000000');
  const refusedInItsBlock = await high.s.execute(high.id);
  assert.equal(refusedInItsBlock.ok, false);
  assert.equal(refusedInItsBlock.unknown, true);
  assert.equal(high.sent.length, 0);

  const low = await ready(t, transfer, { chain: { nonce: 4n, balance: 50000n }, broadcast: async (c) => { c.nonce = 5n; c.balance = 48000n; }, wait: async () => { throw snapshot(); } });
  forged(low.s, low.id, '0');
  assert.equal((await low.s.execute(low.id)).ok, true);
});

test('with another proposal on the same nonce in the room, nothing is called done without asking Platform', async (t) => {
  const chain = {};
  const { s, id, sent } = await ready(t, create, { chain, broadcast: async (c) => { if (c.contract) throw refusal(); c.contract = true; }, wait: async () => { throw deadline(); } });
  const rival = propose(ps[1].keys, ROOM, await makeProposalBody(NET, { ...create, contract: { documentSchemas: { memo: contract.documentSchemas.note } } }));
  const rivalId = envelopeId(rival);
  addMessages(s.data, [rival]);
  for (const p of ps.slice(0, 2)) addMessages(s.data, [approve(p.seed, p.keys, ROOM, s.state(), rivalId)]);
  addMessages(s.data, [recordBroadcast(ps[1].keys, ROOM, rivalId, { ok: false, unknown: true, error: 'Outcome unknown: the rival was sent' })]);
  chain.contract = true;
  assert.equal(s.findProposal(rivalId).p.status, 'ready');
  const r = await s.execute(id);
  assert.equal(r.ok, false);
  assert.equal(r.unknown, undefined);
  assert.match(r.error, /nonce already present/);
  assert.equal(sent.length, 1);
  assert.equal(s.findProposal(id).p.status, 'ready');
});
