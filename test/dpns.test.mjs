import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MNEMONICS, people, runCeremony } from './helpers.mjs';
import { reduce } from '../src/state.mjs';
import { propose, approve } from '../src/participant.mjs';
import { makeProposalBody, reviewProposal, dpnsChecks } from '../src/proposals.mjs';
import { buildTransition, decodeTransition, describeIntent, validateIntent, expectedLevels } from '../src/platform/transitions.mjs';
import { DPNS_CONTRACT_ID, DPNS_FEE_ALLOWANCE, bareLabel, isValidLabel, normalizeLabel, isContestedLabel, preorderHashes, dpnsProblems, dpnsRules, dpnsPartner, contestOf, enteredBy } from '../src/platform/dpns.mjs';
import { sdkModule } from '../src/platform/sdk.mjs';
import { Session } from '../src/app.mjs';
import { NetworkSession } from '../web/src/session.mjs';
import { openRoom, addMessages } from '../src/store.mjs';
import { envelopeId } from '../src/envelope.mjs';
import { unbase58 } from '../src/util.mjs';

const ROOM = 'dpns-room';
const ps = people(3);
const { cid, state, messages } = runCeremony(ps, { room: ROOM, threshold: 2 });
const keys = state.ceremonies[cid].result.keys;
const OWNER = '2oYXBQz2JeWWzfWz8W4m8DjnEoBcfS3jR6znqtZSMe8e';
const OTHER = '56659pB7BWgH5PA7WAty5SzbnoP5HDmYEmzJtMTRM9Ek';
const signer = { keyId: keys.high.keyId, cid, slot: 'high' };
const base = { type: 'dpns-name', userFeeIncrease: 0, ownerId: OWNER, contractId: DPNS_CONTRACT_ID, signer };
// The four transitions the 2-of-3 rehearsal group registered on testnet on 2026-12-18 (docs/TESTNET_E2E.md).
const preorder = { ...base, step: 'preorder', label: 'DTI-Rehearsal-20261218', identityContractNonce: '1', entropy: 'cad1b527dd9820704ddd2f3e5e8dd7275e25003c17dc42f2c3d9394e8d1d1266' };
const domain = { ...base, step: 'domain', label: 'DTI-Rehearsal-20261218', identityContractNonce: '2', entropy: 'c8676cc2415e8f6690ad048af9f1d07dccf704406f291fd5a9b231e7970ff317' };
const contestedPreorder = { ...base, step: 'preorder', label: 'dti-rehearsal-a', identityContractNonce: '3', entropy: '3531381493c46431b4fed4b00b785cafdbea470cc2f50b3db01132b5c1feda9e' };
const contestedDomain = { ...base, step: 'domain', label: 'dti-rehearsal-a', identityContractNonce: '4', entropy: 'ec5182dd77e6085036421f45447597fb7f9d463f8d9082b1bbda92c2ed1bbae9', contestFund: '10000000000' };
const sha256d = (...parts) => createHash('sha256').update(createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest()).digest();

test('the name rules are the SDK\'s: valid labels, the stored spelling and which names are contested', async () => {
  const m = await sdkModule();
  const labels = ['alice', 'Alice', 'yappr', 'YAPPR', 'bob', 'ab', 'a', '', 'abc', 'dash-p2p', 'a-b-c', '-alice', 'alice-', 'al--ice', 'user2024', 'cool', 'Oil', 'a'.repeat(19), 'a'.repeat(20), 'a'.repeat(63), 'a'.repeat(64), 'dti-rehearsal-a', 'DTI-Rehearsal-20261218', 'al ice', 'alice.dash', 'ålice', 'alice_1', '000', '111', 'x-1'];
  for (const label of labels) {
    assert.equal(isValidLabel(label), m.WasmSdk.dpnsIsValidUsername(label), `valid: ${label}`);
    if (!isValidLabel(label)) continue;
    assert.equal(normalizeLabel(label), m.WasmSdk.dpnsConvertToHomographSafe(label), `stored: ${label}`);
    assert.equal(isContestedLabel(label), m.WasmSdk.dpnsIsContestedUsername(label), `contested: ${label}`);
  }
  assert.equal(normalizeLabel('Alice-Oil'), 'a11ce-011');
  assert.equal(isContestedLabel('yappr'), true);
  assert.equal(isContestedLabel('yappr2'), false);
  assert.equal(isContestedLabel('a'.repeat(20)), false);
  assert.equal(bareLabel(' Alice.DASH '), 'Alice');
  assert.equal(bareLabel('alice.eth'), 'alice.eth');
  assert.equal(isValidLabel(bareLabel('alice.eth')), false);
});

test('a preorder commits to sha256d of the stored name, and of the owner with the stored name', () => {
  const { nameHash, ownerNameHash } = preorderHashes(OWNER, 'Alice');
  assert.deepEqual(Buffer.from(nameHash), sha256d('a11ce.dash'));
  assert.deepEqual(Buffer.from(ownerNameHash), sha256d(unbase58(OWNER), 'a11ce.dash'));
  assert.deepEqual(preorderHashes(OWNER, 'ALICE'), preorderHashes(OWNER, 'a11ce'));
  assert.notDeepEqual(preorderHashes(OTHER, 'Alice').ownerNameHash, ownerNameHash);
  assert.deepEqual(preorderHashes(OTHER, 'Alice').nameHash, nameHash);
});

