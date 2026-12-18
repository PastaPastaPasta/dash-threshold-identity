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
const refusal = () => Object.assign(new Error('Failed to broadcast: Identity 7nVX has invalid nonce 3: nonce already present in the identity'), { name: 'Protocol', code: 40204 });
const dapi = (code, message) => Object.assign(new Error(`Failed to wait for state transition result: ${message}`), { name: 'StateTransitionBroadcastError', code });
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
    assert.match(r.error, /40204.*nonce already present in the identity/);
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

test('a failure of the result service itself, which carries a gRPC code, is not a refusal by Platform', async (t) => {
  for (const [code, message] of [[13, 'Waiting period for state transition exceeded'], [14, 'Tenderdash is not available'], [8, 'too many pending state transition result waits']]) {
    const late = await ready(t, create, { chain: {}, wait: async (c) => { setTimeout(() => { c.contract = true; }, 10); throw dapi(code, message); } });
    assert.equal((await late.s.execute(late.id)).ok, true, message);
    const absent = await ready(t, create, { chain: {}, wait: async () => { throw dapi(code, message); } });
    const r = await absent.s.execute(absent.id);
    assert.equal(r.unknown, true, message);
    assert.doesNotMatch(r.error, /new lock/);
    const paid = await ready(t, transfer, { chain: { nonce: 4n }, broadcast: async (c) => { c.nonce = 5n; }, wait: async () => { throw dapi(code, message); } });
    assert.equal((await paid.s.execute(paid.id)).unknown, true, message);
  }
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

test('a transfer is done when its nonce is used and Platform answered, with the snapshot answer Platform gives for transfers', async (t) => {
  const { s, id } = await ready(t, transfer, { chain: { nonce: 4n }, broadcast: async (c) => { c.nonce = 5n; }, wait: async () => { throw snapshot(); } });
  const r = await s.execute(id);
  assert.equal(r.ok, true);
  assert.equal(r.confirmed, true);
  const refused = await ready(t, transfer, { chain: { nonce: 4n }, broadcast: async (c) => { c.nonce = 5n; }, wait: async () => { throw Object.assign(new Error('Insufficient identity balance'), { name: 'StateTransitionBroadcastError', code: 40212 }); } });
  const no = await refused.s.execute(refused.id);
  assert.equal(no.ok, false);
  assert.equal(no.unknown, undefined);
  assert.match(no.error, /40212.*Insufficient identity balance/);
});

test('a used nonce alone never calls a transfer done: one refused when it ran uses its nonce too', async (t) => {
  for (const wait of [async () => { throw deadline(); }, never]) {
    const { s, id } = await ready(t, transfer, { chain: { nonce: 4n }, broadcast: async (c) => { c.nonce = 5n; }, wait });
    const r = await s.execute(id);
    assert.equal(r.ok, false);
    assert.equal(r.unknown, true);
    assert.match(r.error, /^Outcome unknown: Platform used this transaction's nonce but did not answer whether it went through, and a transaction that is refused when it runs uses its nonce too\. Check the recipient before proposing it again\./);
    assert.equal(s.findProposal(id).p.status, 'ready');
  }
});

test('a transfer whose nonce is already used is not sent again, and is called done only on this member\'s own confirmation', async (t) => {
  const spent = await ready(t, transfer, { chain: { nonce: 5n } });
  const blind = await spent.s.execute(spent.id);
  assert.equal(blind.ok, false);
  assert.equal(blind.unknown, true);
  assert.match(blind.error, /^Outcome unknown: nothing was sent now, because this transaction's nonce is already used on Platform.*Check the recipient before proposing it again\./);
  assert.equal(spent.sent.length, 0);

  const forged = await ready(t, transfer, { chain: { nonce: 5n } });
  addMessages(forged.s.data, [recordBroadcast(ps[1].keys, ROOM, forged.id, { ok: true, confirmed: true, stHash: 'ab'.repeat(32) })]);
  assert.equal(forged.s.findProposal(forged.id).p.status, 'executed');
  const echoed = await forged.s.execute(forged.id);
  assert.equal(echoed.ok, false);
  assert.equal(echoed.unknown, true);
  assert.match(echoed.error, /^Outcome unknown: nothing was sent now\. This transaction's nonce is already used on Platform, and p2 recorded sending and confirming this proposal\. Your own read cannot tell/);
  assert.equal(forged.sent.length, 0);

  const own = await ready(t, transfer, { chain: { nonce: 4n }, broadcast: async (c) => { c.nonce = 5n; }, wait: async () => { throw snapshot(); } });
  assert.equal((await own.s.execute(own.id)).ok, true);
  const again = await own.s.execute(own.id);
  assert.equal(again.ok, true);
  assert.match(again.note, /already on Platform: you confirmed this proposal when you sent it/);
  assert.equal(own.sent.length, 1);
});

test('with another proposal on the same nonce in the room, nothing is called done and nothing is sent blind', async (t) => {
  const chain = {};
  const { s, id, sent } = await ready(t, create, { chain, broadcast: async (c) => { if (c.contract) throw refusal(); c.contract = true; }, wait: async () => { throw deadline(); } });
  const rival = propose(ps[1].keys, ROOM, await makeProposalBody(NET, { ...create, contract: { documentSchemas: { memo: contract.documentSchemas.note } } }));
  const rivalId = envelopeId(rival);
  addMessages(s.data, [rival]);
  assert.equal(s.findProposal(rivalId).p.status, 'collecting');
  const first = await s.execute(id);
  assert.equal(first.ok, true);
  assert.equal(sent.length, 1);
  const again = await s.execute(id);
  assert.equal(again.ok, false);
  assert.equal(again.unknown, true);
  assert.match(again.error, new RegExp(`^Outcome unknown: nothing was sent now\\. Platform already shows a change with this nonce, and proposal ${rivalId.slice(0, 12)} in this group uses the same nonce`));
  assert.equal(sent.length, 1);

  for (const p of ps.slice(0, 2)) addMessages(s.data, [approve(p.seed, p.keys, ROOM, s.state(), rivalId)]);
  const other = await s.execute(rivalId);
  assert.equal(other.ok, false);
  assert.equal(other.unknown, true);
  assert.equal(sent.length, 1);
  assert.equal(s.findProposal(rivalId).p.status, 'ready');
});
