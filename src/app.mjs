import { seedFromMnemonic, participantKeys, kdf, fingerprint, groupFingerprint } from './derive.mjs';
import { reduce } from './state.mjs';
import * as participant from './participant.mjs';
import { DEFAULT_KEYS, participantIndex } from './ceremony.mjs';
import { openRoom, loadRoom, addMessages, journal } from './store.mjs';
import { envelopeId } from './envelope.mjs';
import { sync as relaySync, push } from './relay/client.mjs';
import { connect, retry, errorText, sdkModule } from './platform/sdk.mjs';
import { makeProposalBody, reviewProposal, signedTransition, contractGroupChecks, dpnsChecks } from './proposals.mjs';
import { DPNS_CONTRACT_ID, DPNS_STEPS, DPNS_FEE_ALLOWANCE, RESUME_MARGIN_MS, bareLabel, isValidLabel, normalizeLabel, fullName, dashOf, dpnsState, dpnsProblems, dpnsPartner, contestOf, enteredBy, contestLines, contestNotes } from './platform/dpns.mjs';
import { readPlan, planIntent, planProblems, planNote } from './plan.mjs';
import { describeIntent, contractGroupId } from './platform/transitions.mjs';
import * as core from './platform/core.mjs';
import { network as networkOf, roomNetwork, roomPrefix } from './networks.mjs';
import { sha256hex, hex, assert, toPlain, getOwn, sleep, base64ToHex, canonical } from './util.mjs';

const SNAPSHOT = /ExecutionNotProved|affected.?state/i;
const STALE_INSTANT = /\b10513\b|InvalidInstantAssetLockProofSignature|instant lock proof signature is invalid/i;
const CONSUMED = /already completely used/i;
const DEAD_LOCK = /only has \d+ credits left|is trying to be replayed/i;
const UNSURE = /deadline|timed? ?out|transport|unavailable|unconfirmed|no available addresses|already in (mempool|chain)|connection|network error|failed to fetch/i;
const SPENDS = ['credit-transfer', 'credit-withdrawal'];
const consensus = (e) => Number(e?.code) >= 10000;
const unsure = (e) => !consensus(e) && UNSURE.test(errorText(e));
export const SETTLE_MS = 120000;
export const TOPUP_FEE_ALLOWANCE = 50000n * 1000n;
const resumable = (all, kind, duffs) => Object.values(all).filter((r) => r.kind === kind && !r.usedBy && !r.abandoned && (kind === 'registration' ? r.duffs >= core.MIN_IDENTITY_CREATE_DUFFS : r.duffs === duffs)).sort((a, b) => a.index - b.index);

function safeDescribe(intent) {
  try {
    return describeIntent(intent);
  } catch {
    return [`malformed ${String(intent?.type)} proposal`];
  }
}

const masked = (n) => (n === undefined || n === null ? -1n : BigInt(n) & 0xffffffffffn);
const keyHex = (k) => base64ToHex(k.toJSON().data);
const intentKey = (cid, slot, k) => ({ cid, slot, keyId: k.keyId, purpose: k.purpose, securityLevel: k.securityLevel, publicKey: k.groupPublicKey });

async function observed(sdk, intent, derived) {
  switch (intent.type) {
    case 'identity-create': {
      const identity = await sdk.identities.fetch(derived.identityId);
      return Boolean(identity) && intent.keys.every((k) => identity.publicKeys.some((x) => x.toJSON().id === k.keyId && keyHex(x) === k.publicKey));
    }
    case 'identity-update': {
      const identity = await sdk.identities.fetch(intent.identityId);
      if (!identity || BigInt(identity.revision) < BigInt(intent.revision)) return false;
      const keys = identity.publicKeys.map((x) => ({ id: x.toJSON().id, data: keyHex(x), disabled: Boolean(x.toJSON().disabledAt) }));
      return intent.addKeys.every((k) => keys.some((x) => x.id === k.keyId && x.data === k.publicKey)) && intent.disableKeyIds.every((id) => keys.some((x) => x.id === id && x.disabled));
    }
    case 'contract-create': {
      const contract = await sdk.contracts.fetch(derived.contractId);
      return Boolean(contract) && contract.ownerId.toBase58() === intent.ownerId;
    }
    case 'contract-update': {
      const contract = await sdk.contracts.fetch(intent.contractId);
      return Boolean(contract) && Number(contract.version) >= Number(intent.version);
    }
    case 'dpns-name':
      if (await sdk.documents.get(DPNS_CONTRACT_ID, intent.step, derived.documentId)) return true;
      return intent.contestFund !== undefined && enteredBy(await contestOf(sdk, intent.label, { network: null, now: null }), intent.ownerId, derived.documentId);
    case 'document': {
      const d = intent.document;
      const doc = await sdk.documents.get(intent.contractId, d.documentType, derived.documentId);
      if (d.action === 'delete') return !doc && masked(await sdk.identities.contractNonce(intent.ownerId, intent.contractId)) >= BigInt(intent.identityContractNonce);
      return Boolean(doc) && (d.action === 'create' || BigInt(doc.revision) >= BigInt(derived.newRevision));
    }
    default:
      return masked(await sdk.identities.nonce(intent.identityId)) >= BigInt(intent.nonce);
  }
}

// Sends a signed transition, then takes whichever comes first: Platform's own answer to the wait, or a proved
// read (landed) that shows the change. The wait endpoint can time out for minutes after the block is in.
// Once a node has taken the transition, only a consensus error (codes from 10000; DAPI's own failures carry
// gRPC codes) is a refusal; anything else leaves the outcome open. With needsAnswer the read alone settles
// nothing, because it cannot tell this transition from another on its nonce, or one that ran from one refused
// in its block. With send false nothing is broadcast: Platform is only asked what became of these exact bytes.
async function settle(sdk, st, landed, { pollMs = 3000, patienceMs = SETTLE_MS, readsAfterAnswer = 10, needsAnswer = false, send = true } = {}) {
  let answer = null;
  let sendError = null;
  try {
    if (send) await sdk.stateTransitions.broadcastStateTransition(st);
  } catch (e) {
    if (!unsure(e)) return { refused: e };
    sendError = e;
  }
  const answered = Promise.resolve().then(() => sdk.stateTransitions.waitForResponse(st)).then(() => { answer = { ok: true }; }, (e) => { answer = { error: e }; });
  const until = Date.now() + patienceMs;
  let reads = 0;
  for (;;) {
    const heard = answer;
    if (heard?.error && consensus(heard.error)) return { refused: heard.error };
    const accepted = Boolean(heard) && (heard.ok || heard.error?.name === 'ExecutionNotProved');
    const lastError = (heard?.error && !accepted ? heard.error : sendError) ?? null;
    const seen = await landed().catch(() => false);
    if (seen && (accepted || !needsAnswer)) {
      if (!answer) await Promise.race([answered, sleep(pollMs)]);
      return answer?.error && consensus(answer.error) ? { refused: answer.error } : { landed: true };
    }
    const final = heard && !(heard.error && unsure(heard.error));
    if (final && ++reads >= readsAfterAnswer) return accepted ? { unseen: true, proved: heard.ok === true } : { unknown: lastError, seen };
    if (Date.now() >= until) return { unknown: lastError, seen };
    await sleep(pollMs);
  }
}

