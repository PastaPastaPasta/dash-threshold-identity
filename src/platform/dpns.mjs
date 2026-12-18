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
  const ref = dom?.creatorRefersTo;
  const first = ref?.constraints?.chooseFirst;
  const contested = dom?.indices?.find((i) => i.name === CONTESTED_INDEX)?.contested?.fieldMatches;
  const ok = pre?.properties?.nameHash && pre.properties.ownerNameHash && ref?.documentType === 'preorder'
    && sameJson(ref.findBy, { $ownerId: '$ownerId', nameHash: { function: HASH, params: NAME_PARAMS } })
    && sameJson(first?.validWhen, { ownerNameHash: { function: HASH, params: ['$ownerId', ...NAME_PARAMS] } })
    && sameJson(contested, [{ field: 'normalizedLabel', regexPattern: CONTESTED_PATTERN }])
    && Number.isSafeInteger(pre.ttl) && pre.ttl > 0;
  assert(ok, `this network's DPNS contract (version ${json.version}) does not declare the preorder this tool builds (DPNS v3, protocol 15); registering a name here needs a newer dti`);
  return { ttlMs: pre.ttl * 1000, minimumAgeBlocks: Number(ref.constraints?.minimumAgeBlocks ?? 0) };
}

export async function contendersOf(sdk, label) {
  const contest = await sdk.voting.contestedResourceVoteState({ dataContractId: DPNS_CONTRACT_ID, documentTypeName: 'domain', indexName: CONTESTED_INDEX, indexValues: [DPNS_PARENT, normalizeLabel(label)], resultType: 'documents' });
  return contest.contenders.map((c) => c.identityId?.toBase58()).filter(Boolean);
}

const first = (map) => [...(map?.values?.() ?? [])].find(Boolean) ?? null;

export async function dpnsState(sdk, m, intent) {
  const { ownerId, label } = intent;
  const rules = await dpnsRules(sdk);
  const { nameHash } = preorderHashes(ownerId, label);
  const available = await retry(() => sdk.dpns.isNameAvailable(label));
  const holder = first(await retry(() => sdk.documents.query({ dataContractId: DPNS_CONTRACT_ID, documentTypeName: 'domain', where: [['normalizedParentDomainName', '==', DPNS_PARENT], ['normalizedLabel', '==', normalizeLabel(label)]], limit: 1 })));
  const owned = await retry(() => sdk.documents.query({ dataContractId: DPNS_CONTRACT_ID, documentTypeName: 'preorder', where: [['$ownerId', '==', ownerId]], limit: 100 }));
  const status = toPlain((await retry(() => sdk.system.status())).toJSON());
  const balance = BigInt((await retry(() => sdk.identities.balance(ownerId))) ?? 0n);
  const pj = [...owned.values()].filter(Boolean).map((d) => toPlain(d.toJSON())).find((d) => typeof d.nameHash === 'string' && base64ToHex(d.nameHash) === hex(nameHash)) ?? null;
  const preorder = pj ? { id: pj.$id, createdAt: Number(pj.$createdAt), height: Number(pj.$createdAtBlockHeight), expiresAt: Number(pj.$createdAt) + rules.ttlMs } : null;
  let fundToJoin = null;
  let contenders = null;
  if (isContestedLabel(label)) {
    const fund = await retry(() => sdk.documents.contestFundToJoin(dpnsDocument(m, { ownerId, label, step: 'domain', entropy: '00'.repeat(32) })));
    assert(fund && fund.indexName === CONTESTED_INDEX, `Platform does not treat ${fullName(label)} as a contested name, but this tool does; nothing was sent`);
    fundToJoin = BigInt(fund.credits);
    contenders = await retry(() => contendersOf(sdk, label));
  }
  return { rules, available, holder: holder ? toPlain(holder.toJSON()).$ownerId : null, preorder, now: Number(status.time?.block ?? Date.now()), height: Number(status.chain?.latestBlockHeight ?? 0), balance, fundToJoin, contenders };
}

const minutes = (ms) => `${Math.max(0, Math.round(ms / 60000))} minute${Math.round(ms / 60000) === 1 ? '' : 's'}`;

export function dpnsProblems(intent, st, { broadcasting = false, documentId = null } = {}) {
  const problems = [];
  const name = fullName(intent.label);
  const pre = st.preorder;
  const left = pre ? pre.expiresAt - st.now : 0;
  if (st.contenders?.includes(intent.ownerId)) problems.push(`this identity has already entered the contest for ${name}; the masternode vote decides it`);
  if (!st.available) problems.push(st.holder === intent.ownerId ? `${name} is already registered to this identity` : st.holder ? `${name} is already registered to identity ${st.holder}` : `${name} cannot be registered: it was given up for good (tombstoned)`);
  if (intent.step === 'preorder') {
    if (pre && pre.id !== documentId) problems.push(`this identity already holds a preorder of ${name} (${pre.id}), which expires in ${minutes(left)}; Platform refuses a second one`);
  } else if (pre && left < REVEAL_MARGIN_MS) {
    problems.push(`the preorder of ${name} (${pre.id}) has expired or expires within a minute, so Platform would refuse the name; propose the name again once the preorder is gone`);
  } else if (broadcasting && !pre) {
    problems.push(`no preorder of ${name} by this identity is on chain; broadcast step 1 (the preorder) first`);
  }
  if (intent.contestFund !== undefined && st.fundToJoin !== null && st.fundToJoin > BigInt(intent.contestFund)) problems.push(`joining the contest for ${name} now costs ${st.fundToJoin} credits, more than the ${intent.contestFund} this proposal states; propose the name again`);
  const needs = DPNS_FEE_ALLOWANCE + (intent.step === 'domain' ? BigInt(intent.contestFund ?? 0) : 0n);
  if (st.balance < needs) problems.push(`the identity holds ${st.balance} credits; this step needs about ${needs} (${dashOf(needs)} DASH); add funds first`);
  return problems;
}

export function dpnsNotes(intent, st) {
  const pre = st.preorder;
  if (intent.step !== 'domain' || !pre) return [];
  return [`step 1 is on chain: preorder ${pre.id} of ${fullName(intent.label)} by this identity, in block ${pre.height}; it expires in ${minutes(pre.expiresAt - st.now)}, and step 2 must be on chain before then`];
}

export const sameName = (a, b) => a?.type === 'dpns-name' && b?.type === 'dpns-name' && a.ownerId === b.ownerId && a.label === b.label;

export function dpnsPartner(proposals, intent) {
  const other = intent.step === 'preorder' ? 'domain' : 'preorder';
  const nonce = (x) => (/^[0-9]{1,20}$/.test(String(x.identityContractNonce)) ? BigInt(x.identityContractNonce) : null);
  const mine = nonce(intent);
  const ordered = (x) => nonce(x) !== null && mine !== null && (other === 'domain' ? nonce(x) > mine : nonce(x) < mine);
  const rank = { executed: 0, ready: 1, collecting: 2 };
  return Object.values(proposals)
    .filter((p) => Object.hasOwn(rank, p.status) && sameName(p.body.intent, intent) && p.body.intent.step === other && ordered(p.body.intent))
    .sort((a, b) => rank[a.status] - rank[b.status] || b.at.localeCompare(a.at))[0] ?? null;
}
