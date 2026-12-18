import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MNEMONICS, people, runCeremony } from './helpers.mjs';
import { approve, propose } from '../src/participant.mjs';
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
  assert.match(r.error, /^Outcome unknown: the transaction was sent, but Platform has not confirmed it/);
  assert.match(r.error, /do not propose it again\. Broadcast this same proposal again in a minute: the signed transaction cannot apply twice/);
  assert.match(r.error, /Deadline expired/);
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

test('a consensus refusal is never mistaken for a timeout because of its wording', async (t) => {
  const worded = Object.assign(new Error('Failed to broadcast: state transition timed out of its validity window'), { code: 10999 });
  const { s, id } = await ready(t, create, { chain: {}, broadcast: async () => { throw worded; } });
  const r = await s.execute(id);
  assert.equal(r.ok, false);
  assert.equal(r.unknown, undefined);
});

test('a broadcast answered "already in chain" is settled by the proved read', async (t) => {
  const dup = () => Object.assign(new Error('Failed to broadcast: state transition already in chain'), { name: 'AlreadyExists', code: -1 });
  const landed = await ready(t, create, { chain: {}, broadcast: async (c) => { c.contract = true; throw dup(); }, wait: never });
  assert.equal((await landed.s.execute(landed.id)).ok, true);
  const missing = await ready(t, create, { chain: {}, broadcast: async () => { throw dup(); }, wait: never });
  assert.equal((await missing.s.execute(missing.id)).unknown, true);
});

test('a transfer counts as sent only when its nonce is used and the balance fell by the amount', async (t) => {
  const sentOk = await ready(t, transfer, { chain: { nonce: 4n, balance: 50000n }, broadcast: async (c) => { c.nonce = 5n; c.balance = 48000n; }, wait: async () => { throw deadline(); } });
  assert.equal((await sentOk.s.execute(sentOk.id)).ok, true);
  const ranAndFailed = await ready(t, transfer, { chain: { nonce: 4n, balance: 50000n }, broadcast: async (c) => { c.nonce = 5n; c.balance = 49900n; }, wait: async () => { throw deadline(); } });
  const r = await ranAndFailed.s.execute(ranAndFailed.id);
  assert.equal(r.ok, false);
  assert.equal(r.unknown, undefined);
  assert.match(r.error, /used this transaction's nonce, but the identity's balance did not fall by the amount/);
});

test('a transfer whose nonce is already used is not sent again, and is called done only on evidence', async (t) => {
  const spent = await ready(t, transfer, { chain: { nonce: 5n, balance: 48000n } });
  const blind = await spent.s.execute(spent.id);
  assert.equal(blind.ok, false);
  assert.equal(blind.unknown, undefined);
  assert.match(blind.error, /^Not sent: this transaction's nonce is already used on Platform.*now holds 48000 credits; check that and the recipient before proposing it again/);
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

  const other = { nonce: 4n, balance: 50000n };
  const taken = await ready(t, transfer, { chain: other, wait: async () => { throw deadline(); } });
  assert.equal((await taken.s.execute(taken.id)).unknown, true);
  Object.assign(other, { nonce: 5n, balance: 49990n });
  const r = await taken.s.execute(taken.id);
  assert.equal(r.ok, false);
  assert.match(r.error, /^Not sent: this transaction's nonce is already used/);
  assert.equal(taken.sent.length, 1);
});

test('a proposal is not called done because another one with the same nonce went through', async (t) => {
  const { s, id, sent } = await ready(t, create, { chain: {}, broadcast: async () => { throw refusal(); } });
  const rival = propose(ps[1].keys, ROOM, await makeProposalBody(NET, { ...create, contract: { documentSchemas: { memo: contract.documentSchemas.note } } }));
  addMessages(s.data, [rival]);
  for (const p of ps.slice(0, 2)) addMessages(s.data, [approve(p.seed, p.keys, ROOM, s.state(), envelopeId(rival))]);
  const chainNow = { contract: true };
  s.sdks[NET] = Promise.resolve({ contracts: { fetch: async () => (chainNow.contract ? { ownerId: { toBase58: () => OWNER } } : undefined) }, identities: {}, stateTransitions: { broadcastStateTransition: async (st) => { sent.push(st); throw refusal(); }, waitForResponse: async () => {} } });
  assert.equal((await s.execute(envelopeId(rival))).ok, true);
  const r = await s.execute(id);
  assert.equal(r.ok, false);
  assert.match(r.error, /nonce already present/);
  assert.equal(sent.length, 1);
});
