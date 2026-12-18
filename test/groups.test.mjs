import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MNEMONICS, people, runCeremony } from './helpers.mjs';
import { reduce } from '../src/state.mjs';
import { propose } from '../src/participant.mjs';
import { makeProposalBody, reviewProposal, contractGroupChecks } from '../src/proposals.mjs';
import { buildTransition, decodeTransition, describeIntent, validateIntent, contractGroupId } from '../src/platform/transitions.mjs';
import { readPlan, planProblems } from '../src/plan.mjs';
import { base58, unbase58 } from '../src/util.mjs';
import { sdkModule } from '../src/platform/sdk.mjs';
import { Session } from '../src/app.mjs';
import { NetworkSession } from '../web/src/session.mjs';

const ps = people(3);
const ROOM = 'group-room';
const { cid, state, messages } = runCeremony(ps, { room: ROOM, threshold: 2 });
const keys = state.ceremonies[cid].result.keys;
const OWNER = '7nVXwBc8CH98WmLBHWbE3QooBhEdw5j6Eqie3MN39fKY';
const OTHER_GROUP = '59FD7p2aXNV9AskEQM8JQ47BiM8rJjXhiPXBfwBMJfTX';
const GROUP = contractGroupId(OWNER, 3n);
const contract = { documentSchemas: { note: { type: 'object', properties: { message: { type: 'string', maxLength: 280, position: 0 } }, required: ['message'], additionalProperties: false } } };
const signer = { keyId: keys.critical.keyId, cid, slot: 'critical' };
const plain = { type: 'contract-create', ownerId: OWNER, identityNonce: '3', protocolVersion: 15, userFeeIncrease: 0, signer, contract };
const anchor = { ...plain, contractGroup: { name: 'Yappr', description: 'the contracts a Yappr key signs for' }, contractGroupMemberships: [{ contractGroupId: GROUP, member: 'contract' }] };
const member = { ...plain, identityNonce: '4', contractGroupMemberships: [{ contractGroupId: GROUP, member: 'contract' }] };

async function withProposal(body) {
  const msgs = [...messages, propose(ps[0].keys, ROOM, body)];
  const s = reduce(msgs);
  return { s, id: Object.keys(s.proposals)[0] };
}

test('base58 round-trips and agrees with the SDK identifier', async () => {
  const m = await sdkModule();
  for (const bytes of [new Uint8Array(32), Uint8Array.from({ length: 32 }, (_, i) => i * 7), Uint8Array.from([0, 0, 1, 255])]) {
    assert.deepEqual(unbase58(base58(bytes)), bytes);
    if (bytes.length === 32) assert.equal(base58(bytes), m.Identifier.fromBytes(bytes).toBase58());
  }
  assert.throws(() => unbase58('0OIl'), /not base58/);
});

test('the group id is sha256d("contract_group" | owner | nonce as u64 big-endian)', () => {
  const nonce = Buffer.alloc(8);
  nonce.writeBigUInt64BE(3n);
  const once = createHash('sha256').update(Buffer.concat([Buffer.from('contract_group'), unbase58(OWNER), nonce])).digest();
  assert.equal(GROUP, base58(createHash('sha256').update(once).digest()));
  assert.notEqual(contractGroupId(OWNER, 4n), GROUP);
});

test('a create carries the group it registers and the groups it joins, and decodes to them', async () => {
  const built = await buildTransition(anchor);
  assert.deepEqual(built.derived, { contractId: (await sdkModule()).DataContract.generateId(OWNER, 3n).toBase58(), groupId: GROUP });
  const d = await decodeTransition(built.unsigned);
  assert.deepEqual(d.json.contractGroup, { admins: [], name: 'Yappr', description: 'the contracts a Yappr key signs for' });
  assert.deepEqual(d.json.contractGroupMemberships, [{ contractGroupId: GROUP, member: 'contract' }]);
  const joined = await decodeTransition((await buildTransition(member)).unsigned);
  assert.equal(joined.json.contractGroup ?? null, null);
  assert.deepEqual(joined.json.contractGroupMemberships, [{ contractGroupId: GROUP, member: 'contract' }]);
  const parts = await buildTransition({ ...plain, contractGroupMemberships: [{ contractGroupId: OTHER_GROUP, member: { documentType: 'note' } }] });
  assert.deepEqual((await decodeTransition(parts.unsigned)).json.contractGroupMemberships, [{ contractGroupId: OTHER_GROUP, member: { documentType: 'note' } }]);
});

