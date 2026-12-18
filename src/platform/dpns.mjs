import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { retry } from './sdk.mjs';
import { assert, canonical, hex, unhex, unbase58, toPlain, base64ToHex } from '../util.mjs';

export const DPNS_CONTRACT_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec';
export const DPNS_PARENT = 'dash';
export const DPNS_STEPS = ['preorder', 'domain'];
export const CONTESTED_INDEX = 'parentNameAndLabel';
export const CREDITS_PER_DASH = 100000000000n;
export const DPNS_FEE_ALLOWANCE = 200000000n;
export const REVEAL_MARGIN_MS = 60000;
export const RESUME_MARGIN_MS = 10 * 60000;

const HASH = 'sys.hash.sha256d';
const NAME_PARAMS = ['normalizedLabel', { const: '.' }, 'normalizedParentDomainName'];
const CONTESTED_PATTERN = '^[a-zA-Z01-]{3,19}$';
const REFERS_TO = {
  type: 'deletableDocument', documentType: 'preorder', findBy: { $ownerId: '$ownerId', nameHash: { function: HASH, params: NAME_PARAMS } }, where: { $ownerId: '$ownerId' },
  constraints: { minimumAgeBlocks: 1, chooseFirst: { among: 'nameHash', validWhen: { ownerNameHash: { function: HASH, params: ['$ownerId', ...NAME_PARAMS] } }, by: ['$createdAtBlockHeight'] } }, consume: true,
};
// How long a contest runs and how long others may join it (rs-platform-version: dpp voting and validation versions).
const CONTEST = { mainnet: { voteMs: 1209600000, joinMs: 604800000 }, other: { voteMs: 5400000, joinMs: 2700000 } };

export const bareLabel = (name) => String(name ?? '').trim().replace(/\.dash$/i, '');
export const isValidLabel = (label) => typeof label === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]{1,61}[a-zA-Z0-9]$/.test(label) && !label.includes('--');
export const normalizeLabel = (label) => label.replace(/[oO]/g, '0').replace(/[iIlL]/g, '1').toLowerCase();
export const isContestedLabel = (label) => /^[a-z01-]{3,19}$/.test(normalizeLabel(label));
export const fullName = (label) => `${label}.${DPNS_PARENT}`;
export const dashOf = (credits) => {
  const c = BigInt(credits);
  const frac = (c % CREDITS_PER_DASH).toString().padStart(11, '0').replace(/0+$/, '');
  return `${c / CREDITS_PER_DASH}${frac ? `.${frac}` : ''}`;
};

const sha256d = (bytes) => sha256(sha256(bytes));
const minutes = (ms) => `${Math.max(0, Math.round(ms / 60000))} minute${Math.round(ms / 60000) === 1 ? '' : 's'}`;

export function preorderHashes(ownerId, label) {
  const owner = unbase58(ownerId);
  assert(owner.length === 32, `${ownerId} is not a 32-byte identifier`);
  const name = utf8ToBytes(fullName(normalizeLabel(label)));
  return { nameHash: sha256d(name), ownerNameHash: sha256d(concatBytes(owner, name)) };
}

export function dpnsDocument(m, { ownerId, step, label, entropy }) {
  const owner = unbase58(ownerId);
  const fields = step === 'preorder'
    ? preorderHashes(ownerId, label)
    : { label, normalizedLabel: normalizeLabel(label), parentDomainName: DPNS_PARENT, normalizedParentDomainName: DPNS_PARENT, records: { identity: owner }, subdomainRules: { allowSubdomains: false } };
  return m.Document.fromObject({ $formatVersion: '0', $id: new Uint8Array(32), $ownerId: owner, $dataContractId: unbase58(DPNS_CONTRACT_ID), $type: step, $entropy: unhex(entropy), ...fields });
}

export function contestLines(intent) {
  if (!isContestedLabel(intent.label)) return ['registers at once: the name is not a contested one, so the identity owns it as soon as step 2 is on chain'];
  const fund = intent.contestFund === undefined ? '' : ` Step 2 pays the contest's fund, at most ${intent.contestFund} credits (${dashOf(intent.contestFund)} DASH), which is not returned, win or lose.`;
  return [`CONTESTED name (3 to 19 characters of a-z, 0, 1 and - once normalized): step 2 does not register it. It enters the identity in a contest that masternodes vote on (about two weeks on Mainnet, 90 minutes on test networks), and the identity owns the name only if it wins.${fund}`];
}

