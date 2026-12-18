import { contractGroupId, validateIntent } from './platform/transitions.mjs';
import { assert, canonical, sha256hex, unhex, isHex, unbase58 } from './util.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const REQUIRED = ['type', 'network', 'ownerId', 'identityNonce', 'protocolVersion', 'contract', 'expected'];
const OPTIONAL = ['contractGroup', 'contractGroupMemberships', 'name', 'source'];
const ID = /^[1-9A-HJ-NP-Za-km-z]{42,44}$/;

function fields(obj, required, optional, what) {
  assert(isObj(obj), `${what} must be a JSON object`);
  const allowed = new Set([...required, ...optional]);
  for (const k of Object.keys(obj)) assert(allowed.has(k), `${what}: unexpected field "${k}"`);
  for (const k of required) assert(Object.hasOwn(obj, k), `${what}: missing field "${k}"`);
}

export function readPlan(plan) {
  fields(plan, REQUIRED, OPTIONAL, 'contract plan');
  assert(plan.type === 'contract-create', `contract plan: type must be "contract-create", not ${JSON.stringify(plan.type)}`);
  assert(typeof plan.network === 'string' && plan.network.length > 0, 'contract plan: bad network');
  assert(typeof plan.ownerId === 'string' && ID.test(plan.ownerId) && unbase58(plan.ownerId).length === 32, 'contract plan: bad ownerId');
  assert(Number.isSafeInteger(plan.protocolVersion) && plan.protocolVersion > 0, 'contract plan: protocolVersion must be a positive integer');
  assert(isObj(plan.contract) && isObj(plan.contract.documentSchemas), 'contract plan: contract must be an object with documentSchemas');
  const nonce = typeof plan.identityNonce === 'number' && Number.isSafeInteger(plan.identityNonce) ? String(plan.identityNonce) : plan.identityNonce;
  assert(typeof nonce === 'string' && /^[1-9][0-9]{0,19}$/.test(nonce), 'contract plan: identityNonce must be a positive integer');
  if (plan.name !== undefined) assert(typeof plan.name === 'string' && /^[\w .:/-]{1,64}$/.test(plan.name), 'contract plan: name must be up to 64 letters, digits, spaces or . : / - _');
  if (plan.source !== undefined) {
    fields(plan.source, ['file', 'sha256'], [], 'contract plan source');
    assert(typeof plan.source.file === 'string' && /^[\w .:/-]{1,200}$/.test(plan.source.file) && isHex(plan.source.sha256, 32), 'contract plan: source must be {"file": NAME, "sha256": HEX}');
  }
  fields(plan.expected, ['contractId'], ['groupId', 'signableSha256'], 'contract plan expected');
  const e = plan.expected;
  assert(typeof e.contractId === 'string' && ID.test(e.contractId), 'contract plan: bad expected.contractId');
  assert((e.groupId !== undefined) === (plan.contractGroup !== undefined), plan.contractGroup ? 'contract plan: a plan that registers a contract group must pin expected.groupId' : 'contract plan: expected.groupId only goes with a contractGroup to register');
  if (e.groupId !== undefined) assert(typeof e.groupId === 'string' && ID.test(e.groupId), 'contract plan: bad expected.groupId');
  if (e.signableSha256 !== undefined) assert(isHex(e.signableSha256, 32), 'contract plan: expected.signableSha256 must be 64 lowercase hex characters');
  return { ...plan, identityNonce: nonce };
}

export function planIntent(plan, { signer, userFeeIncrease = 0 }) {
  const intent = {
    type: 'contract-create', userFeeIncrease, ownerId: plan.ownerId, identityNonce: plan.identityNonce, protocolVersion: plan.protocolVersion, contract: plan.contract, signer,
    ...(plan.contractGroup !== undefined ? { contractGroup: plan.contractGroup } : {}),
    ...(plan.contractGroupMemberships !== undefined ? { contractGroupMemberships: plan.contractGroupMemberships } : {}),
  };
  validateIntent(intent);
  return intent;
}

export function planProblems(plan, body) {
  const problems = [];
  const i = body.intent ?? {};
  const same = (a, b) => {
    try {
      return canonical(a ?? null) === canonical(b ?? null);
    } catch {
      return false;
    }
  };
  if (body.network !== plan.network) problems.push(`the plan is for ${plan.network}, the proposal for ${body.network}`);
  if (i.type !== 'contract-create') return [...problems, `the plan is a contract create, the proposal a ${i.type}`];
  if (i.ownerId !== plan.ownerId) problems.push(`the plan's owner is ${plan.ownerId}, the proposal's ${i.ownerId}`);
  if (i.identityNonce !== plan.identityNonce) problems.push(`the plan uses identity nonce ${plan.identityNonce}, the proposal ${i.identityNonce}`);
  if (i.protocolVersion !== plan.protocolVersion) problems.push(`the plan was built for protocol ${plan.protocolVersion}, the proposal for ${i.protocolVersion}`);
  if (!same(i.contract, plan.contract)) problems.push('the proposal\'s contract differs from the plan\'s');
  if (!same(i.contractGroup, plan.contractGroup)) problems.push('the proposal registers a different contract group than the plan (or registers one where the plan does not)');
  if (!same(i.contractGroupMemberships, plan.contractGroupMemberships)) problems.push('the proposal joins different contract groups than the plan');
  const e = plan.expected;
  const d = body.derived ?? {};
  if (d.contractId !== e.contractId) problems.push(`the contract id would be ${d.contractId}, the plan expects ${e.contractId}`);
  if (e.groupId !== undefined) {
    if (d.groupId !== e.groupId) problems.push(`the group id would be ${d.groupId}, the plan expects ${e.groupId}`);
    if (contractGroupId(plan.ownerId, plan.identityNonce) !== e.groupId) problems.push(`the plan's owner and nonce make group ${contractGroupId(plan.ownerId, plan.identityNonce)}, not the ${e.groupId} it expects`);
  }
  if (e.signableSha256 !== undefined) {
    const got = isHex(body.signable) ? sha256hex(unhex(body.signable)) : null;
    if (got !== e.signableSha256) problems.push(`the bytes to sign hash to ${got}, the plan expects ${e.signableSha256}`);
  }
  return problems;
}

export function planNote(plan) {
  const label = plan.name ? `contract plan "${plan.name}"` : 'contract plan';
  return plan.source ? `${label} from ${plan.source.file} (sha256 ${plan.source.sha256.slice(0, 16)}…)` : label;
}