// A room id commits to its creator, name and creation time, so only the creator's own hello can name it.
export function roomNamedBy(room, h) {
  const bare = sha256hex(`dti-room|${h.authPub}|${h.group}|${h.groupAt}`).slice(0, 32);
  if (room === bare) return true;
  const net = roomNetwork(room);
  return Boolean(net) && room === `${roomPrefix(net)}_${sha256hex(`dti-room|${net}|${h.authPub}|${h.group}|${h.groupAt}`).slice(0, 32)}`;
}

function coreAddressHash(network, address) {
  try {
    return core.addressToPubKeyHash(network, address);
  } catch (e) {
    throw new Error(`${address} is not a ${networkOf(network).label} Core address (${e.message})`);
  }
}

const nonceKey = (i) => ((i?.nonce ?? i?.identityNonce) !== undefined ? `identity|${i.identityId ?? i.ownerId}|${i.nonce ?? i.identityNonce}` : i?.identityContractNonce !== undefined ? `contract|${i.ownerId}|${i.contractId}|${i.identityContractNonce}` : null);
const sameNonce = (a, b) => nonceKey(a) !== null && nonceKey(a) === nonceKey(b);

const rejectors = (s, r, p) => {
  const c = getOwn(s.ceremonies, r.cid);
  return c ? Object.keys(p.rejections).filter((k) => !Object.hasOwn(p.approvals, k)).map((k) => participantIndex(c.config, k)).filter(Boolean) : [];
};

export class Session {
  constructor({ mnemonic, passphrase = '', room, relay, log = () => {} }) {
    this.seed = seedFromMnemonic(mnemonic, passphrase);
    this.hasPassphrase = passphrase !== '';
    this.keys = participantKeys(this.seed);
    this.log = log;
    this.sdks = {};
    if (room) this.useRoom(room, relay);
  }

  useRoom(room, relay, label) {
    this.data = loadRoom(room) ?? openRoom(room, { relay, label });
    if (relay) this.data.relay = relay;
  }

  whoami() {
    return { authPub: this.keys.authPub, transportPub: this.keys.transportPub, fingerprint: this.keys.fingerprint };
  }

  requireRoom() {
    assert(this.data, 'no room selected (use --room)');
    return this.data;
  }

  state() {
    return reduce(this.requireRoom().messages, { room: this.data.room });
  }

  async sync() {
    return relaySync(this.requireRoom());
  }

  async post(envelopes) {
    const data = this.requireRoom();
    addMessages(data, envelopes);
    if (data.relay && envelopes.length) await push(data, envelopes);
    return envelopes;
  }

  async sdk(network) {
    this.sdks[network] ??= connect(network);
    return this.sdks[network];
  }

  createRoom({ label, relay, name }) {
    const at = new Date().toISOString();
    const room = sha256hex(`dti-room|${this.keys.authPub}|${label}|${at}`).slice(0, 32);
    this.data = openRoom(room, { relay, label });
    return this.joinRoom({ room, relay, name, group: label, groupAt: at });
  }

  async joinRoom({ room, relay, name, label, group, groupAt }) {
    this.useRoom(room, relay, label);
    await this.sync();
    const mine = this.state().hellos[this.keys.authPub];
    if (!mine || mine.name !== name) await this.post([participant.hello(this.keys, room, name, { group: group ?? mine?.group, groupAt: groupAt ?? mine?.groupAt, funding: mine?.funding?.cid })]);
    return { room, relay: this.data.relay, ...this.whoami() };
  }

  async claimFunding(cid) {
    const s = this.state();
    const mine = s.hellos[this.keys.authPub];
    assert(mine, 'join the group first');
    const c = this.ceremony(cid);
    assert(c.status === 'complete', 'the group keys are not ready yet');
    assert(participantIndex(c.config, this.keys.authPub), 'only members of this key ceremony can pay for its identity');
    await this.post([participant.hello(this.keys, this.data.room, mine.name, { group: mine.group, groupAt: mine.groupAt, funding: c.cid })]);
    return { cid: c.cid };
  }

  status() {
    const s = this.state();
    const members = Object.values(s.hellos);
    const shared = members.find((h) => h.group && h.groupAt && roomNamedBy(this.data.room, h));
    return {
      group: shared?.group ?? null,
      room: this.data.room,
      relay: this.data.relay,
      me: this.whoami(),
      groupFingerprint: groupFingerprint(this.data.room, members),
      members: members.map((h) => ({ name: h.name, authPub: h.authPub, fingerprint: h.fingerprint, me: h.authPub === this.keys.authPub, funding: h.funding ?? null })),
      ceremonies: Object.values(s.ceremonies).map((c) => {
        const participants = c.config.participants.map((p) => ({ index: p.index, name: p.name, fingerprint: fingerprint(p.authPub, p.transportPub), accepted: Object.hasOwn(c.accepts, p.index), committed: Object.hasOwn(c.commits, p.index), revealed: Object.hasOwn(c.reveals, p.index), completed: Object.hasOwn(c.completes, p.index) }));
        return {
          cid: c.cid, label: c.config.label, network: c.config.network, threshold: c.config.threshold, status: c.status,
          participants, groupFingerprint: groupFingerprint(this.data.room, participants),
          myIndex: participantIndex(c.config, this.keys.authPub),
          keys: c.result ? Object.fromEntries(Object.entries(c.result.keys).map(([slot, k]) => [slot, { keyId: k.keyId, purpose: k.purpose, securityLevel: k.securityLevel, groupPublicKey: k.groupPublicKey }])) : null,
          problems: [...c.problems, ...(c.status === 'complete' ? [] : c.complaints)],
          warnings: c.warnings,
        };
      }),
      identities: this.identities(s),
      proposals: Object.values(s.proposals).sort((a, b) => a.at.localeCompare(b.at)).map((p) => this.proposalSummary(s, p)),
      invalidMessages: s.invalid.length,
      problems: s.problems,
    };
  }

  proposalSummary(s, p) {
    return {
      id: p.id, at: p.at, status: p.status, error: p.error, type: p.body.intent?.type, network: p.body.network,
      proposer: s.hellos[p.from]?.name ?? p.from.slice(0, 12), summary: safeDescribe(p.body.intent), note: p.body.note, intent: p.body.intent,
      requirements: p.requirements.map((r) => ({ key: r.key, slot: r.slot, threshold: r.threshold, approvals: Object.keys(r.shares).map(Number), invalid: r.invalidShares, rejected: rejectors(s, r, p) })),
      approvedByMe: Object.hasOwn(p.approvals, this.keys.authPub), rejectedByMe: Object.hasOwn(p.rejections, this.keys.authPub), rejections: Object.entries(p.rejections).map(([k, v]) => ({ by: s.hellos[k]?.name ?? k.slice(0, 12), reason: v.reason })),
      broadcasts: p.broadcasts.map((b) => ({ at: b.at, by: s.hellos[b.from]?.name ?? b.from.slice(0, 12), ok: b.result.ok === true, unknown: b.result.unknown === true, error: typeof b.result.error === 'string' ? b.result.error : undefined, stHash: typeof b.result.stHash === 'string' ? b.result.stHash : undefined })), derived: p.body.derived,
    };
  }