const sameJson = (a, b) => {
  try {
    return canonical(a ?? null) === canonical(b ?? null);
  } catch {
    return false;
  }
};

export async function dpnsRules(sdk) {
  const contract = await retry(() => sdk.contracts.fetch(DPNS_CONTRACT_ID));
  assert(contract, 'the DPNS contract was not found on this network');
  const json = toPlain(contract.toJSON());
  const pre = json.documentSchemas?.preorder;
  const dom = json.documentSchemas?.domain;
  const contested = dom?.indices?.find((i) => i.name === CONTESTED_INDEX);
  const ok = pre?.properties?.nameHash && pre.properties.ownerNameHash && sameJson(dom?.creatorRefersTo, REFERS_TO)
    && sameJson(contested?.properties, [{ normalizedParentDomainName: 'asc' }, { normalizedLabel: 'asc' }])
    && sameJson(contested?.contested?.fieldMatches, [{ field: 'normalizedLabel', regexPattern: CONTESTED_PATTERN }]) && contested.contested.resolution === 0
    && Number.isSafeInteger(pre.ttl) && pre.ttl > 0;
  assert(ok, `this network's DPNS contract (version ${json.version}) does not declare the preorder this tool builds (DPNS v3, protocol 15); registering a name here needs a newer dti`);
  return { ttlMs: pre.ttl * 1000 };
}

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const contains = (bytes, part) => Boolean(bytes) && hex(bytes).includes(hex(part));

// The contest for a contested name: who entered (with each entry's serialized document), whether it is locked,
// and until when it can be joined (null while nobody has entered).
export async function contestOf(sdk, label, { network, now }) {
  const values = [DPNS_PARENT, normalizeLabel(label)];
  const state = await sdk.voting.contestedResourceVoteState({ dataContractId: DPNS_CONTRACT_ID, documentTypeName: 'domain', indexName: CONTESTED_INDEX, indexValues: values, resultType: 'documents', includeLockedAndAbstaining: true });
  const contenders = state.contenders.map((c) => ({ id: c.identityId?.toBase58(), document: c.serializedDocument ?? null })).filter((c) => c.id);
  const kind = state.winner?.kind ?? null;
  const contest = { contenders, locked: kind === 'Locked', decided: kind === 'WonByIdentity' || kind === 'Locked', endsAt: null, joinUntil: null };
  if (!contenders.length || contest.decided || contest.locked || now === null) return contest;
  // An unnamed network gets Mainnet's window, the one that refuses more.
  const window = network && network !== 'mainnet' ? CONTEST.other : CONTEST.mainnet;
  const PAGE = 100;
  let from = BigInt(now) - 600000n;
  for (let page = 0; page < 50 && contest.endsAt === null; page++) {
    const entries = await sdk.voting.votePollsByEndDate({ startTimeMs: from, startTimeIncluded: true, endTimeMs: BigInt(now + CONTEST.mainnet.voteMs), limit: PAGE });
    for (const entry of entries) {
      if (entry.votePolls.some((poll) => sameJson(toPlain(poll.toJSON()), { $type: 'contestedDocumentResourceVotePoll', contractId: DPNS_CONTRACT_ID, documentTypeName: 'domain', indexName: CONTESTED_INDEX, indexValues: values }))) contest.endsAt = Number(entry.timestampMs);
    }
    const last = entries.length ? BigInt(entries.at(-1).timestampMs) : from;
    if (entries.reduce((n, e) => n + e.votePolls.length, 0) < PAGE || last === from) break;
    from = last;
  }
  if (contest.endsAt !== null) contest.joinUntil = contest.endsAt - (window.voteMs - window.joinMs);
  return contest;
}

export const enteredBy = (contest, ownerId, documentId) => Boolean(contest?.contenders.some((c) => c.id === ownerId && (!documentId || contains(c.document, unbase58(documentId)))));

const first = (map) => [...(map?.values?.() ?? [])].find(Boolean) ?? null;
const docs = (map) => [...(map?.values?.() ?? [])].filter(Boolean).map((d) => toPlain(d.toJSON()));