test('a create without groups builds the same bytes as before this change', async () => {
  const sha = (h) => createHash('sha256').update(h).digest('hex');
  for (const protocolVersion of [14, 15]) {
    const built = await buildTransition({ ...plain, protocolVersion });
    assert.equal(sha(built.unsigned), '9e63e456bc425610a96a7ae97bda2f21c0afd46642c172f0b14877113048ad37');
    assert.equal(sha(built.signable), 'c43f22f61799da7407a9e7de2715b909f0d456ef56b2ee26ec530a7d3b489367');
    assert.deepEqual(built.derived, { contractId: '29YoB7pd9iRbh8e1fXEGP9DEJce4Shvpi3Y8gBJof343' });
  }
  const d = await decodeTransition((await buildTransition(plain)).unsigned);
  assert.deepEqual(d.json.contractGroupMemberships ?? [], []);
  assert.equal(d.json.contractGroup ?? undefined, undefined);
});

test('the summary says what group is registered, who owns it and what joins which group', () => {
  const lines = describeIntent(anchor);
  assert.match(lines[1], new RegExp(`registers contract group ${GROUP}: name "Yappr", description "the contracts a Yappr key signs for"; identity ${OWNER} becomes its sole owner, with no admins`));
  assert.match(lines[2], new RegExp(`joins contract group ${GROUP} with the whole contract \\(the group this create registers\\)`));
  assert.match(describeIntent(member)[1], new RegExp(`joins contract group ${GROUP} with the whole contract$`));
});

test('malformed group fields are refused', () => {
  const bad = [
    [{ ...anchor, contractGroup: { ...anchor.contractGroup, admins: [OWNER] } }, /unexpected field "admins"/],
    [{ ...anchor, contractGroup: { name: 'Yappr' } }, /missing field "description"/],
    [{ ...anchor, contractGroup: { ...anchor.contractGroup, name: '' } }, /bad contract group name/],
    [{ ...anchor, contractGroup: { ...anchor.contractGroup, name: 'n'.repeat(65) } }, /bad contract group name/],
    [{ ...anchor, contractGroup: { ...anchor.contractGroup, name: 'Yap\u202epr' } }, /bad contract group name/],
    [{ ...anchor, contractGroup: { ...anchor.contractGroup, name: 'Yap\u200bpr' } }, /bad contract group name/],
    [{ ...anchor, contractGroup: { ...anchor.contractGroup, description: ' padded' } }, /bad contract group description/],
    [{ ...anchor, contractGroup: { ...anchor.contractGroup, description: 'd'.repeat(257) } }, /bad contract group description/],
    [{ ...anchor, contractGroupMemberships: [] }, /1 to 16 groups/],
    [{ ...anchor, contractGroupMemberships: Array.from({ length: 17 }, () => ({ contractGroupId: GROUP, member: 'contract' })) }, /1 to 16 groups/],
    [{ ...anchor, contractGroupMemberships: [{ contractGroupId: GROUP, member: 'contract' }, { contractGroupId: GROUP, member: 'contract' }] }, /listed twice/],
    [{ ...anchor, contractGroupMemberships: [{ contractGroupId: GROUP, member: 'contract' }, { contractGroupId: GROUP, member: { documentType: 'note' } }] }, /whole contract already joins it/],
    [{ ...anchor, contractGroupMemberships: [{ contractGroupId: GROUP, member: { documentType: 'missing' } }] }, /no document type "missing"/],
    [{ ...anchor, contractGroupMemberships: [{ contractGroupId: GROUP, member: { token: 0 } }] }, /no token 0/],
    [{ ...anchor, contractGroupMemberships: [{ contractGroupId: GROUP, member: 'everything' }] }, /must be "contract"/],
    [{ ...anchor, contractGroupMemberships: [{ contractGroupId: 'not-an-id', member: 'contract' }] }, /bad contractGroupId/],
    [{ ...anchor, contractGroupMemberships: [{ contractGroupId: GROUP, member: 'contract', extra: 1 }] }, /unexpected field "extra"/],
  ];
  for (const [intent, re] of bad) assert.throws(() => validateIntent(intent), re);
  assert.throws(() => validateIntent({ ...plain, type: 'contract-update', contractId: OWNER, identityContractNonce: '2', version: 2, identityNonce: undefined, contractGroup: anchor.contractGroup }), /unexpected field/);
});