test('the two steps build the documents testnet accepted, with bytes for the hashes and the identity', async () => {
  const pre = await buildTransition(preorder);
  assert.deepEqual(pre.derived, { documentId: '8qgZHNGjUY4oygNciofJKhQLX6f8jqPU8ptxELYubLfo' });
  const p = (await decodeTransition(pre.unsigned)).json.transitions[0];
  const hashes = preorderHashes(OWNER, preorder.label);
  assert.equal(p.$type, 'preorder');
  assert.equal(p.$dataContractId, DPNS_CONTRACT_ID);
  assert.equal(p.nameHash, Buffer.from(hashes.nameHash).toString('base64'));
  assert.equal(p.ownerNameHash, Buffer.from(hashes.ownerNameHash).toString('base64'));
  assert.ok(pre.unsigned.includes(`0a20${Buffer.from(hashes.nameHash).toString('hex')}`), 'the hash travels as a byte string, not as an array of numbers');

  const dom = await buildTransition(domain);
  assert.deepEqual(dom.derived, { documentId: '5svMvFE2EpbHSV7QqZxtTnwDED5urhPwzwvTqcxmkNF4' });
  const d = (await decodeTransition(dom.unsigned)).json.transitions[0];
  assert.deepEqual({ label: d.label, normalizedLabel: d.normalizedLabel, parentDomainName: d.parentDomainName, normalizedParentDomainName: d.normalizedParentDomainName, subdomainRules: d.subdomainRules },
    { label: 'DTI-Rehearsal-20261218', normalizedLabel: 'dt1-rehearsa1-20261218', parentDomainName: 'dash', normalizedParentDomainName: 'dash', subdomainRules: { allowSubdomains: false } });
  assert.equal(d.records.identity, Buffer.from(unbase58(OWNER)).toString('base64'));
  assert.equal(d.$prefundedVotingBalance, null);
  assert.equal(Object.hasOwn(d, 'preorderSalt'), false);

  assert.deepEqual((await buildTransition(contestedPreorder)).derived, { documentId: 'AcDwaADetx6Q9tShUsdxSAQkrDBJjk2yGMkT1256h7KU' });
  const contest = await buildTransition(contestedDomain);
  assert.deepEqual(contest.derived, { documentId: 'D81188RyZzF98D38siBzzayepQk6i9Ssf1C8BFr94ABz' });
  assert.deepEqual((await decodeTransition(contest.unsigned)).json.transitions[0].$prefundedVotingBalance, ['parentNameAndLabel', 10000000000]);
  assert.equal((await buildTransition(preorder)).unsigned, pre.unsigned);
});

test('malformed name registrations are refused', () => {
  const bad = (change, why) => assert.throws(() => validateIntent({ ...domain, ...change }), why);
  bad({ label: 'al' }, /bad label/);
  bad({ label: 'al--ice' }, /bad label/);
  bad({ label: 'alice.dash' }, /bad label/);
  bad({ label: 'ålice' }, /bad label/);
  bad({ step: 'reveal' }, /bad step/);
  bad({ contractId: OTHER }, /registered in the DPNS contract/);
  bad({ entropy: 'ab' }, /bad name registration/);
  bad({ identityContractNonce: '0' }, /bad name registration/);
  bad({ contestFund: '10000000000' }, /contestFund only goes with the domain step of a contested name/);
  bad({ preorderSalt: '00'.repeat(32) }, /unexpected field "preorderSalt"/);
  assert.throws(() => validateIntent({ ...contestedDomain, contestFund: undefined }), /unexpected|must state the most it pays/);
  const { contestFund, ...unfunded } = contestedDomain;
  assert.equal(contestFund, '10000000000');
  assert.throws(() => validateIntent(unfunded), /a contested name must state the most it pays into its contest/);
  assert.throws(() => validateIntent({ ...contestedPreorder, contestFund: '1' }), /contestFund only goes with the domain step/);
  assert.throws(() => validateIntent({ ...contestedDomain, contestFund: '0' }), /bad contestFund/);
  assert.throws(() => validateIntent({ ...contestedDomain, contestFund: '99999999999999999999' }), /bad contestFund/);
  for (const ok of [preorder, domain, contestedPreorder, contestedDomain]) assert.equal(validateIntent(ok), ok);
});