export async function dpnsState(sdk, m, intent, network) {
  const { ownerId, label } = intent;
  const rules = await dpnsRules(sdk);
  const { nameHash } = preorderHashes(ownerId, label);
  const name = utf8ToBytes(fullName(normalizeLabel(label)));
  const available = await retry(() => sdk.dpns.isNameAvailable(label));
  const holder = first(await retry(() => sdk.documents.query({ dataContractId: DPNS_CONTRACT_ID, documentTypeName: 'domain', where: [['normalizedParentDomainName', '==', DPNS_PARENT], ['normalizedLabel', '==', normalizeLabel(label)]], limit: 1 })));
  const own = docs(await retry(() => sdk.documents.query({ dataContractId: DPNS_CONTRACT_ID, documentTypeName: 'preorder', where: [['$ownerId', '==', ownerId]], limit: 100 })));
  const named = docs(await retry(() => sdk.documents.query({ dataContractId: DPNS_CONTRACT_ID, documentTypeName: 'preorder', where: [['nameHash', '==', b64(nameHash)]], orderBy: [['$createdAtBlockHeight', 'asc']], limit: 100 })));
  const status = toPlain((await retry(() => sdk.system.status())).toJSON());
  const now = Math.max(Number(status.time?.block ?? 0), Date.now());
  const balance = BigInt((await retry(() => sdk.identities.balance(ownerId))) ?? 0n);
  const nonce = BigInt((await retry(() => sdk.identities.contractNonce(ownerId, DPNS_CONTRACT_ID))) ?? 0n) & 0xffffffffffn;
  const holds = (d) => typeof d.nameHash === 'string' && base64ToHex(d.nameHash) === hex(nameHash);
  const told = (d) => ({ id: d.$id, owner: d.$ownerId, createdAt: Number(d.$createdAt), height: Number(d.$createdAtBlockHeight), expiresAt: Number(d.$createdAt) + rules.ttlMs });
  const pj = [...own, ...named].find((d) => d.$ownerId === ownerId && holds(d)) ?? null;
  const preorder = pj ? told(pj) : null;
  // Another identity's preorder of the same name counts only if it knew the name: its ownerNameHash must be its own.
  const valid = (d) => typeof d.ownerNameHash === 'string' && base64ToHex(d.ownerNameHash) === hex(sha256d(concatBytes(unbase58(d.$ownerId), name)));
  const rivals = named.filter((d) => d.$ownerId !== ownerId && holds(d) && valid(d)).map(told).filter((r) => r.expiresAt > now);
  let fundToJoin = null;
  let contest = null;
  if (isContestedLabel(label)) {
    const fund = await retry(() => sdk.documents.contestFundToJoin(dpnsDocument(m, { ownerId, label, step: 'domain', entropy: '00'.repeat(32) })));
    assert(fund && fund.indexName === CONTESTED_INDEX, `Platform does not treat ${fullName(label)} as a contested name, but this tool does; nothing was sent`);
    fundToJoin = BigInt(fund.credits);
    contest = await retry(() => contestOf(sdk, label, { network, now }));
  }
  return { rules, available, holder: holder ? toPlain(holder.toJSON()).$ownerId : null, preorder, rivals, now, height: Number(status.chain?.latestBlockHeight ?? 0), balance, nonce, fundToJoin, contest };
}


const span = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  return m >= 2880 ? `${Math.round(m / 1440)} days` : m >= 120 ? `${Math.round(m / 60)} hours` : `${m} minute${m === 1 ? '' : 's'}`;
};