test('review shows the groups, and catches bytes or a group id that do not follow from the intent', async () => {
  const honest = await makeProposalBody('testnet', anchor);
  let { s, id } = await withProposal(honest);
  let r = await reviewProposal(s, id);
  assert.deepEqual(r.problems, []);
  assert.equal(r.contractGroups.length, 2);
  assert.match(r.contractGroups[0], /sole owner, with no admins/);
  assert.equal(r.signableSha256, createHash('sha256').update(Buffer.from(honest.signable, 'hex')).digest('hex'));

  const withoutGroup = await buildTransition(plain);
  ({ s, id } = await withProposal({ ...honest, unsigned: withoutGroup.unsigned, signable: withoutGroup.signable }));
  r = await reviewProposal(s, id);
  assert.ok(r.problems.some((p) => /do not match the stated intent/.test(p)));

  ({ s, id } = await withProposal({ ...honest, derived: { ...honest.derived, groupId: OTHER_GROUP } }));
  assert.ok((await reviewProposal(s, id)).problems.some((p) => /derived/.test(p)));

  ({ s, id } = await withProposal(await makeProposalBody('testnet', plain)));
  assert.deepEqual((await reviewProposal(s, id)).contractGroups, []);
});

const groupSdk = (groups) => ({ contractGroups: { info: async (g) => groups[g] } });

test('on Platform, a registered group must be new and a joined group must be the identity\'s to add to', async () => {
  assert.deepEqual(await contractGroupChecks(groupSdk({}), anchor), []);
  assert.match((await contractGroupChecks(groupSdk({ [GROUP]: { ownerId: OWNER, adminIds: [] } }), anchor))[0], /already exists/);
  const joinOther = { ...plain, contractGroupMemberships: [{ contractGroupId: OTHER_GROUP, member: 'contract' }] };
  assert.match((await contractGroupChecks(groupSdk({}), joinOther))[0], /does not exist/);
  assert.match((await contractGroupChecks(groupSdk({ [OTHER_GROUP]: { ownerId: OTHER_GROUP, adminIds: [] } }), joinOther))[0], /neither the owner nor an admin/);
  assert.deepEqual(await contractGroupChecks(groupSdk({ [OTHER_GROUP]: { ownerId: OTHER_GROUP, adminIds: [OWNER] } }), joinOther), []);
  assert.deepEqual(await contractGroupChecks(groupSdk({ [GROUP]: { ownerId: OWNER, adminIds: [] } }), member), []);
});

test('approving a create that registers or joins a group needs an explicit acknowledgement', async () => {
  const s = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' });
  s.review = async () => ({ id: 'p', ok: true, problems: [], attention: [], contractGroups: ['registers contract group X'], proposal: { network: 'testnet', approvedByMe: false } });
  await assert.rejects(s.approve('p'), /registers or joins contract groups; check them/);
  s.review = async () => ({ id: 'p', ok: true, problems: [], attention: [], contractGroups: ['registers contract group X'], proposal: { network: 'testnet', approvedByMe: false } });
  assert.deepEqual(await s.approve('p', { acknowledgeGroups: true, confirm: async () => false }), { id: 'p', approved: false });
});

async function planFor(intent, network = 'testnet') {
  const body = await makeProposalBody(network, intent);
  return {
    type: 'contract-create', network, ownerId: intent.ownerId, identityNonce: intent.identityNonce, protocolVersion: intent.protocolVersion, contract: intent.contract,
    ...(intent.contractGroup ? { contractGroup: intent.contractGroup } : {}),
    ...(intent.contractGroupMemberships ? { contractGroupMemberships: intent.contractGroupMemberships } : {}),
    expected: { contractId: body.derived.contractId, ...(body.derived.groupId ? { groupId: body.derived.groupId } : {}), signableSha256: createHash('sha256').update(Buffer.from(body.signable, 'hex')).digest('hex') },
  };
}

