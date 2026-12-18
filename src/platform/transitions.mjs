import { buildAssetLockProof } from './core.mjs';
import { sdkModule, protocolVersionOf } from './sdk.mjs';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { hex, unhex, assert, toPlain, isHex, canonical, base58, unbase58 } from '../util.mjs';
import { DPNS_CONTRACT_ID, DPNS_PARENT, DPNS_STEPS, CONTESTED_INDEX, isValidLabel, isContestedLabel, normalizeLabel, fullName, preorderHashes, dpnsDocument, contestLines } from './dpns.mjs';

export const INTENT_TYPES = ['identity-create', 'identity-update', 'contract-create', 'contract-update', 'document', 'dpns-name', 'credit-transfer', 'credit-withdrawal'];

export const DEFAULT_CONTRACT_CONFIG = {
  $formatVersion: '1',
  canBeDeleted: false,
  readonly: false,
  keepsHistory: true,
  documentsKeepHistoryContractDefault: false,
  documentsMutableContractDefault: true,
  documentsCanBeDeletedContractDefault: true,
  requiresIdentityEncryptionBoundedKey: null,
  requiresIdentityDecryptionBoundedKey: null,
  sizedIntegerTypes: true,
};

const ID = /^[1-9A-HJ-NP-Za-km-z]{42,44}$/;
const UINT = /^(0|[1-9][0-9]{0,19})$/;
const isInt = (v, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= 0 && v <= max;
const isUint = (v) => typeof v === 'string' && UINT.test(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const KEY_FIELDS = ['cid', 'slot', 'keyId', 'purpose', 'securityLevel', 'publicKey'];

function exactly(obj, required, optional = []) {
  assert(isObj(obj), 'expected an object');
  const allowed = new Set([...required, ...optional]);
  for (const k of Object.keys(obj)) assert(allowed.has(k), `unexpected field "${k}"`);
  for (const k of required) assert(Object.hasOwn(obj, k), `missing field "${k}"`);
}

const checkSigner = (s) => {
  exactly(s, ['keyId', 'cid', 'slot']);
  assert(isInt(s.keyId, 999) && isHex(s.cid, 32) && typeof s.slot === 'string', 'bad signer');
};

const checkKeys = (list) => {
  assert(Array.isArray(list) && list.length <= 16, 'keys must be a list');
  for (const k of list) {
    exactly(k, KEY_FIELDS);
    assert(isHex(k.cid, 32) && typeof k.slot === 'string' && isInt(k.keyId, 999) && typeof k.purpose === 'string' && typeof k.securityLevel === 'string' && isHex(k.publicKey, 48), 'bad key entry');
  }
  assert(new Set(list.map((k) => k.keyId)).size === list.length, 'duplicate key ids');
};

export const GROUP_LIMITS = { name: 64, description: 256, memberships: 16 };

export function contractGroupId(ownerId, identityNonce) {
  const owner = unbase58(ownerId);
  assert(owner.length === 32, `${ownerId} is not a 32-byte identifier`);
  const nonce = new Uint8Array(8);
  new DataView(nonce.buffer).setBigUint64(0, BigInt(identityNonce), false);
  return base58(sha256(sha256(concatBytes(utf8ToBytes('contract_group'), owner, nonce))));
}

const groupText = (v, max) => typeof v === 'string' && v.length > 0 && [...v].length <= max && v.trim() === v && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v);

function checkContractGroups(intent) {
  const g = intent.contractGroup;
  if (g !== undefined) {
    exactly(g, ['name', 'description']);
    assert(unbase58(intent.ownerId).length === 32, 'bad ownerId');
    for (const f of ['name', 'description']) assert(groupText(g[f], GROUP_LIMITS[f]), `bad contract group ${f}: 1 to ${GROUP_LIMITS[f]} characters, no control or invisible characters, no leading or trailing space`);
  }
  const list = intent.contractGroupMemberships;
  if (list === undefined) return;
  assert(Array.isArray(list) && list.length >= 1 && list.length <= GROUP_LIMITS.memberships, `contractGroupMemberships must list 1 to ${GROUP_LIMITS.memberships} groups (leave it out to join none)`);
  const whole = new Set();
  for (const ms of list) {
    exactly(ms, ['contractGroupId', 'member']);
    assert(typeof ms.contractGroupId === 'string' && ID.test(ms.contractGroupId) && unbase58(ms.contractGroupId).length === 32, 'bad contractGroupId');
    const m = ms.member;
    if (m === 'contract') whole.add(ms.contractGroupId);
    else if (isObj(m) && Object.hasOwn(m, 'documentType')) {
      exactly(m, ['documentType']);
      assert(typeof m.documentType === 'string' && Object.hasOwn(intent.contract.documentSchemas, m.documentType), `contract group member: no document type ${JSON.stringify(m.documentType)} in this contract`);
    } else if (isObj(m) && Object.hasOwn(m, 'token')) {
      exactly(m, ['token']);
      assert(isInt(m.token, 65535) && isObj(intent.contract.tokens) && Object.hasOwn(intent.contract.tokens, String(m.token)), `contract group member: no token ${m.token} in this contract`);
    } else throw new Error('contract group member must be "contract", {"documentType": NAME} or {"token": POSITION}');
  }
  assert(new Set(list.map((ms) => canonical(ms))).size === list.length, 'a contract group membership is listed twice');
  for (const ms of list) assert(ms.member === 'contract' || !whole.has(ms.contractGroupId), `contract group ${ms.contractGroupId}: the whole contract already joins it, so a part of it cannot join it as well`);
}

export function memberText(member) {
  if (member === 'contract') return 'the whole contract';
  if (member?.documentType !== undefined) return `document type "${member.documentType}"`;
  return `token ${member?.token}`;
}

export function contractGroupLines(intent) {
  if (intent.type !== 'contract-create') return [];
  const registered = intent.contractGroup ? contractGroupId(intent.ownerId, intent.identityNonce) : null;
  const lines = [];
  if (intent.contractGroup) {
    lines.push(`registers contract group ${registered}: name ${JSON.stringify(intent.contractGroup.name)}, description ${JSON.stringify(intent.contractGroup.description)}; identity ${intent.ownerId} becomes its sole owner, with no admins`);
  }
  for (const ms of intent.contractGroupMemberships ?? []) {
    lines.push(`joins contract group ${ms.contractGroupId} with ${memberText(ms.member)}${ms.contractGroupId === registered ? ' (the group this create registers)' : ''}`);
  }
  return lines;
}

const COMMON = ['type', 'userFeeIncrease'];
const SHAPES = {
  'identity-create': { required: [...COMMON, 'assetLockProof', 'keys'] },
  'identity-update': { required: [...COMMON, 'identityId', 'revision', 'nonce', 'addKeys', 'disableKeyIds', 'signer'] },
  'contract-create': { required: [...COMMON, 'ownerId', 'identityNonce', 'protocolVersion', 'contract', 'signer'], optional: ['contractGroup', 'contractGroupMemberships'] },
  'contract-update': { required: [...COMMON, 'ownerId', 'contractId', 'identityContractNonce', 'version', 'protocolVersion', 'contract', 'signer'] },
  document: { required: [...COMMON, 'ownerId', 'contractId', 'identityContractNonce', 'document', 'signer'] },
  'dpns-name': { required: [...COMMON, 'ownerId', 'contractId', 'identityContractNonce', 'step', 'label', 'entropy', 'signer'], optional: ['contestFund'] },
  'credit-transfer': { required: [...COMMON, 'identityId', 'recipientId', 'amount', 'nonce', 'signer'] },
  'credit-withdrawal': { required: [...COMMON, 'identityId', 'amount', 'coreFeePerByte', 'pooling', 'outputAddress', 'outputPubKeyHash', 'nonce', 'signer'] },
};

export function validateIntent(intent) {
  assert(isObj(intent) && Object.hasOwn(SHAPES, intent.type), `unknown intent type ${intent?.type}`);
  exactly(intent, SHAPES[intent.type].required, SHAPES[intent.type].optional);
  assert(isInt(intent.userFeeIncrease, 65535), 'bad userFeeIncrease');
  for (const f of ['identityId', 'ownerId', 'contractId', 'recipientId']) if (Object.hasOwn(intent, f)) assert(typeof intent[f] === 'string' && ID.test(intent[f]), `bad ${f}`);
  for (const f of ['revision', 'nonce', 'identityNonce', 'identityContractNonce', 'amount']) if (Object.hasOwn(intent, f)) assert(isUint(intent[f]), `bad ${f}`);
  if (intent.signer !== undefined) checkSigner(intent.signer);
  switch (intent.type) {
    case 'identity-create': {
      const p = intent.assetLockProof;
      const instant = p?.instantLock !== undefined;
      exactly(p, ['txid', 'vout', 'keyIndex', 'funder', ...(instant ? ['instantLock', 'rawtx'] : ['coreChainLockedHeight'])]);
      assert(isHex(p.txid, 32) && isInt(p.vout, 0xffffffff) && isInt(p.keyIndex) && isHex(p.funder, 32), 'bad asset lock proof');
      assert(instant ? isHex(p.instantLock) && isHex(p.rawtx) : isInt(p.coreChainLockedHeight, 0xffffffff), 'bad asset lock proof');
      checkKeys(intent.keys);
      assert(intent.keys.length >= 1, 'identity needs keys');
      break;
    }
    case 'identity-update':
      checkKeys(intent.addKeys);
      assert(Array.isArray(intent.disableKeyIds) && intent.disableKeyIds.every((id) => isInt(id, 999)), 'bad disableKeyIds');
      break;
    case 'contract-create':
    case 'contract-update':
      assert(isInt(intent.protocolVersion, 1000) && isObj(intent.contract) && isObj(intent.contract.documentSchemas), 'bad contract');
      if (intent.type === 'contract-update') assert(isInt(intent.version), 'bad version');
      else checkContractGroups(intent);
      break;
    case 'document':
      exactly(intent.document, ['action', 'documentType'], ['properties', 'entropy', 'id', 'revision']);
      assert(['create', 'replace', 'delete'].includes(intent.document.action) && typeof intent.document.documentType === 'string', 'bad document');
      if (intent.document.action !== 'create') assert(typeof intent.document.id === 'string' && ID.test(intent.document.id), 'bad document id');
      if (intent.document.properties !== undefined) assert(isObj(intent.document.properties), 'bad document properties');
      break;
    case 'dpns-name': {
      assert(intent.contractId === DPNS_CONTRACT_ID, `a name is registered in the DPNS contract ${DPNS_CONTRACT_ID}`);
      assert(DPNS_STEPS.includes(intent.step), 'bad step: a name is registered by a preorder, then a domain');
      assert(isValidLabel(intent.label), 'bad label: 3 to 63 letters, digits and single hyphens, not starting or ending with a hyphen');
      assert(unbase58(intent.ownerId).length === 32 && isHex(intent.entropy, 32) && BigInt(intent.identityContractNonce) > 0n, 'bad name registration');
      const funded = intent.step === 'domain' && isContestedLabel(intent.label);
      assert((intent.contestFund !== undefined) === funded, funded ? 'a contested name must state the most it pays into its contest (contestFund)' : 'contestFund only goes with the domain step of a contested name');
      if (funded) assert(isUint(intent.contestFund) && BigInt(intent.contestFund) > 0n && BigInt(intent.contestFund) <= BigInt(Number.MAX_SAFE_INTEGER), 'bad contestFund');
      break;
    }
    case 'credit-withdrawal':
      assert(isInt(intent.coreFeePerByte, 1 << 20) && typeof intent.pooling === 'string' && typeof intent.outputAddress === 'string' && isHex(intent.outputPubKeyHash, 20), 'bad withdrawal');
      break;
    default:
      break;
  }
  return intent;
}

export function keysAdded(intent) {
  if (intent.type === 'identity-create') return intent.keys;
  if (intent.type === 'identity-update') return intent.addKeys;
  return [];
}

export function requirementsFor(intent) {
  switch (intent.type) {
    case 'identity-create':
      return intent.keys.map((k) => ({ cid: k.cid, slot: k.slot }));
    case 'identity-update':
      return [{ cid: intent.signer.cid, slot: intent.signer.slot }, ...intent.addKeys.map((k) => ({ cid: k.cid, slot: k.slot }))];
    default:
      return [{ cid: intent.signer.cid, slot: intent.signer.slot }];
  }
}

export function expectedLevels(intent) {
  switch (intent.type) {
    case 'identity-update': return { purposes: ['AUTHENTICATION'], levels: ['MASTER'] };
    case 'contract-create': return { purposes: ['AUTHENTICATION'], levels: ['CRITICAL', 'HIGH'] };
    case 'contract-update': return { purposes: ['AUTHENTICATION'], levels: ['CRITICAL'] };
    case 'document': return { purposes: ['AUTHENTICATION'], levels: ['CRITICAL', 'HIGH', 'MEDIUM'] };
    case 'dpns-name': return { purposes: ['AUTHENTICATION'], levels: ['CRITICAL', 'HIGH'] };
    case 'credit-transfer': return { purposes: ['TRANSFER'], levels: ['CRITICAL'] };
    case 'credit-withdrawal': return { purposes: ['TRANSFER'], levels: ['CRITICAL'] };
    default: return null;
  }
}

function keyInCreation(m, k, signature) {
  return new m.IdentityPublicKeyInCreation({
    keyId: k.keyId,
    purpose: k.purpose,
    securityLevel: k.securityLevel,
    keyType: 'BLS12_381',
    data: unhex(k.publicKey),
    ...(signature ? { signature: unhex(signature) } : {}),
  });
}

async function platformVersion(m, intent) {
  const latest = protocolVersionOf(m.PlatformVersion.latest());
  assert(intent.protocolVersion >= 14 && intent.protocolVersion <= latest, `this build of the SDK builds protocols 14 to ${latest}, the proposal was built for ${intent.protocolVersion}`);
  return new m.PlatformVersion(intent.protocolVersion);
}

function contractJson(intent, id, version) {
  const { config, documentSchemas, ...rest } = intent.contract;
  return { ...rest, $formatVersion: '1', id, ownerId: intent.ownerId, version, config: config ?? DEFAULT_CONTRACT_CONFIG, documentSchemas };
}

function carriedGroups(t) {
  const g = t.contractGroup;
  return {
    contractGroup: g ? { ...(g.admins?.length ? { admins: g.admins.map((a) => base58(Uint8Array.from(Object.values(a)))) } : {}), name: g.name, description: g.description } : null,
    contractGroupMemberships: (t.contractGroupMemberships ?? []).map((ms) => ({ contractGroupId: base58(Uint8Array.from(Object.values(ms.contractGroupId))), member: ms.member })),
  };
}

export async function buildTransition(intent, { popSignatures = {} } = {}) {
  const m = await sdkModule();
  validateIntent(intent);
  const fee = intent.userFeeIncrease ?? 0;
  let st;
  let derived = {};
  switch (intent.type) {
    case 'identity-create': {
      const proof = buildAssetLockProof(m, intent.assetLockProof);
      const t = new m.IdentityCreateTransition({ publicKeys: intent.keys.map((k) => keyInCreation(m, k, popSignatures[k.keyId])), assetLockProof: proof, userFeeIncrease: fee });
      derived = { identityId: t.identityId.toBase58() };
      st = t.toStateTransition();
      break;
    }
    case 'identity-update': {
      const t = new m.IdentityUpdateTransition({
        identityId: intent.identityId,
        revision: BigInt(intent.revision),
        nonce: BigInt(intent.nonce),
        addPublicKeys: intent.addKeys.map((k) => keyInCreation(m, k, popSignatures[k.keyId])),
        disablePublicKeys: intent.disableKeyIds,
        userFeeIncrease: fee,
      });
      st = t.toStateTransition();
      break;
    }
    case 'contract-create': {
      const pv = await platformVersion(m, intent);
      const nonce = BigInt(intent.identityNonce);
      const id = m.DataContract.generateId(intent.ownerId, nonce).toBase58();
      const dc = m.DataContract.fromJSON(contractJson(intent, id, 1), true, pv);
      const create = new m.DataContractCreateTransition(dc, nonce, pv);
      derived = { contractId: id };
      const group = intent.contractGroup;
      const memberships = intent.contractGroupMemberships;
      if (group || memberships) {
        assert(create.featureVersion === 1, `contract groups need a version 1 contract create (protocol 14 or later); protocol ${intent.protocolVersion} builds version ${create.featureVersion}`);
        if (group) {
          create.setContractGroup({ name: group.name, description: group.description });
          derived.groupId = contractGroupId(intent.ownerId, nonce);
        }
        if (memberships) create.setContractGroupMemberships(memberships.map((ms) => ({ contractGroupId: unbase58(ms.contractGroupId), member: ms.member })));
      }
      assert(canonical(carriedGroups(create)) === canonical({ contractGroup: group ?? null, contractGroupMemberships: memberships ?? [] }), 'the SDK did not carry the contract group fields as given');
      st = create.toStateTransition();
      st.userFeeIncrease = fee;
      break;
    }
    case 'contract-update': {
      const pv = await platformVersion(m, intent);
      const dc = m.DataContract.fromJSON(contractJson(intent, intent.contractId, intent.version), true, pv);
      st = new m.DataContractUpdateTransition(dc, BigInt(intent.identityContractNonce), pv).toStateTransition();
      st.userFeeIncrease = fee;
      break;
    }
    case 'document': {
      const d = intent.document;
      const base = { properties: d.properties ?? {}, documentTypeName: d.documentType, dataContractId: intent.contractId, ownerId: intent.ownerId };
      const nonce = BigInt(intent.identityContractNonce);
      let transition;
      if (d.action === 'create') {
        assert(isHex(d.entropy, 32), 'document create needs 32 bytes of entropy (hex)');
        transition = new m.DocumentCreateTransition({ document: new m.Document({ ...base, entropy: unhex(d.entropy) }), identityContractNonce: nonce });
      } else if (d.action === 'replace') {
        transition = new m.DocumentReplaceTransition({ document: new m.Document({ ...base, id: d.id, revision: BigInt(d.revision) }), identityContractNonce: nonce });
        derived = { documentId: d.id, newRevision: String(BigInt(d.revision) + 1n) };
      } else if (d.action === 'delete') {
        transition = new m.DocumentDeleteTransition({ document: new m.Document({ ...base, properties: {}, id: d.id, revision: BigInt(d.revision ?? 1) }), identityContractNonce: nonce });
        derived = { documentId: d.id };
      } else {
        throw new Error(`unknown document action ${d.action}`);
      }
      const batch = m.BatchTransition.fromBatchedTransitions([new m.BatchedTransition(transition.toDocumentTransition())], intent.ownerId, fee);
      if (d.action === 'create') derived = { documentId: batch.toJSON().transitions[0].$id };
      st = batch.toStateTransition();
      break;
    }
    case 'dpns-name': {
      const { label, step } = intent;
      assert(m.WasmSdk.dpnsIsValidUsername(label) && m.WasmSdk.dpnsConvertToHomographSafe(label) === normalizeLabel(label) && m.WasmSdk.dpnsIsContestedUsername(label) === isContestedLabel(label), `the SDK reads the name ${label} differently than this tool`);
      const fund = intent.contestFund === undefined ? null : BigInt(intent.contestFund);
      const transition = new m.DocumentCreateTransition({
        document: dpnsDocument(m, intent), identityContractNonce: BigInt(intent.identityContractNonce),
        ...(fund === null ? {} : { prefundedVotingBalance: new m.PrefundedVotingBalance({ indexName: CONTESTED_INDEX, credits: fund }) }),
      });
      const batch = m.BatchTransition.fromBatchedTransitions([new m.BatchedTransition(transition.toDocumentTransition())], intent.ownerId, fee);
      const { $id, $type, $dataContractId, $action, $identityContractNonce, $entropy, $prefundedVotingBalance, $tokenPaymentInfo, ...carried } = toPlain(batch.toJSON()).transitions[0];
      const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
      const hashes = preorderHashes(intent.ownerId, label);
      const expected = step === 'preorder'
        ? { nameHash: b64(hashes.nameHash), ownerNameHash: b64(hashes.ownerNameHash) }
        : { label, normalizedLabel: normalizeLabel(label), parentDomainName: DPNS_PARENT, normalizedParentDomainName: DPNS_PARENT, records: { identity: b64(unbase58(intent.ownerId)) }, subdomainRules: { allowSubdomains: false } };
      const fields = Object.fromEntries(Object.entries(carried).filter(([k]) => !k.startsWith('$')));
      assert($type === step && $dataContractId === DPNS_CONTRACT_ID && $action === 'create' && canonical(fields) === canonical(expected)
        && canonical($prefundedVotingBalance ?? null) === canonical(fund === null ? null : [CONTESTED_INDEX, Number(fund)]), 'the SDK did not carry the name registration as given');
      derived = { documentId: $id };
      st = batch.toStateTransition();
      break;
    }
    case 'credit-transfer': {
      st = m.IdentityCreditTransfer.fromObject({
        $formatVersion: '0', identityId: intent.identityId, recipientId: intent.recipientId, amount: BigInt(intent.amount), nonce: BigInt(intent.nonce),
        userFeeIncrease: fee, signaturePublicKeyId: intent.signer.keyId, signature: new Uint8Array(),
      }).toStateTransition();
      break;
    }
    case 'credit-withdrawal': {
      st = new m.IdentityCreditWithdrawalTransition({
        identityId: intent.identityId,
        amount: BigInt(intent.amount),
        coreFeePerByte: intent.coreFeePerByte,
        pooling: intent.pooling ?? 'Never',
        outputScript: m.CoreScript.fromP2PKH(unhex(intent.outputPubKeyHash)),
        nonce: BigInt(intent.nonce),
        userFeeIncrease: fee,
      }).toStateTransition();
      break;
    }
    default:
      throw new Error(`unsupported intent ${intent.type}`);
  }
  if (intent.signer) st.signaturePublicKeyId = intent.signer.keyId;
  return { st, unsigned: hex(st.toBytes()), signable: hex(st.getSignableBytes()), derived };
}

const TYPED = {
  IdentityCreate: 'IdentityCreateTransition',
  IdentityUpdate: 'IdentityUpdateTransition',
  IdentityTopUp: 'IdentityTopUpTransition',
  DataContractCreate: 'DataContractCreateTransition',
  DataContractUpdate: 'DataContractUpdateTransition',
  IdentityCreditTransfer: 'IdentityCreditTransfer',
  IdentityCreditWithdrawal: 'IdentityCreditWithdrawalTransition',
};

export async function decodeTransition(unsignedHex) {
  const m = await sdkModule();
  const st = m.StateTransition.fromBytes(unhex(unsignedHex));
  const action = String(st.actionType);
  const typedName = action.startsWith('DocumentsBatch') ? 'BatchTransition' : TYPED[action];
  let json = null;
  if (typedName && m[typedName]?.fromStateTransition) json = toPlain(m[typedName].fromStateTransition(st).toJSON());
  return { action, signaturePublicKeyId: st.signaturePublicKeyId ?? null, signableHex: hex(st.getSignableBytes()), json };
}

export function describeIntent(intent) {
  const signer = intent.signer ? ` signed by key ${intent.signer.keyId} (${intent.signer.slot})` : '';
  const fee = intent.userFeeIncrease ? [`  fee increase: ${intent.userFeeIncrease}%`] : [];
  const json = (v) => JSON.stringify(v);
  switch (intent.type) {
    case 'identity-create':
      return [`Create a new identity funded by asset lock ${intent.assetLockProof.txid}:${intent.assetLockProof.vout} (${intent.assetLockProof.instantLock ? 'InstantSend proof' : `chain-locked at ${intent.assetLockProof.coreChainLockedHeight}`})`,
        ...intent.keys.map((k) => `  key ${k.keyId}: ${k.purpose}/${k.securityLevel} BLS ${k.publicKey} (${k.slot})`), ...fee];
    case 'identity-update':
      return [`Update identity ${intent.identityId} to revision ${intent.revision} (nonce ${intent.nonce})${signer}`,
        ...intent.addKeys.map((k) => `  add key ${k.keyId}: ${k.purpose}/${k.securityLevel} BLS ${k.publicKey} (${k.slot})`),
        ...intent.disableKeyIds.map((id) => `  disable key ${id}`), ...fee];
    case 'contract-create':
      return [`Register a data contract owned by ${intent.ownerId} (identity nonce ${intent.identityNonce})${signer}`, ...contractGroupLines(intent).map((l) => `  ${l}`), `  contract: ${json(intent.contract)}`, ...fee];
    case 'contract-update':
      return [`Update contract ${intent.contractId} to version ${intent.version} (contract nonce ${intent.identityContractNonce})${signer}`, `  contract: ${json(intent.contract)}`, ...fee];
    case 'document':
      return [`${intent.document.action} a "${intent.document.documentType}" document in contract ${intent.contractId}${intent.document.id ? ` (id ${intent.document.id})` : ''}${signer}`,
        ...(intent.document.properties ? [`  properties: ${json(intent.document.properties)}`] : []), ...fee];
    case 'dpns-name': {
      const first = intent.step === 'preorder';
      const stored = normalizeLabel(intent.label);
      return [`Register username ${fullName(intent.label)} for identity ${intent.ownerId} (step ${first ? '1 of 2: preorder' : '2 of 2: domain'}, DPNS contract nonce ${intent.identityContractNonce})${signer}`,
        ...(stored === intent.label ? [] : [`  stored and looked up as ${fullName(stored)}: lowercase, with o read as 0 and i and l as 1, so ${fullName(intent.label)} and every other spelling of ${fullName(stored)} are one name`]),
        first
          ? `  step 1 commits the identity to the name without showing it: a preorder holding sha256d of the name and of the identity with the name. It registers nothing by itself and expires an hour after it lands`
          : `  step 2 names ${fullName(intent.label)} and points it at identity ${intent.ownerId}; Platform accepts it only while this identity's preorder of the same name (step 1) is on chain, at least one block old, and uses that preorder up`,
        ...contestLines(intent).map((l) => `  ${l}`), ...fee];
    }
    case 'credit-transfer':
      return [`Transfer ${intent.amount} credits from ${intent.identityId} to ${intent.recipientId} (nonce ${intent.nonce})${signer}`, ...fee];
    case 'credit-withdrawal':
      return [`Withdraw ${intent.amount} credits from ${intent.identityId} to Core address ${intent.outputAddress} (nonce ${intent.nonce}, core fee ${intent.coreFeePerByte}/byte, pooling ${intent.pooling ?? 'Never'})${signer}`, ...fee];
    default:
      return [`unknown intent ${intent.type}`];
  }
}

export async function assembleSigned(intent, signatures) {
  const sig = (r) => signatures[`${r.cid}/${r.slot}`]?.signature;
  const pops = {};
  for (const k of keysAdded(intent)) {
    pops[k.keyId] = sig(k);
    assert(pops[k.keyId], `missing proof-of-possession signature for key ${k.keyId}`);
  }
  const built = await buildTransition(intent, { popSignatures: pops });
  if (intent.signer) {
    const s = sig(intent.signer);
    assert(s, 'missing transition signature');
    built.st.signature = unhex(s);
  }
  return built;
}