  identities(s = this.state()) {
    const out = Object.create(null);
    const executed = Object.values(s.proposals).filter((p) => p.status === 'executed' && p.executedBy?.result.confirmed === true).sort((a, b) => a.at.localeCompare(b.at));
    for (const p of executed) {
      const i = p.body.intent;
      if (i.type === 'identity-create' && typeof p.body.derived?.identityId === 'string' && Array.isArray(i.keys)) {
        out[p.body.derived.identityId] = { identityId: p.body.derived.identityId, network: p.body.network, keys: Object.fromEntries(i.keys.map((k) => [Number(k.keyId), { ...k, disabled: false }])) };
      } else if (i.type === 'identity-update' && Object.hasOwn(out, i.identityId)) {
        for (const k of i.addKeys) out[i.identityId].keys[k.keyId] = { ...k, disabled: false };
        for (const id of i.disableKeyIds) if (out[i.identityId].keys[id]) out[i.identityId].keys[id].disabled = true;
      }
    }
    return Object.values(out);
  }

  identity(identityId) {
    const all = this.identities();
    if (!identityId) {
      assert(all.length === 1, all.length ? 'several identities in this room; pass --identity' : 'no identity has been created in this room yet');
      return all[0];
    }
    const found = all.find((x) => x.identityId === identityId);
    assert(found, `identity ${identityId} was not created through this room`);
    return found;
  }

  signerFor(identity, slotOrKeyId) {
    const keys = Object.values(identity.keys).filter((k) => !k.disabled);
    const k = keys.find((x) => String(x.keyId) === String(slotOrKeyId)) ?? keys.filter((x) => x.slot === slotOrKeyId).at(-1);
    assert(k, `identity ${identity.identityId} has no enabled key "${slotOrKeyId}"`);
    return { keyId: k.keyId, cid: k.cid, slot: k.slot };
  }

  ceremony(cid) {
    const s = this.state();
    const list = Object.values(s.ceremonies);
    const c = cid ? (getOwn(s.ceremonies, cid) ?? list.find((x) => x.cid.startsWith(cid))) : list.at(-1);
    assert(c, 'no such ceremony');
    return c;
  }

  async proposeCeremony({ network, threshold, label, members, keys = DEFAULT_KEYS }) {
    await this.sync();
    const s = this.state();
    const roster = members?.length ? members : Object.keys(s.hellos);
    const { cid, envelope } = participant.proposeCeremony(this.keys, this.data.room, s, { network, label, threshold, members: roster, keys });
    await this.post([envelope]);
    return { cid };
  }

  async advanceCeremony(cid, { confirm = async () => false } = {}) {
    await this.sync();
    const c = this.ceremony(cid);
    const step = participant.nextCeremonyStep(this.seed, this.keys, this.data.room, this.state(), c.cid);
    if (step.needsConfirmation && !(await confirm(c))) return { cid: c.cid, action: 'declined' };
    await this.post(step.envelopes);
    return { cid: c.cid, action: step.action, status: this.ceremony(c.cid).status };
  }