test('a contract plan must be well formed and pin a group id exactly when it registers a group', async () => {
  const plan = await planFor(anchor);
  assert.equal(readPlan({ ...plan, identityNonce: 3 }).identityNonce, '3');
  const { groupId: _g, ...noGroupId } = plan.expected;
  for (const [p, re] of [
    [{ ...plan, extra: 1 }, /unexpected field "extra"/],
    [{ ...plan, type: 'contract-update' }, /must be "contract-create"/],
    [{ ...plan, identityNonce: '0' }, /positive integer/],
    [{ ...plan, ownerId: '1111111111111111111111111111111111111111111' }, /bad ownerId/],
    [{ ...plan, protocolVersion: '15' }, /protocolVersion must be/],
    [{ ...plan, contract: { config: {} } }, /documentSchemas/],
    [{ ...plan, expected: noGroupId }, /must pin expected.groupId/],
    [{ ...(await planFor(member)), expected: { ...(await planFor(member)).expected, groupId: GROUP } }, /only goes with a contractGroup/],
    [{ ...plan, expected: { ...plan.expected, signableSha256: 'ABC' } }, /64 lowercase hex/],
    [{ ...plan, expected: { ...plan.expected, other: 1 } }, /unexpected field "other"/],
  ]) assert.throws(() => readPlan(p), re);
});

test('a proposal is checked against a contract plan field by field', async () => {
  const plan = readPlan({ ...(await planFor(anchor)), name: 'app', source: { file: 'contracts/yappr-app-contract.json', sha256: 'ab'.repeat(32) } });
  assert.throws(() => readPlan({ ...plan, source: { file: 'x.json' } }), /missing field "sha256"/);
  assert.throws(() => readPlan({ ...plan, name: 'a\u202eb' }), /name must be/);
  const body = await makeProposalBody('testnet', anchor);
  assert.deepEqual(planProblems(plan, body), []);
  const lies = [
    [{ ...plan, expected: { ...plan.expected, contractId: OTHER_GROUP } }, /contract id would be/],
    [{ ...plan, expected: { ...plan.expected, groupId: OTHER_GROUP } }, /group id would be/],
    [{ ...plan, expected: { ...plan.expected, signableSha256: '00'.repeat(32) } }, /bytes to sign hash to/],
    [{ ...plan, contractGroup: { ...plan.contractGroup, name: 'Other' } }, /different contract group/],
    [{ ...plan, network: 'mainnet' }, /plan is for mainnet/],
  ];
  for (const [p, re] of lies) assert.ok(planProblems(p, body).some((x) => re.test(x)), `${re}`);
  const r = await reviewProposal(...Object.values(await withProposal(body)), { plan: { ...plan, expected: { ...plan.expected, signableSha256: '11'.repeat(32) } } });
  assert.ok(r.problems.some((x) => /does not match the contract plan: the bytes to sign/.test(x)));
});

function planSession({ nonce = 2n, protocolVersion = 15, groups = {} } = {}) {
  const s = new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' });
  Object.assign(s, {
    sync: async () => {},
    identity: () => ({ identityId: OWNER, network: 'testnet', keys: Object.fromEntries(Object.values(keys).map((k) => [k.keyId, { keyId: k.keyId, cid, slot: k.slot, securityLevel: k.securityLevel }])) }),
    chainContext: async () => ({ sdk: groupSdk(groups), nonce, revision: 1n, protocolVersion }),
    propose: async (network, intent, note, check) => {
      const body = await makeProposalBody(network, intent, note);
      check(body);
      return body;
    },
  });
  return s;
}