test('the summary names the action, the step, the stored spelling and what a contested name means', () => {
  const one = describeIntent(preorder);
  assert.match(one[0], new RegExp(`^Register username DTI-Rehearsal-20261218\\.dash for identity ${OWNER} \\(step 1 of 2: preorder, DPNS contract nonce 1\\) signed by key 2 \\(high\\)$`));
  assert.match(one[1], /stored and looked up as dt1-rehearsa1-20261218\.dash: lowercase, with o read as 0 and i and l as 1/);
  assert.match(one[2], /registers nothing by itself and expires an hour after it lands/);
  assert.match(one[3], /registers at once: the name is not a contested one/);
  const two = describeIntent(contestedDomain);
  assert.match(two[0], /^Register username dti-rehearsal-a\.dash .*\(step 2 of 2: domain, DPNS contract nonce 4\)/);
  assert.match(two.join('\n'), /only while this identity's preorder of the same name \(step 1\) is on chain/);
  assert.match(two.at(-1), /CONTESTED name.*masternodes vote on.*owns the name only if it wins\. Step 2 pays the contest's fund, at most 10000000000 credits \(0\.1 DASH\), which is not returned/);
  assert.equal(describeIntent({ ...preorder, label: 'x9y8z7' }).some((l) => /stored and looked up as/.test(l)), false);
});

async function room(...intents) {
  const envelopes = [];
  for (const intent of intents) envelopes.push(propose(ps[0].keys, ROOM, await makeProposalBody('testnet', intent)));
  const s = reduce([...messages, ...envelopes]);
  return { s, ids: envelopes.map(envelopeId), envelopes };
}

test('review rebuilds each step, links it to the other one, and takes only a CRITICAL or HIGH authentication key', async () => {
  const { s, ids } = await room(preorder, domain);
  const first = await reviewProposal(s, ids[0]);
  assert.deepEqual(first.problems, []);
  assert.match(first.notes[0], new RegExp(`^step 2 \\(the domain, which registers DTI-Rehearsal-20261218\\.dash\\) is proposal ${ids[1].slice(0, 12)}, still collecting signatures; sign both`));
  const second = await reviewProposal(s, ids[1]);
  assert.deepEqual(second.problems, []);
  assert.match(second.notes[0], new RegExp(`^step 1 \\(the preorder of DTI-Rehearsal-20261218\\.dash\\) is proposal ${ids[0].slice(0, 12)}, still collecting signatures`));
  assert.equal(second.decoded.json.transitions[0].label, 'DTI-Rehearsal-20261218');

  const alone = await room(preorder);
  assert.match((await reviewProposal(alone.s, alone.ids[0])).notes[0], /this group has no proposal for step 2/);

  const honest = await makeProposalBody('testnet', domain);
  const other = await buildTransition({ ...domain, label: 'DTI-Rehearsa1-20261218' });
  const swapped = reduce([...messages, propose(ps[0].keys, ROOM, { ...honest, unsigned: other.unsigned, signable: other.signable })]);
  assert.ok((await reviewProposal(swapped, Object.keys(swapped.proposals)[0])).problems.some((x) => /do not match the stated intent/.test(x)));
  const lied = reduce([...messages, propose(ps[0].keys, ROOM, { ...honest, derived: { documentId: OTHER } })]);
  assert.ok((await reviewProposal(lied, Object.keys(lied.proposals)[0])).problems.some((x) => /derived/.test(x)));

  assert.deepEqual(expectedLevels(domain), { purposes: ['AUTHENTICATION'], levels: ['CRITICAL', 'HIGH'] });
  for (const slot of ['transfer', 'master']) {
    const weak = await room({ ...domain, signer: { keyId: keys[slot].keyId, cid, slot } });
    assert.ok((await reviewProposal(weak.s, weak.ids[0])).problems.some((x) => /dpns-name cannot be signed by a/.test(x)), slot);
  }
  const critical = await room({ ...domain, signer: { keyId: keys.critical.keyId, cid, slot: 'critical' } });
  assert.deepEqual((await reviewProposal(critical.s, critical.ids[0])).problems, []);
});

test('the two steps of a name find each other by identity, name and neighbouring nonces', async () => {
  const late = { ...domain, identityContractNonce: '9', userFeeIncrease: 100 };
  const { s, ids } = await room(preorder, domain, contestedPreorder, contestedDomain, { ...domain, ownerId: OTHER }, late);
  assert.equal(dpnsPartner(s.proposals, preorder).id, ids[1]);
  assert.equal(dpnsPartner(s.proposals, domain).id, ids[0]);
  assert.equal(dpnsPartner(s.proposals, contestedDomain).id, ids[2]);
  assert.equal(dpnsPartner(s.proposals, late), null);
  assert.equal(dpnsPartner(s.proposals, { ...preorder, identityContractNonce: '2' }), null);
  assert.equal(dpnsPartner(s.proposals, { ...domain, identityContractNonce: '4' }), null);
  assert.equal(dpnsPartner(s.proposals, { ...preorder, label: 'someone-else-9' }), null);
  const three = await room(preorder, domain, late);
  const signed = [...messages, ...three.envelopes];
  for (const p of ps.slice(0, 2)) signed.push(approve(p.seed, p.keys, ROOM, reduce(signed), three.ids[2]));
  const withLater = reduce(signed);
  assert.equal(withLater.proposals[three.ids[2]].status, 'ready');
  assert.equal(dpnsPartner(withLater.proposals, preorder).id, three.ids[1]);
});

const HOUR = 3600000;
const chain = (over = {}) => ({ rules: { ttlMs: HOUR }, available: true, holder: null, preorder: null, rivals: [], now: 1000000, height: 50, balance: 10n ** 12n, nonce: 0n, fundToJoin: null, contest: null, ...over });
const onChain = (left, over = {}) => ({ id: 'PRE', owner: OWNER, createdAt: 1000000 - HOUR + left, height: 49, expiresAt: 1000000 + left, ...over });
const contest = (over = {}) => ({ contenders: [], locked: false, decided: false, endsAt: null, joinUntil: null, ...over });
const entry = (id) => ({ id, document: null });
const funded = (over = {}) => chain({ fundToJoin: 10000000000n, contest: contest(), ...over });

test('the checks against Platform say why a step cannot go ahead', () => {
  assert.deepEqual(dpnsProblems(preorder, chain()), []);
  assert.deepEqual(dpnsProblems(domain, chain()), []);
  assert.match(dpnsProblems(preorder, chain({ available: false, holder: OTHER }))[0], new RegExp(`is already registered to identity ${OTHER}`));
  assert.match(dpnsProblems(preorder, chain({ available: false, holder: OWNER }))[0], /is already registered to this identity/);
  assert.match(dpnsProblems(preorder, chain({ available: false }))[0], /given up for good \(tombstoned\)/);
  assert.match(dpnsProblems(preorder, chain({ preorder: onChain(40 * 60000) }))[0], /already holds a preorder of DTI-Rehearsal-20261218\.dash \(PRE\), which expires in 40 minutes; Platform refuses a second one/);
  assert.deepEqual(dpnsProblems(preorder, chain({ preorder: onChain(40 * 60000), nonce: 1n }), { broadcasting: true, documentId: 'PRE' }), []);
  assert.deepEqual(dpnsProblems(domain, chain({ preorder: onChain(40 * 60000), nonce: 1n }), { broadcasting: true }), []);
  assert.match(dpnsProblems(domain, chain({ preorder: onChain(30000) }))[0], /has expired or expires within a minute/);
  assert.match(dpnsProblems(domain, chain({ preorder: onChain(-5000) }), { broadcasting: true })[0], /has expired or expires within a minute/);
  assert.match(dpnsProblems(domain, chain(), { broadcasting: true })[0], /no preorder of .* by this identity is on chain; broadcast step 1 \(the preorder\) first/);
  assert.match(dpnsProblems(preorder, chain({ balance: DPNS_FEE_ALLOWANCE - 1n }))[0], /add funds first/);
  assert.match(dpnsProblems(domain, chain({ nonce: 2n }))[0], /DPNS contract nonce is already 2, so this step \(nonce 2\) can no longer apply; propose the name again/);
  assert.match(dpnsProblems(preorder, chain({ nonce: 5n }))[0], /can no longer apply/);
});

test('a name another identity preordered first is refused until that preorder is gone', () => {
  const theirs = onChain(50 * 60000, { id: 'THEIRS', owner: OTHER, height: 40 });
  assert.match(dpnsProblems(preorder, chain({ rivals: [theirs] }))[0], new RegExp(`identity ${OTHER} preordered DTI-Rehearsal-20261218\\.dash first \\(preorder THEIRS, block 40\\), and Platform gives a name to its earliest preorder; this registration would be refused until that preorder is used or expires, in about 50 minutes`));
  assert.match(dpnsProblems(domain, chain({ preorder: onChain(55 * 60000), rivals: [theirs] }))[0], /preordered .* first/);
  assert.deepEqual(dpnsProblems(domain, chain({ preorder: onChain(55 * 60000), rivals: [{ ...theirs, height: 49 }], nonce: 1n })), []);
  assert.deepEqual(dpnsProblems(domain, chain({ preorder: onChain(55 * 60000), rivals: [{ ...theirs, height: 60 }], nonce: 1n })), []);
  assert.deepEqual(dpnsProblems(contestedPreorder, funded({ rivals: [theirs] })), []);
});

test('a contested name is refused when its contest is locked, closed to new entries, or already entered', () => {
  const MIN = 60000;
  const running = (joinLeft) => contest({ contenders: [entry(OTHER)], endsAt: 1000000 + joinLeft + 45 * MIN, joinUntil: 1000000 + joinLeft });
  assert.deepEqual(dpnsProblems(contestedDomain, funded()), []);
  assert.deepEqual(dpnsProblems(contestedDomain, funded({ contest: running(30 * MIN) })), []);
  assert.match(dpnsProblems(contestedDomain, funded({ contest: running(5 * MIN) }))[0], /the contest for dti-rehearsal-a\.dash can no longer be joined: Platform takes new entries only in the first part of a contest, and that ends in 5 minutes/);
  assert.deepEqual(dpnsProblems(contestedDomain, funded({ contest: running(5 * MIN), preorder: onChain(50 * MIN), nonce: 3n }), { broadcasting: true }), []);
  assert.match(dpnsProblems(contestedPreorder, funded({ contest: running(-3 * 60 * MIN) }))[0], /can no longer be joined.*ended 3 hours ago/);
  assert.match(dpnsProblems(contestedPreorder, funded({ contest: contest({ contenders: [entry(OTHER)] }) }))[0], /a contest for dti-rehearsal-a\.dash is running, but Platform did not say when it ends/);
  assert.match(dpnsProblems(contestedPreorder, funded({ contest: contest({ locked: true }) }))[0], /the contest for dti-rehearsal-a\.dash is locked: masternodes voted that nobody gets the name/);
  assert.match(dpnsProblems(contestedPreorder, funded({ contest: running(30 * MIN), ...{} , contest: { ...running(30 * MIN), contenders: [entry(OTHER), entry(OWNER)] } }))[0], /has already entered the contest for dti-rehearsal-a\.dash/);
  assert.match(dpnsProblems(contestedDomain, funded({ fundToJoin: 20000000000n }))[0], /joining the contest for dti-rehearsal-a\.dash now costs 20000000000 credits, more than the 10000000000 this proposal states/);
  assert.match(dpnsProblems({ ...contestedDomain, contestFund: '30000000000' }, funded())[0], /may pay up to 30000000000 credits \(0\.3 DASH\) into the contest, far more than the 10000000000 joining costs now/);
  assert.match(dpnsProblems(contestedDomain, funded({ balance: 10000000000n }))[0], /holds 10000000000 credits; this step needs about 10200000000/);
});

const HASH = 'sys.hash.sha256d';
const NAME = ['normalizedLabel', { const: '.' }, 'normalizedParentDomainName'];
const dpnsV3 = () => ({
  version: 3,
  documentSchemas: {
    preorder: { ttl: 3600, properties: { ownerNameHash: { type: 'bytes' }, nameHash: { type: 'bytes' } } },
    domain: {
      indices: [{ name: 'parentNameAndLabel', properties: [{ normalizedParentDomainName: 'asc' }, { normalizedLabel: 'asc' }], contested: { fieldMatches: [{ field: 'normalizedLabel', regexPattern: '^[a-zA-Z01-]{3,19}$' }], resolution: 0, description: 'masternode vote' } }],
      creatorRefersTo: { type: 'deletableDocument', documentType: 'preorder', findBy: { $ownerId: '$ownerId', nameHash: { function: HASH, params: NAME } }, where: { $ownerId: '$ownerId' }, constraints: { minimumAgeBlocks: 1, chooseFirst: { among: 'nameHash', validWhen: { ownerNameHash: { function: HASH, params: ['$ownerId', ...NAME] } }, by: ['$createdAtBlockHeight'] } }, consume: true },
    },
  },
});

// A Platform holding the DPNS v3 contract; the test edits `world` to move it along.
function fakePlatform(world = {}) {
  Object.assign(world, { contract: dpnsV3(), domains: {}, preorders: [], contenders: {}, nonce: 0n, balance: 10n ** 12n, time: Date.now(), height: 810000, sent: [], ...world });
  const doc = (json) => ({ toJSON: () => json });
  const sdk = {
    contracts: { fetch: async () => ({ toJSON: () => world.contract }) },
    dpns: { isNameAvailable: async (label) => !Object.hasOwn(world.domains, normalizeLabel(label)) },
    documents: {
      query: async ({ documentTypeName, where }) => new Map(documentTypeName === 'domain'
        ? (world.domains[where[1][2]] ? [['d', doc({ $ownerId: world.domains[where[1][2]] })]] : [])
        : world.preorders.filter((p) => (where[0][0] === '$ownerId' ? p.$ownerId : p.nameHash) === where[0][2]).sort((a, b) => a.$createdAtBlockHeight - b.$createdAtBlockHeight).map((p) => [p.$id, doc(p)])),
      get: async (_contract, type, id) => (type === 'preorder' ? world.preorders.find((p) => p.$id === id) : world.documents?.[id]) ?? undefined,
      contestFundToJoin: async (d) => (isContestedLabel(d.toJSON().label) ? { indexName: 'parentNameAndLabel', credits: world.fund ?? 10000000000n } : undefined),
    },
    voting: {
      contestedResourceVoteState: async ({ indexValues }) => ({
        contenders: (world.contenders[indexValues[1]] ?? []).map((c) => ({ identityId: { toBase58: () => c.id }, serializedDocument: c.document })),
        winner: world.winners?.[indexValues[1]] ? { kind: world.winners[indexValues[1]] } : undefined,
      }),
      votePollsByEndDate: async ({ startTimeMs, startTimeIncluded }) => (world.polls ?? []).filter((e) => (startTimeIncluded ? e.end >= startTimeMs : e.end > startTimeMs)).map((e) => ({ timestampMs: e.end, votePolls: [{ toJSON: () => ({ $type: 'contestedDocumentResourceVotePoll', contractId: DPNS_CONTRACT_ID, documentTypeName: 'domain', indexName: 'parentNameAndLabel', indexValues: ['dash', e.label] }) }] })),
    },
    system: { status: async () => ({ toJSON: () => ({ time: { block: String(world.time) }, chain: { latestBlockHeight: String(world.height) }, version: { protocol: { drive: { current: 15 } } } }) }) },
    identities: { balance: async () => world.balance, contractNonce: async () => world.nonce, nonce: async () => 0n, fetch: async () => ({ revision: 1n, publicKeys: Object.values(keys).map((k) => ({ toJSON: () => ({ id: k.keyId, data: Buffer.from(k.groupPublicKey, 'hex').toString('base64') }) })) }) },
    stateTransitions: {
      broadcastStateTransition: async (st) => {
        const t = (await sdkModule()).BatchTransition.fromStateTransition(st).toJSON().transitions[0];
        world.sent.push(t.$type);
        world.height += 1;
        world.nonce = BigInt(t.$identityContractNonce);
        if (t.$type === 'preorder') world.preorders.push({ $id: t.$id, $ownerId: OWNER, nameHash: t.nameHash, ownerNameHash: t.ownerNameHash, $createdAt: world.time, $createdAtBlockHeight: world.height });
        else {
          world.preorders = world.preorders.filter((x) => x.$ownerId !== OWNER);
          if (t.$prefundedVotingBalance) {
            world.contenders[t.normalizedLabel] = [...(world.contenders[t.normalizedLabel] ?? []), { id: OWNER, document: Uint8Array.from([3, 3, ...unbase58(t.$id), 9]) }];
            world.polls = [...(world.polls ?? []), { label: t.normalizedLabel, end: BigInt(world.time + 5400000) }];
          }
          else { world.domains[t.normalizedLabel] = OWNER; world.documents = { ...world.documents, [t.$id]: { $id: t.$id } }; }
        }
      },
      waitForResponse: async () => {},
    },
  };
  return { sdk, world };
}

test('this tool builds names only against the DPNS contract it knows', async () => {
  assert.deepEqual(await dpnsRules(fakePlatform().sdk), { ttlMs: HOUR });
  for (const change of [(r) => { r.constraints.minimumAgeBlocks = 2; }, (r) => { r.consume = false; }, (r) => { r.constraints.chooseFirst.by = ['$createdAt']; }, (r) => { r.type = 'document'; }]) {
    const other = dpnsV3();
    change(other.documentSchemas.domain.creatorRefersTo);
    await assert.rejects(dpnsRules(fakePlatform({ contract: other }).sdk), /does not declare the preorder this tool builds/);
  }
  const unlocked = dpnsV3();
  unlocked.documentSchemas.domain.indices[0].contested.resolution = 1;
  await assert.rejects(dpnsRules(fakePlatform({ contract: unlocked }).sdk), /does not declare the preorder this tool builds/);
  const reordered = dpnsV3();
  reordered.documentSchemas.domain.indices[0].properties.reverse();
  await assert.rejects(dpnsRules(fakePlatform({ contract: reordered }).sdk), /does not declare the preorder this tool builds/);
  const salted = dpnsV3();
  delete salted.documentSchemas.domain.creatorRefersTo;
  salted.version = 2;
  await assert.rejects(dpnsRules(fakePlatform({ contract: salted }).sdk), /DPNS contract \(version 2\) does not declare the preorder this tool builds/);
  const rehashed = dpnsV3();
  rehashed.documentSchemas.domain.creatorRefersTo.findBy.nameHash.params = ['label', { const: '.' }, 'normalizedParentDomainName'];
  await assert.rejects(dpnsRules(fakePlatform({ contract: rehashed }).sdk), /does not declare the preorder this tool builds/);
  const wider = dpnsV3();
  wider.documentSchemas.domain.indices[0].contested.fieldMatches[0].regexPattern = '^[a-zA-Z01-]{3,25}$';
  await assert.rejects(dpnsRules(fakePlatform({ contract: wider }).sdk), /does not declare the preorder this tool builds/);
});

test('on Platform, a domain step needs its preorder on chain or proposed in the group', async () => {
  const { sdk, world } = fakePlatform();
  const lone = await room(domain);
  assert.match((await dpnsChecks(sdk, lone.s, domain)).problems[0], /no preorder of DTI-Rehearsal-20261218\.dash by this identity is on chain or proposed in this group/);
  const pair = await room(preorder, domain);
  assert.deepEqual((await dpnsChecks(sdk, pair.s, domain)).problems, []);
  world.preorders.push({ $id: 'PRE', $ownerId: OWNER, nameHash: Buffer.from(preorderHashes(OWNER, domain.label).nameHash).toString('base64'), $createdAt: world.time - 20 * 60000, $createdAtBlockHeight: 809990 });
  const live = await dpnsChecks(sdk, lone.s, domain);
  assert.deepEqual(live.problems, []);
  assert.match(live.notes[0], /^step 1 is on chain: preorder PRE of DTI-Rehearsal-20261218\.dash by this identity, in block 809990; it expires in 40 minutes, and step 2 must be on chain before then/);
  world.preorders[0].nameHash = Buffer.from(preorderHashes(OWNER, 'another-name-9').nameHash).toString('base64');
  assert.match((await dpnsChecks(sdk, lone.s, domain)).problems[0], /no preorder of/);
});

function session(t, make, world) {
  process.env.DTI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dti-dpns-'));
  const home = process.env.DTI_HOME;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const s = make();
  const { sdk } = fakePlatform(world);
  s.data = openRoom(ROOM);
  addMessages(s.data, messages);
  Object.assign(s, {
    pollMs: 1, settleMs: 200, sync: async () => {}, sdk: async () => sdk,
    identity: () => ({ identityId: OWNER, network: 'testnet', keys: Object.fromEntries(Object.values(keys).map((k) => [k.keyId, { keyId: k.keyId, cid, slot: k.slot, purpose: k.purpose, securityLevel: k.securityLevel }])) }),
    chainContext: async () => ({ sdk, nonce: 0n, revision: 1n, protocolVersion: 15 }),
    post: async (envelopes) => { addMessages(s.data, envelopes); return envelopes; },
  });
  return s;
}
const signAll = (s, ...ids) => { for (const id of ids) for (const p of ps.slice(0, 2)) addMessages(s.data, [approve(p.seed, p.keys, ROOM, s.state(), id)]); };

for (const [label, make] of [['the CLI session', () => new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' })], ['the hosted page', () => new NetworkSession({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR', relay: 'http://127.0.0.1:1', network: 'testnet' })]]) {
  test(`${label}: one action checks a name and proposes both steps, and broadcasting step 1 sends step 2 after it`, async (t) => {
    const world = { nonce: 6n };
    const s = session(t, make, world);
    const check = await s.checkName({ label: 'Alice-Oil-2026.dash' });
    assert.deepEqual({ name: check.name, storedAs: check.storedAs, contested: check.contested, available: check.available, steps: check.steps, problems: check.problems },
      { name: 'Alice-Oil-2026.dash', storedAs: 'a11ce-011-2026.dash', contested: false, available: true, steps: ['preorder', 'domain'], problems: [] });
    assert.equal(Object.keys(s.state().proposals).length, 0);

    const out = await s.prepare('dpns-name', { label: 'Alice-Oil-2026.dash', signer: 'high' });
    const [one, two] = out.proposals.map((x) => s.findProposal(x.id).p);
    assert.deepEqual([one.body.intent.step, one.body.intent.identityContractNonce, two.body.intent.step, two.body.intent.identityContractNonce], ['preorder', '7', 'domain', '8']);
    assert.equal(one.body.intent.label, 'Alice-Oil-2026');
    assert.equal(Object.hasOwn(two.body.intent, 'contestFund'), false);
    assert.notEqual(one.body.intent.entropy, two.body.intent.entropy);
    assert.deepEqual((await s.review(two.id)).problems, []);

    signAll(s, one.id);
    await assert.rejects(s.execute(one.id), /not sent: step 2 of Alice-Oil-2026\.dash \(proposal \w{12}\) is still collecting signatures\. The preorder expires an hour after it lands/);
    assert.deepEqual(world.sent, []);
    signAll(s, two.id);
    await assert.rejects(s.execute(two.id), /not sent: no preorder of Alice-Oil-2026\.dash by this identity is on chain; broadcast step 1/);
    assert.deepEqual(world.sent, []);

    const done = await s.execute(one.id);
    assert.equal(done.ok, true);
    assert.equal(done.next.ok, true);
    assert.equal(done.next.id, two.id);
    assert.deepEqual(world.sent, ['preorder', 'domain']);
    assert.equal(world.domains['a11ce-011-2026'], OWNER);
    assert.deepEqual([s.findProposal(one.id).p.status, s.findProposal(two.id).p.status], ['executed', 'executed']);

    await assert.rejects(s.prepare('dpns-name', { label: 'ALICE-OIL-2026', signer: 'high' }), /ALICE-OIL-2026\.dash is already registered to this identity/);
    assert.equal((await s.execute(two.id)).note, 'already on Platform: a proved read shows this change; not broadcast again');
    assert.deepEqual(world.sent, ['preorder', 'domain']);
  });
}

