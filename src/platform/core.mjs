import dashcore from '@dashevo/dashcore-lib';
import { coreKey, coreFundingPath, assetLockRegistrationPath, assetLockTopUpPath } from '../derive.mjs';
import { assert, hex, isHex, unhex } from '../util.mjs';
import { openInstantLock } from './instant-lock.mjs';
import { sdkModule, retry } from './sdk.mjs';

const { PrivateKey, Transaction, Script, Opcode, Address } = dashcore;

import { network as networkOf } from '../networks.mjs';

const coreNet = (network) => networkOf(network).core;
const FEE_PER_KB = 1000;
const MAX_FEE = 100000;
const DUST = 546;
export const MIN_IDENTITY_CREATE_DUFFS = 200000;

const insight = (network) => networkOf(network).insight;

async function getJson(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${url} -> ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

export function keyAddress(network, path, seed) {
  const k = coreKey(seed, path);
  const pk = new PrivateKey(k.privateKeyHex, coreNet(network));
  return { path, privateKey: pk, address: pk.toAddress(coreNet(network)).toString() };
}

export const fundingAccount = (seed, network) => keyAddress(network, coreFundingPath(network, 0), seed);
export const registrationKey = (seed, network, index) => keyAddress(network, assetLockRegistrationPath(network, index), seed);
export const topUpKey = (seed, network, index) => keyAddress(network, assetLockTopUpPath(network, index), seed);

export function addressToPubKeyHash(network, address) {
  const a = Address.fromString(address, coreNet(network));
  assert(a.isPayToPublicKeyHash(), 'withdrawals go to a P2PKH address');
  return hex(a.hashBuffer);
}

export async function utxos(network, address) {
  return (await getJson(`${insight(network)}/addr/${address}/utxo`)) ?? [];
}

export async function verifiedUtxos(network, address) {
  const out = [];
  for (const u of await utxos(network, address)) {
    const raw = await getJson(`${insight(network)}/rawtx/${u.txid}`);
    assert(raw?.rawtx, `no raw transaction for ${u.txid}`);
    const tx = new Transaction(raw.rawtx);
    assert(tx.hash === u.txid, `Insight returned a transaction that does not hash to ${u.txid}`);
    const output = tx.outputs[u.vout];
    assert(output && output.script.toAddress(coreNet(network))?.toString() === address, `output ${u.txid}:${u.vout} does not pay ${address}`);
    const txlock = u.txlock === true || (!(u.confirmations > 0) && (await fetchTx(network, u.txid).catch(() => null))?.txlock === true);
    out.push({ ...u, txlock, satoshis: output.satoshis, scriptPubKey: output.script.toHex() });
  }
  return out;
}

const HISTORY_PAGE = 50;
const HISTORY_MAX_PAGES = 400;

export async function addressHistory(network, address) {
  const seen = new Map();
  for (let page = 0, from = 0; ; page++, from += HISTORY_PAGE) {
    assert(page < HISTORY_MAX_PAGES, `${address} has more than ${HISTORY_PAGE * HISTORY_MAX_PAGES} transactions; scan it another way`);
    const body = await getJson(`${insight(network)}/addrs/${address}/txs?from=${from}&to=${from + HISTORY_PAGE}`);
    assert(Array.isArray(body?.items), `${insight(network)} returned no transaction history for ${address}; cannot check it for earlier asset locks`);
    for (const t of body.items) if (typeof t?.txid === 'string') seen.set(t.txid, t);
    if (!body.items.length || from + HISTORY_PAGE >= Number(body.totalItems)) break;
  }
  return [...seen.values()];
}

const p2pkh = (network, address) => Script.buildPublicKeyHashOut(Address.fromString(address, coreNet(network)));

export function assetLockCredits(rawtx, txid) {
  const tx = new Transaction(rawtx);
  assert(tx.hash === txid, `Insight returned a transaction that does not hash to ${txid}`);
  if (tx.type !== Transaction.TYPES.TRANSACTION_ASSET_LOCK) return [];
  return tx.extraPayload.creditOutputs.map((o, vout) => ({ txid, vout, duffs: o.satoshis, script: o.script.toHex(), rawtx }));
}

export async function findAssetLocks(network, seed, { gap = 64, through = -1 } = {}) {
  const { address } = fundingAccount(seed, network);
  const credits = [];
  for (const t of await addressHistory(network, address)) {
    if (Number(t.type) !== Transaction.TYPES.TRANSACTION_ASSET_LOCK) continue;
    const raw = await getJson(`${insight(network)}/rawtx/${t.txid}`);
    assert(raw?.rawtx, `no raw transaction for ${t.txid}`);
    credits.push(...assetLockCredits(raw.rawtx, t.txid));
  }
  const found = [];
  for (const [kind, derive] of [['registration', registrationKey], ['topup', topUpKey]]) {
    for (let i = 0, last = -1; i <= Math.max(last + gap, through) && found.length < credits.length; i++) {
      const { address: creditAddress } = derive(seed, network, i);
      const script = p2pkh(network, creditAddress).toHex();
      for (const c of credits) {
        if (c.script !== script) continue;
        found.push({ kind, index: i, txid: c.txid, vout: c.vout, duffs: c.duffs, creditAddress, rawtx: c.rawtx });
        last = i;
      }
    }
  }
  return found.sort((a, b) => a.kind.localeCompare(b.kind) || a.index - b.index || a.txid.localeCompare(b.txid));
}

export async function assetLockIdentityId(txid, vout) {
  const m = await sdkModule();
  return m.AssetLockProof.createChainAssetLockProof(0, new m.OutPoint(txid, vout)).createIdentityId().toBase58();
}

export async function fetchTx(network, txid) {
  return getJson(`${insight(network)}/tx/${txid}`);
}

export async function broadcastRaw(network, rawtx) {
  const body = await getJson(`${insight(network)}/tx/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rawtx }) });
  return body?.txid ?? body;
}

export function buildAssetLock({ network, funding, utxoList, creditAddress, duffs }) {
  const spendable = utxoList.filter((u) => u.confirmations > 0 || u.txlock).sort((a, b) => b.satoshis - a.satoshis);
  const selected = [];
  let total = 0;
  for (const u of spendable) {
    selected.push(u);
    total += u.satoshis;
    if (total >= duffs + 20000) break;
  }
  assert(total >= duffs + 20000, `funding address ${funding.address} holds ${total} spendable duffs; need ${duffs} + fees`);
  const payload = Transaction.Payload.AssetLockPayload.fromJSON({
    version: 1,
    creditOutputs: [{ satoshis: duffs, script: p2pkh(network, creditAddress).toString() }],
  });
  const tx = new Transaction()
    .setType(Transaction.TYPES.TRANSACTION_ASSET_LOCK)
    .from(selected.map((u) => ({ txId: u.txid, outputIndex: u.vout, script: u.scriptPubKey, satoshis: u.satoshis, address: funding.address })))
    .addOutput(new Transaction.Output({ satoshis: duffs, script: new Script().add(Opcode.OP_RETURN).add(Buffer.alloc(0)) }))
    .setExtraPayload(payload)
    .feePerKb(FEE_PER_KB)
    .change(funding.address)
    .sign(funding.privateKey);
  const minFee = (bytes) => Math.ceil((bytes * FEE_PER_KB) / 1000);
  tx.fee(Math.max(tx.getFee(), minFee(tx.toBuffer().length + selected.length))).sign(funding.privateKey);
  const fee = total - tx.outputs.reduce((a, o) => a + o.satoshis, 0);
  const size = tx.toBuffer().length;
  assert(fee >= minFee(size) && fee <= MAX_FEE, `refusing an asset lock with a fee of ${fee} duffs for ${size} bytes`);
  assert(tx.outputs.slice(1).every((o) => o.satoshis >= DUST), 'refusing an asset lock whose change would be dust');
  return { txid: tx.id, rawtx: tx.serialize(true), fee };
}

function checkInstantLock({ txid, rawtx, vout, instantLock }) {
  assert(isHex(rawtx) && isHex(instantLock) && instantLock.startsWith('01'), 'bad InstantSend proof');
  const tx = new Transaction(rawtx);
  assert(tx.hash === txid && tx.serialize(true) === rawtx && tx.type === Transaction.TYPES.TRANSACTION_ASSET_LOCK && tx.extraPayload.creditOutputs[vout], 'wrong asset lock transaction or output');
  const count = dashcore.encoding.BufferWriter.varintBufNum(tx.inputs.length);
  const size = 1 + count.length + 36 * tx.inputs.length + 32 + 32 + 96;
  assert(instantLock.length === 2 * size && instantLock.startsWith(hex(count), 2), 'InstantSend input count does not match the transaction');
  const lock = dashcore.InstantLock.fromHex(instantLock);
  assert(lock.version === 1 && lock.txid === txid && lock.toString() === instantLock && lock.inputs.length === tx.inputs.length && lock.inputs.every(({ outpointHash, outpointIndex }, i) =>
    outpointHash === hex(tx.inputs[i].prevTxId) && outpointIndex === tx.inputs[i].outputIndex), 'InstantSend lock does not match the transaction');
}

export function buildAssetLockProof(m, proof) {
  if (proof.instantLock === undefined) return m.AssetLockProof.createChainAssetLockProof(proof.coreChainLockedHeight, new m.OutPoint(proof.txid, proof.vout));
  checkInstantLock(proof);
  return m.AssetLockProof.createInstantAssetLockProof(unhex(proof.instantLock), unhex(proof.rawtx), proof.vout);
}

export function watchAssetLock(network, rec) {
  return openInstantLock(network, rec, (instantLock) => {
    try {
      checkInstantLock({ ...rec, instantLock });
      return true;
    } catch {
      return false;
    }
  });
}

async function chainProof(network, sdk, txid) {
  const tx = await fetchTx(network, txid).catch(() => null);
  const height = tx?.blockheight;
  if (!(height > 0)) return null;
  const status = await retry(async () => (await sdk()).system.status());
  const locked = Number(status.toJSON().chain?.coreChainLockedHeight ?? 0);
  return locked >= height ? { state: 'chainlocked', height, coreChainLockedHeight: locked } : null;
}

export async function waitForAssetLock(network, sdk, txid, { timeoutMs = 20 * 60 * 1000, onWait, feed } = {}) {
  const start = Date.now();
  const first = (task) => feed ? Promise.race([task, feed.proof.then((proof) => proof ?? task)]) : task;
  while (Date.now() - start < timeoutMs) {
    const proof = await first(chainProof(network, sdk, txid));
    if (proof) return proof;
    onWait?.('waiting for confirmation of the asset lock');
    let timer;
    const lock = await first(new Promise((resolve) => { timer = setTimeout(resolve, 10000); }));
    clearTimeout(timer);
    if (lock) return lock;
  }
  throw new Error(`asset lock ${txid} was not confirmed within ${timeoutMs / 60000} minutes`);
}

export async function signWithAssetLockKey(st, keyPair) {
  const m = await sdkModule();
  st.signByPrivateKey(m.PrivateKey.fromBytes(keyPair.privateKey.toBuffer(), keyPair.privateKey.network.name === 'livenet' ? 'mainnet' : 'testnet'), undefined, 'ECDSA_SECP256K1');
  return st;
}

export async function topUpTransition({ network, seed, index, identityId, proof }) {
  const m = await sdkModule();
  const key = topUpKey(seed, network, index);
  const assetLockProof = buildAssetLockProof(m, proof);
  const st = new m.IdentityTopUpTransition({ assetLockProof, identityId }).toStateTransition();
  return signWithAssetLockKey(st, key);
}