test('a proposal from a contract plan is refused unless the nonce, network, owner, protocol and resulting ids all match', async () => {
  const plan = await planFor(anchor);
  const body = await planSession().prepare('contract-create', { plan, signer: 'critical' });
  assert.deepEqual(body.derived, { contractId: plan.expected.contractId, groupId: GROUP });
  assert.deepEqual(body.intent.contractGroup, anchor.contractGroup);
  await assert.rejects(planSession({ nonce: 3n }).prepare('contract-create', { plan, signer: 'critical' }), /made for identity nonce 3, but the identity's next nonce is 4/);
  await assert.rejects(planSession({ protocolVersion: 14 }).prepare('contract-create', { plan, signer: 'critical' }), /built for protocol 15, but testnet runs protocol 14/);
  await assert.rejects(planSession().prepare('contract-create', { plan: { ...plan, network: 'mainnet' }, signer: 'critical' }), /plan is for mainnet/);
  await assert.rejects(planSession().prepare('contract-create', { plan: { ...plan, ownerId: OTHER_GROUP }, signer: 'critical' }), /registers for identity 59FD/);
  await assert.rejects(planSession().prepare('contract-create', { plan: { ...plan, expected: { ...plan.expected, contractId: OTHER_GROUP } }, signer: 'critical' }), /does not match the contract plan: the contract id would be/);
  await assert.rejects(planSession().prepare('contract-create', { plan: { ...plan, expected: { ...plan.expected, signableSha256: '22'.repeat(32) } }, signer: 'critical' }), /bytes to sign hash to/);
  await assert.rejects(planSession({ groups: { [GROUP]: { ownerId: OWNER, adminIds: [] } } }).prepare('contract-create', { plan, signer: 'critical' }), /already exists/);
  const memberPlan = await planFor(member);
  await assert.rejects(planSession({ nonce: 3n }).prepare('contract-create', { plan: memberPlan, signer: 'critical' }), /does not exist/);
  assert.equal((await planSession({ nonce: 3n, groups: { [GROUP]: { ownerId: OWNER, adminIds: [] } } }).prepare('contract-create', { plan: memberPlan, signer: 'critical' })).derived.groupId, undefined);
});

test('without a plan, a create can register a group and join it as "new"', async () => {
  const body = await planSession().prepare('contract-create', { contract, contractGroup: anchor.contractGroup, contractGroupMemberships: [{ contractGroupId: 'new', member: 'contract' }], signer: 'critical' });
  assert.deepEqual(body.intent.contractGroupMemberships, [{ contractGroupId: GROUP, member: 'contract' }]);
  await assert.rejects(planSession().prepare('contract-create', { contract, contractGroupMemberships: [{ contractGroupId: 'new', member: 'contract' }], signer: 'critical' }), /only a create that registers a contract group can join "new"/);
  const none = await planSession().prepare('contract-create', { contract, contractGroupMemberships: [], signer: 'critical' });
  assert.equal(Object.hasOwn(none.intent, 'contractGroupMemberships'), false);
});

for (const [label, make] of [['the CLI session', () => new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' })], ['the hosted page', () => new NetworkSession({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR', relay: 'http://127.0.0.1:1', network: 'testnet' })]]) {
  test(`${label} checks a contract plan before it posts the proposal`, async () => {
    const s = make();
    const posted = [];
    Object.assign(s, {
      data: { room: 't_0123456789abcdef0123456789abcdef' },
      sync: async () => {},
      identity: () => ({ identityId: OWNER, network: 'testnet', keys: Object.fromEntries(Object.values(keys).map((k) => [k.keyId, { keyId: k.keyId, cid, slot: k.slot, securityLevel: k.securityLevel }])) }),
      chainContext: async () => ({ sdk: groupSdk({}), nonce: 2n, revision: 1n, protocolVersion: 15 }),
      post: async (envelopes) => { posted.push(...envelopes); return envelopes; },
    });
    const plan = await planFor(anchor);
    await assert.rejects(s.prepare('contract-create', { plan: { ...plan, expected: { ...plan.expected, contractId: OTHER_GROUP } }, signer: 'critical' }), /does not match the contract plan/);
    assert.equal(posted.length, 0);
    const out = await s.prepare('contract-create', { plan, signer: 'critical' });
    assert.equal(posted.length, 1);
    assert.equal(out.derived.groupId, GROUP);
  });
}