test('a contested name says so before anything is proposed, and its domain step states the fund', async (t) => {
  const world = {};
  const s = session(t, () => new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' }), world);
  const check = await s.checkName({ label: 'yappr' });
  assert.equal(check.contested, true);
  assert.equal(check.contestFund, '10000000000');
  assert.equal(check.needs, 10000000000n + 2n * DPNS_FEE_ALLOWANCE);
  assert.match(check.lines.join('\n'), /CONTESTED name.*the identity owns the name only if it wins/);
  const out = await s.prepare('dpns-name', { label: 'yappr', signer: 'high' });
  const [one, two] = out.proposals.map((x) => s.findProposal(x.id).p.body.intent);
  assert.equal(Object.hasOwn(one, 'contestFund'), false);
  assert.equal(two.contestFund, '10000000000');
  signAll(s, ...out.proposals.map((x) => x.id));
  const done = await s.execute(out.proposals[0].id);
  assert.equal(done.next.ok, true);
  assert.deepEqual(world.contenders.yappr.map((c) => c.id), [OWNER]);
  assert.equal(Object.hasOwn(world.domains, 'yappr'), false);
  assert.match((await s.checkName({ label: 'yappr' })).problems[0], /has already entered the contest for yappr\.dash/);

  const dear = session(t, () => new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' }), { balance: 10000000000n });
  await assert.rejects(dear.prepare('dpns-name', { label: 'yappr', signer: 'high' }), /holds 10000000000 credits \(0\.1 DASH\); registering yappr\.dash needs about 10400000000 \(0\.104 DASH\); add funds first/);
});

test('a name is refused before proposing when it is invalid, taken, or signed with the wrong key; a live preorder is resumed', async (t) => {
  const world = { domains: { taken123: OTHER } };
  const s = session(t, () => new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' }), world);
  await assert.rejects(s.prepare('dpns-name', { label: 'no', signer: 'high' }), /"no" is not a name Platform accepts/);
  await assert.rejects(s.prepare('dpns-name', { label: 'bad--name', signer: 'high' }), /is not a name Platform accepts/);
  await assert.rejects(s.prepare('dpns-name', { label: 'Taken123', signer: 'high' }), new RegExp(`Taken123\\.dash is already registered to identity ${OTHER}`));
  await assert.rejects(s.prepare('dpns-name', { label: 'free-name-9', signer: 'transfer' }), /takes a CRITICAL or HIGH authentication key, and key 3 \(transfer\) is TRANSFER\/CRITICAL/);
  await assert.rejects(s.prepare('dpns-name', { label: 'free-name-9', signer: 'master' }), /key 0 \(master\) is AUTHENTICATION\/MASTER/);
  assert.equal(Object.keys(s.state().proposals).length, 0);

  const hash = Buffer.from(preorderHashes(OWNER, 'free-name-9').nameHash).toString('base64');
  world.preorders.push({ $id: 'PRE', $ownerId: OWNER, nameHash: hash, $createdAt: world.time - 20 * 60000, $createdAtBlockHeight: 809990 });
  world.nonce = 3n;
  const resumed = await s.prepare('dpns-name', { label: 'free-name-9', signer: 'critical' });
  assert.equal(resumed.resumedPreorder, 'PRE');
  assert.deepEqual(resumed.proposals.map((x) => x.step), ['domain']);
  assert.equal(s.findProposal(resumed.id).p.body.intent.identityContractNonce, '4');
  world.preorders[0].$createdAt = world.time - 55 * 60000;
  await assert.rejects(s.prepare('dpns-name', { label: 'free-name-9', signer: 'high' }), /earlier preorder of free-name-9\.dash \(PRE\) expires in 5 minutes, too soon to collect signatures/);
});

test('step 1 is not broadcast when step 2 could no longer follow it', async (t) => {
  const make = () => new Session({ mnemonic: MNEMONICS[0], passphrase: 'TREZOR' });
  const proposed = async (world, label = 'yappr') => {
    const s = session(t, make, world);
    const out = await s.prepare('dpns-name', { label, signer: 'high' });
    signAll(s, ...out.proposals.map((x) => x.id));
    return { s, one: out.proposals[0].id, two: out.proposals[1].id };
  };
  const poor = {};
  const a = await proposed(poor);
  poor.balance = 300000000n;
  await assert.rejects(a.s.execute(a.one), /not sent: step 2 \(proposal \w{12}\) could not follow the preorder: the identity holds 300000000 credits; this step needs about 10200000000/);
  assert.deepEqual(poor.sent, []);

  const dearer = {};
  const b = await proposed(dearer);
  dearer.fund = 20000000000n;
  await assert.rejects(b.s.execute(b.one), /not sent: step 2 .* could not follow the preorder: joining the contest for yappr\.dash now costs 20000000000 credits/);
  assert.deepEqual(dearer.sent, []);

  const closed = {};
  const c = await proposed(closed);
  closed.contenders.yappr = [{ id: OTHER, document: null }];
  closed.polls = [{ label: 'yappr', end: BigInt(closed.time + 20 * 60000) }];
  await assert.rejects(c.s.execute(c.one), /could not follow the preorder: the contest for yappr\.dash can no longer be joined/);
  closed.polls = [{ label: 'yappr', end: BigInt(closed.time + 80 * 60000) }];
  assert.equal((await c.s.execute(c.one)).next.ok, true);
  assert.deepEqual(closed.contenders.yappr.map((x) => x.id), [OTHER, OWNER]);

  const locked = {};
  const d = await proposed(locked);
  locked.winners = { yappr: 'Locked' };
  await assert.rejects(d.s.execute(d.one), /the contest for yappr\.dash is locked/);

  const spent = {};
  const e = await proposed(spent, 'free-name-77');
  spent.nonce = 2n;
  await assert.rejects(e.s.execute(e.one), /DPNS contract nonce is already 2, so this step \(nonce 2\) can no longer apply/);
  assert.deepEqual(spent.sent, []);

  const taken = {};
  const f = await proposed(taken, 'free-name-77');
  taken.preorders.push({ $id: 'THEIRS', $ownerId: OTHER, nameHash: Buffer.from(preorderHashes(OTHER, 'free-name-77').nameHash).toString('base64'), ownerNameHash: Buffer.from(preorderHashes(OTHER, 'free-name-77').ownerNameHash).toString('base64'), $createdAt: taken.time, $createdAtBlockHeight: taken.height });
  await assert.rejects(f.s.execute(f.one), new RegExp(`identity ${OTHER} preordered free-name-77\\.dash first`));
  taken.preorders[0].ownerNameHash = Buffer.from(preorderHashes(OWNER, 'free-name-77').ownerNameHash).toString('base64');
  assert.equal((await f.s.execute(f.one)).next.ok, true);
});

test('a contest entry is confirmed by this proposal\'s own document, not by another entry of the same identity', async () => {
  const { sdk, world } = fakePlatform();
  world.contenders.yappr = [{ id: OTHER, document: Uint8Array.from([3, 3, ...unbase58(OTHER)]) }, { id: OWNER, document: Uint8Array.from([3, 3, ...unbase58('D81188RyZzF98D38siBzzayepQk6i9Ssf1C8BFr94ABz'), 7]) }];
  world.polls = [{ label: 'yappr', end: BigInt(world.time + 80 * 60000) }];
  const found = await contestOf(sdk, 'YAPPR', { network: 'testnet', now: world.time });
  assert.equal(found.endsAt, world.time + 80 * 60000);
  assert.equal(found.joinUntil, world.time + 35 * 60000);
  assert.equal((await contestOf(sdk, 'yappr', { network: 'mainnet', now: world.time })).joinUntil, world.time + 80 * 60000 - 7 * 24 * 3600000);
  assert.equal(enteredBy(found, OWNER), true);
  assert.equal(enteredBy(found, OWNER, 'D81188RyZzF98D38siBzzayepQk6i9Ssf1C8BFr94ABz'), true);
  assert.equal(enteredBy(found, OWNER, 'AcDwaADetx6Q9tShUsdxSAQkrDBJjk2yGMkT1256h7KU'), false);
  assert.equal(enteredBy(found, '7nVXwBc8CH98WmLBHWbE3QooBhEdw5j6Eqie3MN39fKY'), false);
  assert.equal((await contestOf(sdk, 'yappr', { network: null, now: world.time })).joinUntil, world.time + 80 * 60000 - 7 * 24 * 3600000);
  world.winners = { yappr: 'WonByIdentity' };
  assert.deepEqual((({ locked, decided, joinUntil }) => ({ locked, decided, joinUntil }))(await contestOf(sdk, 'yappr', { network: 'testnet', now: world.time })), { locked: false, decided: true, joinUntil: null });
  world.winners = { yappr: 'Locked' };
  assert.equal((await contestOf(sdk, 'yappr', { network: 'testnet', now: world.time })).locked, true);
});