export function dpnsProblems(intent, st, { broadcasting = false, documentId = null } = {}) {
  const problems = [];
  const name = fullName(intent.label);
  const pre = st.preorder;
  const left = pre ? pre.expiresAt - st.now : 0;
  const margin = broadcasting ? REVEAL_MARGIN_MS : RESUME_MARGIN_MS;
  if (enteredBy(st.contest, intent.ownerId)) problems.push(`this identity has already entered the contest for ${name}; the masternode vote decides it`);
  if (!st.available) problems.push(st.holder === intent.ownerId ? `${name} is already registered to this identity` : st.holder ? `${name} is already registered to identity ${st.holder}` : `${name} cannot be registered: it was given up for good (tombstoned)`);
  if (st.contest?.locked) problems.push(`the contest for ${name} is locked: masternodes voted that nobody gets the name, and Platform refuses new entries`);
  else if (st.contest?.contenders.length && !st.contest.decided) {
    if (st.contest.joinUntil === null) problems.push(`a contest for ${name} is running, but Platform did not say when it ends, so this tool cannot tell whether it can still be joined`);
    else if (st.contest.joinUntil - st.now < margin) problems.push(`the contest for ${name} can no longer be joined: Platform takes new entries only in the first part of a contest, and that ${st.contest.joinUntil > st.now ? `ends in ${span(st.contest.joinUntil - st.now)}` : `ended ${span(st.now - st.contest.joinUntil)} ago`}`);
  }
  if (intent.contestFund === undefined && !isContestedLabel(intent.label)) {
    const ahead = (st.rivals ?? []).find((r) => !pre || r.height < pre.height);
    if (ahead) problems.push(`identity ${ahead.owner} preordered ${name} first (preorder ${ahead.id}, block ${ahead.height}), and Platform gives a name to its earliest preorder; this registration would be refused until that preorder is used or expires, in about ${span(ahead.expiresAt - st.now)}`);
  }
  if (intent.step === 'preorder') {
    if (pre && pre.id !== documentId) problems.push(`this identity already holds a preorder of ${name} (${pre.id}), which expires in ${minutes(left)}; Platform refuses a second one`);
  } else if (pre && left < REVEAL_MARGIN_MS) {
    problems.push(`the preorder of ${name} (${pre.id}) has expired or expires within a minute, so Platform would refuse the name; propose the name again once the preorder is gone`);
  } else if (broadcasting && !pre) {
    problems.push(`no preorder of ${name} by this identity is on chain; broadcast step 1 (the preorder) first`);
  }
  if (st.nonce !== undefined && /^[0-9]{1,20}$/.test(String(intent.identityContractNonce)) && BigInt(intent.identityContractNonce) <= st.nonce && !(pre && pre.id === documentId)) problems.push(`the identity's DPNS contract nonce is already ${st.nonce}, so this step (nonce ${intent.identityContractNonce}) can no longer apply; propose the name again`);
  if (intent.contestFund !== undefined && st.fundToJoin !== null) {
    if (st.fundToJoin > BigInt(intent.contestFund)) problems.push(`joining the contest for ${name} now costs ${st.fundToJoin} credits, more than the ${intent.contestFund} this proposal states; propose the name again`);
    if (BigInt(intent.contestFund) > 2n * st.fundToJoin) problems.push(`this proposal states it may pay up to ${intent.contestFund} credits (${dashOf(intent.contestFund)} DASH) into the contest, far more than the ${st.fundToJoin} joining costs now`);
  }
  const needs = DPNS_FEE_ALLOWANCE + (intent.step === 'domain' ? BigInt(intent.contestFund ?? 0) : 0n);
  if (st.balance < needs) problems.push(`the identity holds ${st.balance} credits; this step needs about ${needs} (${dashOf(needs)} DASH); add funds first`);
  return problems;
}

export function contestNotes(label, st) {
  const c = st.contest;
  if (!c || c.locked || c.decided) return [];
  if (!c.contenders.length) return [`nobody has entered a contest for ${fullName(label)} yet; this entry would open one`];
  return [`the contest for ${fullName(label)} is already running with ${c.contenders.length} contender${c.contenders.length === 1 ? '' : 's'}${c.endsAt === null ? '' : `: the vote ends in ${span(c.endsAt - st.now)}, and new entries are taken for another ${span(c.joinUntil - st.now)}`}`];
}

export function dpnsNotes(intent, st) {
  const pre = st.preorder;
  if (intent.step !== 'domain' || !pre) return contestNotes(intent.label, st);
  return [...contestNotes(intent.label, st), `step 1 is on chain: preorder ${pre.id} of ${fullName(intent.label)} by this identity, in block ${pre.height}; it expires in ${minutes(pre.expiresAt - st.now)}, and step 2 must be on chain before then`];
}

export const sameName = (a, b) => a?.type === 'dpns-name' && b?.type === 'dpns-name' && a.ownerId === b.ownerId && a.label === b.label;

// The other step of the same registration: the proposal for the same identity and name on the neighbouring DPNS
// contract nonce (the preorder's nonce + 1 is the domain's), as proposing a name makes them.
export function dpnsPartner(proposals, intent) {
  const other = intent.step === 'preorder' ? 'domain' : 'preorder';
  const nonce = (x) => (/^[0-9]{1,20}$/.test(String(x.identityContractNonce)) ? BigInt(x.identityContractNonce) : null);
  const mine = nonce(intent);
  if (mine === null) return null;
  const wanted = other === 'domain' ? mine + 1n : mine - 1n;
  const rank = { executed: 0, ready: 1, collecting: 2 };
  return Object.values(proposals)
    .filter((p) => Object.hasOwn(rank, p.status) && sameName(p.body.intent, intent) && p.body.intent.step === other && nonce(p.body.intent) === wanted)
    .sort((a, b) => rank[a.status] - rank[b.status] || a.at.localeCompare(b.at) || a.id.localeCompare(b.id))[0] ?? null;
}