  async runCeremony(cid, { confirm, pollMs = 3000, timeoutMs = 30 * 60 * 1000 } = {}) {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      const r = await this.advanceCeremony(cid, { confirm });
      if (r.action !== last) this.log(`ceremony ${r.cid.slice(0, 12)}: ${r.action} (${r.status ?? ''})`);
      last = r.action;
      if (['done', 'failed', 'declined'].includes(r.action) || r.status === 'failed') return { ...r, ceremony: this.ceremony(r.cid).result };
      if (r.action.startsWith('wait')) await sleep(pollMs);
    }
    throw new Error('ceremony timed out');
  }

  async networkStatus(network) {
    const sdk = await this.sdk(network);
    const j = (await retry(() => sdk.system.status())).toJSON();
    return { network, protocolVersion: j.version?.protocol?.drive?.current ?? null, height: j.chain?.latestBlockHeight ?? null, coreChainLockedHeight: j.chain?.coreChainLockedHeight ?? null, drive: j.version?.software?.drive ?? null };
  }

  funding(network) {
    const account = core.fundingAccount(this.seed, network);
    return { address: account.address, path: account.path };
  }

  async fundingBalance(network) {
    const { address } = this.funding(network);
    const list = await core.utxos(network, address);
    return { address, duffs: list.reduce((a, u) => a + u.satoshis, 0), utxos: list.length };
  }

  assetLockJournal(network) {
    return journal(`asset-locks-${network}-${this.keys.authPub.slice(0, 16)}`);
  }

  async registrationLockUse(network, txid, vout) {
    const sdk = await this.sdk(network);
    const identityId = await core.assetLockIdentityId(txid, vout);
    return { identityId, used: Boolean(await retry(() => sdk.identities.fetch(identityId))) };
  }

  async findAssetLocks(network, { kind, through } = {}) {
    const found = (await core.findAssetLocks(network, this.seed, { through })).filter((l) => !kind || l.kind === kind);
    for (const l of found) Object.assign(l, l.kind === 'registration' ? await this.registrationLockUse(network, l.txid, l.vout) : { used: null });
    return found;
  }

  async assetLock(network, { duffs, kind = 'registration', index, newLock = false, confirmMainnet = false }) {
    assert(network !== 'mainnet' || confirmMainnet, 'this locks real DASH on mainnet; confirm it explicitly (--confirm-mainnet)');
    const j = this.assetLockJournal(network);
    const all = j.get();
    const key = (i) => `${kind}/${i}`;
    if (index !== undefined) assert(!all[key(index)]?.usedBy, `asset lock ${key(index)} was already used`);
    const candidates = newLock ? [] : index !== undefined ? [all[key(index)]].filter(Boolean)
      : resumable(all, kind, duffs);
    let rec = null;
    const save = () => j.update((latest) => {
      const k = `${rec.kind}/${rec.index}`;
      const next = { ...latest[k], ...rec };
      if (!rec.abandoned) delete next.abandoned;
      latest[k] = next;
    });
    for (const candidate of candidates) {
      rec = candidate;
      if (rec.abandoned) delete rec.abandoned;
      if (kind !== 'registration') break;
      const { identityId, used } = await this.registrationLockUse(network, rec.txid, rec.vout ?? 0);
      if (!used) break;
      rec.usedBy ??= `identity:${identityId}`;
      save();
      assert(index === undefined, `asset lock ${key(index)} was already used (identity ${identityId})`);
      this.log(`asset lock ${rec.txid} already created identity ${identityId}; marked it used`);
      rec = null;
    }
    if (rec) this.log(`resuming asset lock ${rec.txid} (${rec.duffs} duffs, ${rec.state})`);
    let onChain = [];
    if (!rec) {
      onChain = await this.findAssetLocks(network, { kind, through: index });
      const used = onChain.find((l) => l.index === index && l.used);
      assert(!used, `asset lock ${key(index)} was already used (${used?.txid})`);
      const journaled = new Set(Object.values(all).filter((r) => !r.abandoned).map((r) => r.txid));
      const free = (slot, l) => !slot || (slot.abandoned && slot.txid === l.txid);
      const unknown = onChain.filter((l) => !journaled.has(l.txid) && l.used !== true);
      const fits = (l) => (index === undefined ? l.used === false && l.duffs >= core.MIN_IDENTITY_CREATE_DUFFS : l.index === index);
      const pick = newLock ? undefined : unknown.find((l) => free(all[key(l.index)], l) && fits(l));
      const list = (locks) => locks.map((l) => `${key(l.index)} ${l.txid}:${l.vout}, ${l.duffs} duffs`).join('; ');
      const skipped = (locks, why) => locks.length && this.log(`not resuming ${list(locks)}: ${why}`);
      if (pick) {
        rec = { kind, index: pick.index, duffs: pick.duffs, txid: pick.txid, vout: pick.vout, state: 'built', creditAddress: pick.creditAddress, rawtx: pick.rawtx, recovered: true };
        j.update((latest) => {
          assert(free(latest[key(pick.index)], pick), `asset lock ${key(pick.index)} was just recorded by another process; run the command again`);
          latest[key(pick.index)] = rec;
        });
        this.log(`resuming an unused asset lock of ${pick.duffs / 1e8} ${networkOf(network).unit} from ${pick.txid}`);
      } else {
        const rest = unknown.filter((l) => index === undefined || l.index !== index);
        if (newLock) skipped(rest.filter((l) => l.used === false), 'a new lock was asked for');
        else {
          skipped(rest.filter((l) => l.used === false && l.duffs < core.MIN_IDENTITY_CREATE_DUFFS), `Platform needs at least ${core.MIN_IDENTITY_CREATE_DUFFS} duffs to create an identity`);
          skipped(rest.filter((l) => l.used === false && l.duffs >= core.MIN_IDENTITY_CREATE_DUFFS), 'the local journal holds another lock at that index');
        }
        skipped(rest.filter((l) => l.used === null), 'Platform cannot say whether a top-up lock was already used; retry one with its index (dti identity topup --index N)');
      }
    }
    if (!rec) {
      const floor = kind === 'registration' ? core.MIN_IDENTITY_CREATE_DUFFS : 100000;
      assert(Number.isSafeInteger(duffs) && duffs >= floor, `lock at least ${floor} duffs`);
      const keyIndex = index ?? [...Object.values(all).filter((r) => r.kind === kind), ...onChain].reduce((m, r) => Math.max(m, r.index + 1), 0);
      assert(!all[key(keyIndex)], `asset lock ${key(keyIndex)} already exists`);
      assert(!onChain.some((l) => l.index === keyIndex), `the ${kind} key at index ${keyIndex} already holds an asset lock on chain`);
      const credit = kind === 'registration' ? core.registrationKey(this.seed, network, keyIndex) : core.topUpKey(this.seed, network, keyIndex);
      const account = core.fundingAccount(this.seed, network);
      const built = core.buildAssetLock({ network, funding: account, utxoList: await core.verifiedUtxos(network, account.address), creditAddress: credit.address, duffs });
      rec = { kind, index: keyIndex, duffs, txid: built.txid, vout: 0, state: 'built', creditAddress: credit.address, rawtx: built.rawtx, fee: built.fee };
      j.update((latest) => {
        assert(!latest[key(keyIndex)], `asset lock ${key(keyIndex)} was just created by another process; run the command again`);
        latest[key(keyIndex)] = rec;
      });
    }
    let feed;
    try {
      if ((rec.state === 'built' || rec.state === 'broadcast') && rec.rawtx) {
        const known = await core.fetchTx(network, rec.txid);
        if (!(known?.blockheight > 0) && !known?.txlock) feed = await core.watchAssetLock(network, rec);
        if (!known) {
          if (rec.state === 'broadcast') this.log(`asset lock ${rec.txid} is no longer known to the network; sending the same transaction again`);
          try {
            await core.broadcastRaw(network, rec.rawtx);
          } catch (e) {
            if (!(await core.fetchTx(network, rec.txid)) && /missing|spent|conflict|rejected|input/i.test(e.message)) {
              rec.abandoned = e.message.slice(0, 300);
              save();
              throw new Error(`asset lock ${rec.txid} was rejected and set aside (${rec.abandoned}); run the command again to build a new one`);
            }
            if (rec.state === 'built') throw new Error(`could not broadcast asset lock ${rec.txid} yet (${e.message.slice(0, 200)}); run the command again to retry it`);
            this.log(`sending asset lock ${rec.txid} again failed (${e.message.slice(0, 200)}); waiting for it anyway`);
          }
        }
        if (rec.state === 'built') {
          rec.state = 'broadcast';
          save();
          this.log(`asset lock ${rec.txid} broadcast (${rec.duffs} duffs${rec.fee === undefined ? '' : `, fee ${rec.fee}`})`);
        }
      }
      if (rec.state !== 'chainlocked' && rec.state !== 'instantlocked') {
        const lock = await core.waitForAssetLock(network, () => this.sdk(network), rec.txid, { feed, onWait: (m) => this.log(m) });
        Object.assign(rec, lock);
        save();
      }
    } finally {
      feed?.close();
    }
    const mark = (field, value) => {
      rec[field] = value;
      save();
    };
    return { ...rec, markProposed: (by) => mark('proposedBy', by), markUsed: (by) => mark('usedBy', by) };
  }

  openRegistration({ txid, vout }, keys, chainOnly = false) {
    return Object.values(this.state().proposals).findLast((p) => {
      if (p.from !== this.keys.authPub || !['collecting', 'ready'].includes(p.status)) return false;
      const i = p.body.intent;
      const a = i?.assetLockProof;
      return i?.type === 'identity-create' && a?.txid === txid && a.vout === vout
        && (!chainOnly || a.coreChainLockedHeight !== undefined) && canonical(i.keys) === canonical(keys);
    });
  }

  async proposeIdentityCreate({ cid, duffs, index, newLock = false, confirmMainnet = false }) {
    await this.sync();
    const c = this.ceremony(cid);
    assert(c.status === 'complete', `ceremony is ${c.status}`);
    const network = c.config.network;
    const lock = await this.assetLock(network, { duffs, kind: 'registration', index, newLock, confirmMainnet });
    const keys = Object.values(c.result.keys).map((k) => intentKey(c.cid, k.slot, k));
    await this.sync();
    const existing = this.openRegistration(lock, keys);
    if (existing) {
      this.log(`proposal ${existing.id.slice(0, 12)} already uses asset lock ${lock.txid}; not proposing it again`);
      lock.markProposed(existing.id);
      return { id: existing.id, summary: safeDescribe(existing.body.intent), derived: existing.body.derived, existing: true };
    }
    const intent = {
      type: 'identity-create',
      assetLockProof: {
        txid: lock.txid, vout: lock.vout, keyIndex: lock.index, funder: this.keys.authPub,
        ...(lock.instantLock ? { instantLock: lock.instantLock, rawtx: lock.rawtx } : { coreChainLockedHeight: lock.coreChainLockedHeight }),
      },
      keys,
      userFeeIncrease: 0,
    };
    const out = await this.propose(network, intent, `funded with ${lock.duffs} duffs`);
    lock.markProposed(out.id);
    return out;
  }

  async propose(network, intent, note = '', check = () => {}) {
    const body = await makeProposalBody(network, intent, note);
    check(body);
    const [envelope] = await this.post([participant.propose(this.keys, this.data.room, body)]);
    const id = envelopeId(envelope);
    return { id, summary: describeIntent(intent), derived: body.derived };
  }

  async chainContext(network, identityId) {
    const sdk = await this.sdk(network);
    const nonce = (await retry(() => sdk.identities.nonce(identityId))) ?? 0n;
    const identity = await retry(() => sdk.identities.fetch(identityId));
    assert(identity, `identity ${identityId} not found`);
    const status = (await retry(() => sdk.system.status())).toJSON();
    return { sdk, nonce, revision: BigInt(identity.revision), protocolVersion: Number(status.version.protocol.drive.current) };
  }

  async prepare(kind, args) {
    await this.sync();
    const id = this.identity(args.identityId);
    const network = id.network;
    const ctx = await this.chainContext(network, id.identityId);
    const signer = args.signer !== undefined ? this.signerFor(id, args.signer) : null;
    const base = { userFeeIncrease: args.userFeeIncrease ?? 0 };
    let intent;
    let plan = null;
    switch (kind) {
      case 'contract-create': {
        const nextNonce = String(ctx.nonce + 1n);
        if (args.plan) {
          plan = readPlan(args.plan);
          assert(plan.network === network, `the contract plan is for ${plan.network}, but identity ${id.identityId} is on ${network}`);
          assert(plan.ownerId === id.identityId, `the contract plan registers for identity ${plan.ownerId}, not ${id.identityId}`);
          assert(plan.identityNonce === nextNonce, `the contract plan was made for identity nonce ${plan.identityNonce}, but the identity's next nonce is ${nextNonce}; ids derive from the nonce, so make the plan again`);
          assert(plan.protocolVersion === ctx.protocolVersion, `the contract plan was built for protocol ${plan.protocolVersion}, but ${network} runs protocol ${ctx.protocolVersion}; make the plan again`);
          intent = planIntent(plan, { signer, userFeeIncrease: base.userFeeIncrease });
        } else {
          const newGroup = () => {
            assert(args.contractGroup, 'only a create that registers a contract group can join "new"');
            return contractGroupId(id.identityId, nextNonce);
          };
          intent = {
            type: kind, ...base, ownerId: id.identityId, identityNonce: nextNonce, protocolVersion: ctx.protocolVersion, contract: args.contract, signer,
            ...(args.contractGroup ? { contractGroup: args.contractGroup } : {}),
            ...(args.contractGroupMemberships?.length ? { contractGroupMemberships: args.contractGroupMemberships.map((ms) => (ms.contractGroupId === 'new' ? { ...ms, contractGroupId: newGroup() } : ms)) } : {}),
          };
        }
        const groupProblems = await contractGroupChecks(ctx.sdk, intent);
        assert(!groupProblems.length, groupProblems.join('; '));
        break;
      }
      case 'contract-update': {
        const contract = await retry(() => ctx.sdk.contracts.fetch(args.contractId));
        assert(contract, `contract ${args.contractId} not found`);
        const cnonce = (await retry(() => ctx.sdk.identities.contractNonce(id.identityId, args.contractId))) ?? 0n;
        intent = { type: kind, ...base, ownerId: id.identityId, contractId: args.contractId, identityContractNonce: String(cnonce + 1n), version: Number(contract.version) + 1, protocolVersion: ctx.protocolVersion, contract: args.contract, signer };
        break;
      }
      case 'document': {
        const cnonce = (await retry(() => ctx.sdk.identities.contractNonce(id.identityId, args.contractId))) ?? 0n;
        const document = { action: args.action, documentType: args.documentType, properties: args.properties };
        if (args.action === 'create') document.entropy = hex(kdf(this.seed, 'document/entropy', [args.contractId, String(cnonce + 1n), args.documentType, JSON.stringify(args.properties ?? {})]));
        else {
          const current = await retry(() => ctx.sdk.documents.get(args.contractId, args.documentType, args.documentId));
          assert(current, `document ${args.documentId} not found`);
          document.id = args.documentId;
          document.revision = String(current.revision);
        }
        intent = { type: kind, ...base, ownerId: id.identityId, contractId: args.contractId, identityContractNonce: String(cnonce + 1n), document, signer };
        break;
      }
      case 'dpns-name':
        return this.proposeName(id, ctx, signer ?? this.signerFor(id, 'high'), args, base);
      case 'credit-transfer':
        assert(typeof args.recipientId === 'string' && /^[1-9A-HJ-NP-Za-km-z]{42,44}$/.test(args.recipientId), 'the recipient is not an identity id');
        assert(args.recipientId !== id.identityId, 'the recipient is this identity itself');
        await this.checkAmount(ctx, id.identityId, args.amount);
        assert(await retry(() => ctx.sdk.identities.fetch(args.recipientId)), `no identity ${args.recipientId} on ${networkOf(network).label}`);
        intent = { type: kind, ...base, identityId: id.identityId, recipientId: args.recipientId, amount: String(args.amount), nonce: String(ctx.nonce + 1n), signer };
        break;
      case 'credit-withdrawal':
        await this.checkAmount(ctx, id.identityId, args.amount);
        assert(BigInt(args.amount) % 1000n === 0n, 'withdrawals are paid in whole duffs; use at most 8 decimal places');
        intent = { type: kind, ...base, identityId: id.identityId, amount: String(args.amount), coreFeePerByte: args.coreFeePerByte ?? 1, pooling: 'Never', outputAddress: args.toAddress, outputPubKeyHash: coreAddressHash(network, args.toAddress), nonce: String(ctx.nonce + 1n), signer };
        break;
      case 'identity-update': {
        const addKeys = (args.addKeys ?? []).map(({ cid, slot }) => {
          const c = this.ceremony(cid);
          const k = c.status === 'complete' ? getOwn(c.result.keys, slot) : null;
          assert(k, `no completed key ${slot} in ceremony ${cid}`);
          return intentKey(c.cid, slot, k);
        });
        const disableKeyIds = args.disableKeyIds ?? [];
        assert(addKeys.length || disableKeyIds.length, 'add or disable at least one key');
        for (const k of disableKeyIds) assert(id.keys[k] && !id.keys[k].disabled, `the identity has no enabled key ${k}`);
        assert(new Set(disableKeyIds).size === disableKeyIds.length, 'a key is listed twice to disable');
        for (const k of addKeys) assert(!id.keys[k.keyId], `the identity already has a key ${k.keyId}; make the new keys with other numbers`);
        assert(new Set(addKeys.map((k) => k.keyId)).size === addKeys.length, 'two of the keys to add have the same number');
        const masters = (list) => list.filter((k) => k?.securityLevel === 'MASTER').length;
        const adding = masters(addKeys);
        const removing = masters(disableKeyIds.map((k) => id.keys[k]));
        assert(adding <= 1 && removing <= 1 && adding === removing, adding > removing ? 'Platform adds a new master key only while disabling the old one in the same change; add the old master key\'s number to the keys to disable' : adding < removing ? 'Platform disables the master key only while adding a new one in the same change' : 'add and disable at most one master key at a time');
        intent = { type: kind, ...base, identityId: id.identityId, revision: String(ctx.revision + 1n), nonce: String(ctx.nonce + 1n), addKeys, disableKeyIds, signer: this.signerFor(id, args.signer ?? 'master') };
        break;
      }
      default:
        throw new Error(`unknown proposal kind ${kind}`);
    }
    return this.propose(network, intent, args.note || (plan ? planNote(plan) : ''), (body) => {
      const problems = plan ? planProblems(plan, body) : [];
      assert(!problems.length, `refusing to propose: the result does not match the contract plan: ${problems.join('; ')}`);
    });
  }

  // What registering a name would take, read from Platform: nothing is proposed.
  async nameReport(id, sdk, given) {
    const label = bareLabel(given);
    const owner = id.identityId;
    const name = fullName(label);
    assert(isValidLabel(label), `"${label}" is not a name Platform accepts: use 3 to 63 letters, digits and single hyphens, not starting or ending with a hyphen`);
    const st = await dpnsState(sdk, await sdkModule(), { ownerId: owner, label }, id.network);
    const left = st.preorder ? st.preorder.expiresAt - st.now : 0;
    const steps = st.preorder ? ['domain'] : DPNS_STEPS;
    const contestFund = st.fundToJoin === null ? undefined : String(st.fundToJoin);
    const needs = DPNS_FEE_ALLOWANCE * BigInt(steps.length) + (st.fundToJoin ?? 0n);
    const problems = [...new Set(steps.flatMap((step) => dpnsProblems({ ownerId: owner, label, step, ...(step === 'domain' ? { contestFund } : {}) }, { ...st, balance: needs, nonce: undefined })))];
    if (st.preorder && left < RESUME_MARGIN_MS) problems.push(`this identity's earlier preorder of ${name} (${st.preorder.id}) expires in ${Math.max(0, Math.round(left / 60000))} minutes, too soon to collect signatures for the name; propose it again once that preorder is gone`);
    if (st.balance < needs) problems.push(`the identity holds ${st.balance} credits (${dashOf(st.balance)} DASH); registering ${name} needs about ${needs} (${dashOf(needs)} DASH); add funds first`);
    const stored = fullName(normalizeLabel(label));
    return {
      name, storedAs: stored, contested: st.fundToJoin !== null, ...(contestFund ? { contestFund, contenders: st.contest.contenders.length } : {}),
      available: st.available && !problems.length, steps, needs, balance: st.balance, resumedPreorder: st.preorder?.id ?? null, problems,
      lines: [
        ...(stored === name ? [] : [`stored and looked up as ${stored}: lowercase, with o read as 0 and i and l as 1`]),
        ...contestLines({ label, contestFund }),
        ...contestNotes(label, st),
        st.preorder ? `this identity's preorder of ${name} is already on chain, so only step 2 (the domain) is proposed` : 'two proposals are made: step 1 (a preorder) and step 2 (the domain). Sign both; broadcasting step 1 sends step 2 after it',
        `needs about ${needs} credits (${dashOf(needs)} DASH) with fees; the identity holds ${dashOf(st.balance)} DASH`,
      ],
    };
  }

  async checkName({ identityId, label }) {
    await this.sync();
    const id = this.identity(identityId);
    return this.nameReport(id, await this.sdk(id.network), label);
  }

  async proposeName(id, ctx, signer, args, base) {
    const key = id.keys[signer.keyId];
    assert(key?.purpose === 'AUTHENTICATION' && ['CRITICAL', 'HIGH'].includes(key.securityLevel), `the DPNS contract takes a CRITICAL or HIGH authentication key, and key ${signer.keyId} (${signer.slot}) is ${key?.purpose}/${key?.securityLevel}`);
    const report = await this.nameReport(id, ctx.sdk, args.label);
    assert(!report.problems.length, report.problems.join('; '));
    const owner = id.identityId;
    const label = bareLabel(args.label);
    const cnonce = masked((await retry(() => ctx.sdk.identities.contractNonce(owner, DPNS_CONTRACT_ID))) ?? 0n);
    const proposals = [];
    for (const [i, step] of report.steps.entries()) {
      const nonce = String(cnonce + 1n + BigInt(i));
      const intent = {
        type: 'dpns-name', ...base, ownerId: owner, contractId: DPNS_CONTRACT_ID, identityContractNonce: nonce, step, label,
        entropy: hex(kdf(this.seed, 'dpns/entropy', [owner, nonce, step, label])),
        ...(step === 'domain' && report.contestFund ? { contestFund: report.contestFund } : {}), signer,
      };
      proposals.push({ step, ...(await this.propose(id.network, intent, args.note || '')) });
    }
    return { id: proposals[0].id, ...report, proposals };
  }

  // Before a step of a name is broadcast: nothing is sent unless Platform would take it, and the preorder is
  // sent only when the domain step is signed and would be taken after it.
  async nameReady(sdk, s, p) {
    const intent = p.body.intent;
    const network = p.body.network;
    const name = fullName(intent.label);
    const check = async (step, options) => (await dpnsChecks(sdk, s, step, { network, ...options })).problems;
    if (intent.step === 'preorder') {
      const next = dpnsPartner(s.proposals, intent);
      assert(next, `not sent: step 2 of ${name} has not been proposed in this group on the next DPNS nonce, and a preorder alone registers nothing`);
      assert(next.status !== 'collecting', `not sent: step 2 of ${name} (proposal ${next.id.slice(0, 12)}) is still collecting signatures. The preorder expires an hour after it lands, so it is broadcast only once step 2 is signed and can follow it`);
      assert(next.status === 'ready', `not sent: step 2 of ${name} (proposal ${next.id.slice(0, 12)}) is recorded as already sent, but no preorder of the name is on chain; propose the name again`);
      const after = await check(next.body.intent, {});
      assert(!after.length, `not sent: step 2 (proposal ${next.id.slice(0, 12)}) could not follow the preorder: ${after.join('; ')}`);
      const both = 2n * DPNS_FEE_ALLOWANCE + BigInt(next.body.intent.contestFund ?? 0);
      const balance = BigInt((await retry(() => sdk.identities.balance(intent.ownerId))) ?? 0n);
      assert(balance >= both, `not sent: the identity holds ${balance} credits; both steps need about ${both} (${dashOf(both)} DASH); add funds first`);
    }
    for (let tries = 0; ; tries++) {
      const problems = await check(intent, { broadcasting: true, documentId: p.body.derived?.documentId });
      if (!problems.length) return;
      // A node that has not caught up with the preorder's block yet answers that it is missing.
      assert(intent.step === 'domain' && problems.length === 1 && /no preorder of/.test(problems[0]) && tries < 5, `not sent: ${problems.join('; ')}`);
      await sleep(this.pollMs ?? 3000);
    }
  }

  async checkAmount(ctx, identityId, amount) {
    assert(/^[0-9]+$/.test(String(amount)) && BigInt(amount) > 0n, 'the amount must be more than zero');
    const balance = BigInt((await retry(() => ctx.sdk.identities.balance(identityId))) ?? 0n);
    assert(BigInt(amount) < balance, `the identity holds ${balance} credits, not enough for ${amount} credits and the fee`);
  }

  findProposal(prefix) {
    const s = this.state();
    const p = s.proposals[prefix] ?? Object.values(s.proposals).find((x) => x.id.startsWith(prefix));
    assert(p, `no proposal ${prefix}`);
    return { s, p };
  }

  async review(proposalId, { online = true, plan = null } = {}) {
    await this.sync();
    const { s, p } = this.findProposal(proposalId);
    const sdk = online ? await this.sdk(p.body.network).catch(() => null) : null;
    const report = await reviewProposal(s, p.id, { sdk, online, me: this.keys.authPub, plan: plan ? readPlan(plan) : null });
    return { id: p.id, proposer: s.hellos[p.from]?.name, ...report, proposal: this.proposalSummary(s, p), intent: p.body.intent };
  }

  async approve(proposalId, { confirm = async () => true, online = true, acknowledgeKeys = false, acknowledgeGroups = false, confirmMainnet = false, plan = null } = {}) {
    const report = await this.review(proposalId, { online, plan });
    assert(report.proposal?.network !== 'mainnet' || confirmMainnet, 'this signs a Mainnet transition; confirm it explicitly (--confirm-mainnet)');
    assert(report.ok, `refusing to approve: ${report.problems.join('; ')}`);
    assert(!report.proposal.approvedByMe, 'you already approved this proposal');
    assert(!report.attention.length || acknowledgeKeys, `this proposal puts keys under a group's control; review who holds them and approve again acknowledging that:\n${report.attention.join('\n')}`);
    assert(!report.contractGroups.length || acknowledgeGroups, `this contract create registers or joins contract groups; check them and approve again acknowledging that:\n${report.contractGroups.join('\n')}`);
    if (!(await confirm(report))) return { id: report.id, approved: false };
    await this.post([participant.approve(this.seed, this.keys, this.data.room, this.state(), report.id)]);
    return { id: report.id, approved: true, status: this.findProposal(report.id).p.status };
  }

  async reject(proposalId, reason) {
    const { p } = this.findProposal(proposalId);
    await this.post([participant.reject(this.keys, this.data.room, p.id, reason)]);
    return { id: p.id, rejected: true };
  }

  async execute(proposalId, { confirmMainnet = false } = {}) {
    await this.sync();
    const { s, p } = this.findProposal(proposalId);
    assert(p.body.network !== 'mainnet' || confirmMainnet, 'this broadcasts a Mainnet transition; confirm it explicitly (--confirm-mainnet)');
    assert(p.status === 'ready' || p.status === 'executed', `proposal is ${p.status}`);
    const signatures = participant.combine(s, p.id);
    const built = await signedTransition(s, p.id, signatures);
    const intent = p.body.intent;
    if (intent.type === 'identity-create') {
      assert(intent.assetLockProof.funder === this.keys.authPub, 'only the funder who built the asset lock can finalize identity creation');
      assert(built.derived.identityId === p.body.derived.identityId, 'identity id mismatch');
      await core.signWithAssetLockKey(built.st, core.registrationKey(this.seed, p.body.network, intent.assetLockProof.keyIndex));
    }
    const sdk = await this.sdk(p.body.network);
    const stHash = built.st.hash(false);
    const spends = SPENDS.includes(intent.type);
    const rivals = Object.values(s.proposals).filter((q) => q.id !== p.id && q.status !== 'invalid' && sameNonce(q.body.intent, intent));
    const rival = rivals[0];
    const needsAnswer = spends || rivals.some((q) => ['ready', 'executed'].includes(q.status));
    const seen = () => observed(sdk, intent, built.derived);
    const used = await retry(seen).catch(() => false);
    const mine = p.broadcasts.some((b) => b.from === this.keys.authPub && b.result.ok === true && b.result.confirmed === true);
    const open = (message, last) => ({ ok: false, stHash, unknown: true, error: `Outcome unknown: ${message}${last ? ` Last error from Platform: ${errorText(last)}` : ''}` });
    const timing = { pollMs: this.pollMs, patienceMs: this.settleMs };
    let result;
    if (used && !rival && (!spends || mine)) {
      result = { ok: true, stHash, confirmed: true, note: intent.type === 'identity-create' ? 'the identity already exists; not broadcast again' : spends ? 'already on Platform: you confirmed this proposal when you sent it, and its nonce is used; not broadcast again' : 'already on Platform: a proved read shows this change; not broadcast again' };
    } else if (used) {
      const out = await settle(sdk, built.st, async () => true, { ...timing, needsAnswer: true, send: false });
      if (out.landed) result = { ok: true, stHash, confirmed: true, note: 'already on Platform: Platform reports that this exact transaction ran; not broadcast again' };
      else if (out.refused) result = { ok: false, stHash, error: errorText(out.refused) };
      else {
        result = open(rival
          ? `nothing was sent now. Platform already shows a change with this nonce, and proposal ${rival.id.slice(0, 12)} in this group uses the same nonce, so it could be from either, and Platform did not say what became of this one. Check on Platform which one went through before proposing again.`
          : p.executedBy?.result.confirmed === true
            ? `nothing was sent now. This transaction's nonce is already used on Platform, and ${s.hellos[p.executedBy.from]?.name ?? 'another member'} recorded sending and confirming this proposal, but Platform did not say what became of it when asked now. Ask them, check the recipient, or try again in a minute.`
            : 'nothing was sent now, because this transaction\'s nonce is already used on Platform and it can no longer apply, and Platform did not say what became of it. Either an earlier attempt to send it went through, or it was refused when it ran, or another transaction used the nonce. Try again in a minute, or check the recipient, before proposing it again.', out.unknown);
      }
    } else {
      if (intent.type === 'dpns-name') await this.nameReady(sdk, s, p);
      const out = await settle(sdk, built.st, seen, { ...timing, needsAnswer });
      if (out.landed) result = { ok: true, stHash, confirmed: true };
      else if (out.refused) result = { ok: false, stHash, error: errorText(out.refused) };
      else if (needsAnswer && out.seen) result = open(`Platform used this transaction's nonce but did not answer whether it was this transaction and whether it went through${spends ? '; a transaction that is refused when it runs uses its nonce too' : ''}. Do not propose it again yet. Broadcast this same proposal again in a minute: nothing is sent twice, and Platform is asked what became of it.`, out.unknown);
      else result = open(`the transaction was sent${out.unseen ? `, and Platform answered${out.proved ? ' that it ran' : ''}` : ''}, but a proved read does not show the change yet. It may still go through, so do not propose it again. Broadcast this same proposal again in a minute: the signed transaction cannot apply twice, and if it already went through you are told so.`, out.unknown);
    }
    if (result.ok && intent.type === 'identity-create') {
      this.assetLockJournal(p.body.network).update((all) => {
        const rec = all[`registration/${intent.assetLockProof.keyIndex}`];
        if (rec?.txid === intent.assetLockProof.txid) rec.usedBy = p.id;
      });
    }
    if (!result.ok && !result.unknown && intent.type === 'identity-create' && intent.assetLockProof.instantLock && STALE_INSTANT.test(result.error)) {
      try {
        const { txid, vout, keyIndex, funder } = intent.assetLockProof;
        const { coreChainLockedHeight } = await core.waitForAssetLock(p.body.network, () => sdk, txid);
        await this.sync();
        const replacement = this.openRegistration(intent.assetLockProof, intent.keys, true)
          ?? await this.propose(p.body.network, { ...intent, assetLockProof: { txid, vout, keyIndex, funder, coreChainLockedHeight } }, p.body.note);
        result.replacement = replacement.id;
        result.error = 'The InstantSend proof expired or was invalid. Sign the replacement proposal for the same funds using a ChainLock.';
      } catch (e) {
        result.error += ` (ChainLock recovery failed: ${errorText(e)})`;
      }
    } else if (!result.ok && !result.unknown && intent.type === 'identity-create') result.error = `${result.error} (asset lock ${intent.assetLockProof.txid}:${intent.assetLockProof.vout}; if Platform keeps refusing it, propose again with a new lock)`;
    result.signers = Object.fromEntries(Object.entries(signatures).map(([k, v]) => [k, v.signers]));
    await this.post([participant.recordBroadcast(this.keys, this.data.room, p.id, result)]);
    const out = { id: p.id, ...result, derived: p.body.derived };
    if (intent.type === 'dpns-name' && intent.step === 'preorder' && result.ok) {
      const next = dpnsPartner(this.state().proposals, intent);
      if (next?.status === 'ready') out.next = await this.execute(next.id, { confirmMainnet }).catch((e) => ({ id: next.id, ok: false, error: errorText(e) }));
    }
    return out;
  }

  reusableTopUpLock(network, duffs) {
    const rec = resumable(this.assetLockJournal(network).get(), 'topup', duffs)[0];
    return rec ? { txid: rec.txid, index: rec.index, duffs: rec.duffs, sent: rec.state !== 'built' } : null;
  }

  async topUp({ identityId, duffs, index, newLock = false, confirmMainnet = false, reuseTxid }) {
    await this.sync();
    const id = this.identity(identityId);
    const sdk = await this.sdk(id.network);
    assert(await retry(() => sdk.identities.fetch(id.identityId)), `identity ${id.identityId} does not exist on ${id.network}`);
    if (reuseTxid !== undefined) assert(!newLock && index === undefined && this.reusableTopUpLock(id.network, duffs)?.txid === reuseTxid, `asset lock ${reuseTxid} is no longer waiting to be added, so nothing was spent; add funds again to see what it would spend now`);
    const lock = await this.assetLock(id.network, { duffs, kind: 'topup', index, newLock, confirmMainnet });
    const before = (await retry(() => sdk.identities.balance(id.identityId))) ?? 0n;
    const risen = async () => ((await sdk.identities.balance(id.identityId)) ?? 0n) - before >= expected;
    const send = async (proof) => {
      const st = await core.topUpTransition({ network: id.network, seed: this.seed, index: lock.index, identityId: id.identityId, proof });
      const out = await settle(sdk, st, risen, { pollMs: this.pollMs, patienceMs: this.settleMs, readsAfterAnswer: 1 });
      if (out.refused) throw out.refused;
      if (out.unknown !== undefined) throw new Error(`Platform did not confirm the top-up${out.unknown ? ` (${errorText(out.unknown)})` : ''}`);
    };
    const expected = BigInt(lock.duffs) * 1000n - TOPUP_FEE_ALLOWANCE > 0n ? BigInt(lock.duffs) * 1000n - TOPUP_FEE_ALLOWANCE : 1n;
    const what = `asset lock ${lock.txid} (${lock.duffs} duffs, top-up key ${lock.index})`;
    const cli = `dti identity topup --identity ${id.identityId} --index ${lock.index}${id.network === 'mainnet' ? ' --confirm-mainnet' : ''}`;
    const passphrase = this.hasPassphrase ? ' (add --passphrase-file FILE, a file holding your BIP39 passphrase, to each command)' : '';
    const again = this.forgetsLocks
      ? `to retry this lock without spending again, add the same amount again before this page is reloaded or locked. Once the page has been reloaded or locked, use the command-line tool with the same phrase${passphrase}: dti room join ${this.data?.room} --name YOUR_NAME_IN_THE_GROUP --relay ${this.relay ?? this.data?.relay}, then ${cli}`
      : `to retry this lock without spending again, run the same top-up again with --duffs ${lock.duffs}, or ${cli}`;
    const landed = async (tries) => {
      for (let i = 0; i < tries; i++) {
        const now = (await retry(() => sdk.identities.balance(id.identityId))) ?? 0n;
        if (now - before >= expected) {
          lock.markUsed(`topup:${id.identityId}`);
          return { identityId: id.identityId, assetLock: lock.txid, duffs: lock.duffs, balanceBefore: before, balanceAfter: now };
        }
        if (i < tries - 1) await sleep(this.pollMs ?? 3000);
      }
      return null;
    };
    try {
      await send(lock).catch(async (e) => {
        if (!lock.instantLock || !STALE_INSTANT.test(errorText(e))) throw e;
        const chain = await core.waitForAssetLock(id.network, () => sdk, lock.txid);
        await send({ ...chain, txid: lock.txid, vout: lock.vout });
      });
    } catch (e) {
      const text = errorText(e);
      if (CONSUMED.test(text)) {
        const done = await landed(3);
        if (done) return done;
        lock.markUsed('topup:consumed');
        throw new Error(`${what} was already added to an identity earlier, so it is now marked used and nothing was added from it this time. Check the identity's balance before adding funds again`, { cause: e });
      }
      if (DEAD_LOCK.test(text)) {
        lock.markUsed('topup:refused');
        throw new Error(`Platform refused ${what} and would refuse it again, so it is set aside and nothing was added from it: ${text}. The next top-up locks new funds`, { cause: e });
      }
      if (!SNAPSHOT.test(text)) {
        const done = await landed(3);
        if (done) return done;
        throw new Error(`Platform may not have taken the top-up of ${what} (${text}). Check the identity's balance; if it did not rise, ${again}`, { cause: e });
      }
    }
    const done = await landed(10);
    if (done) return done;
    throw new Error(`the top-up of ${what} was sent, but the identity's balance has not risen yet. Check the balance in a minute; if it did not rise, ${again}`);
  }

  async showIdentity(identityId) {
    await this.sync();
    const id = this.identity(identityId);
    const sdk = await this.sdk(id.network);
    const proved = await retry(() => sdk.identities.fetchWithProof(id.identityId));
    assert(proved.data, 'identity not found');
    const keys = proved.data.publicKeys.map((k) => {
      const j = k.toJSON();
      const data = keyHex(k);
      const local = id.keys[j.id];
      return { id: j.id, type: j.type, purpose: j.purpose, securityLevel: j.securityLevel, disabledAt: j.disabledAt ?? null, publicKey: data, slot: local?.slot ?? null, matchesGroupKey: local ? local.publicKey === data : false };
    });
    const balance = await retry(() => sdk.identities.balance(id.identityId));
    return toPlain({ identityId: id.identityId, network: id.network, revision: proved.data.revision, balance, keys, proofHeight: proved.metadata?.height ?? null });
  }
}
