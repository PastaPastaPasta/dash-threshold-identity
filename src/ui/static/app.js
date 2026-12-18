import { api, platform } from './transport.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const friendly = (s) => { const t = String(s ?? '').toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };
const short = (s, n = 10) => (s && s.length > n + 2 ? `${s.slice(0, n)}…` : s ?? '');
const app = $('#app');
const dialog = $('#dialog');

const CREDITS_PER_DASH = 100000000000n;
const DUFFS_PER_DASH = 100000000;
const STEPS = [
  { id: 'members', title: 'Members' },
  { id: 'keys', title: 'Group keys' },
  { id: 'identity', title: 'Identity' },
  { id: 'proposals', title: 'Proposals' },
];
const PHASES = [
  ['accepted', 'accept the ceremony'],
  ['committed', 'make their key parts'],
  ['revealed', 'share their key parts'],
  ['completed', 'check the result'],
];
const KINDS = {
  'credit-transfer': { title: 'Send credits', desc: 'Move credits to another identity.', slot: 'transfer' },
  'credit-withdrawal': { title: 'Withdraw to Core', desc: 'Turn credits back into DASH at a Core address.', slot: 'transfer' },
  document: { title: 'Write a document', desc: 'Create, replace or delete a document in a data contract.', slot: 'high' },
  'dpns-name': { title: 'Register a username', desc: 'Give the identity a name ending in .dash.', slot: 'high' },
  'contract-create': { title: 'Register a data contract', desc: 'Publish a new contract owned by the group.', slot: 'critical' },
  'contract-update': { title: 'Update a data contract', desc: "Change one of the group's contracts.", slot: 'critical' },
  'identity-update': { title: 'Change keys', desc: 'Add keys from another key ceremony or disable old ones.', slot: 'master' },
};
const SLOT_NAMES = { master: 'master key', critical: 'critical key', high: 'document key', transfer: 'transfer key' };

let state = null;
let view = null;
let busy = null;
let lastHtml = '';
let kind = 'credit-transfer';
let nameCheck = null;
let picked = true;
let funding = null;
let picking = false;
let newCeremony = false;
let topping = false;
let topUpError = null;
let netStatus = null;
let idInfo = null;
let idLoading = false;
let verifiedGroup = null;
const mismatched = new Set();

const toast = $('#toast');
function say(message, tone = 'info') {
  toast.className = `toast toast--${tone}`;
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(say.t);
  if (tone !== 'busy') say.t = setTimeout(() => { toast.hidden = true; }, tone === 'bad' ? 14000 : 2500);
}

async function act(label, fn, { pending, done } = {}) {
  if (busy) return undefined;
  busy = label;
  say(pending ?? `${label}…`, 'busy');
  render();
  try {
    const out = await fn();
    say(done ?? `${label}: done`, 'good');
    await refresh();
    return out;
  } catch (e) {
    if (e.quiet) {
      say(e.message, 'bad');
      await refresh().catch(() => {});
    } else say(`${label} failed: ${e.message}`, 'bad');
    return undefined;
  } finally {
    busy = null;
    render();
  }
}

const big = (v) => { try { return BigInt(v ?? 0); } catch { return null; } };
const dashOfCredits = (credits) => {
  const c = big(credits);
  if (c === null) return '?';
  const whole = c / CREDITS_PER_DASH;
  const frac = (c % CREDITS_PER_DASH).toString().padStart(11, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};
const roughDash = (credits) => {
  const exact = dashOfCredits(credits);
  const [whole, frac = ''] = exact.split('.');
  if (frac.length <= 4) return exact;
  const rounded = Math.round(Number(`0.${frac}`) * 10000) / 10000;
  return `${Number(whole) + Math.floor(rounded)}.${String(Math.round((rounded % 1) * 10000)).padStart(4, '0')}`;
};
const chunked = (s) => String(s ?? '').replace(/(.{4})(?=.)/g, '$1 ');
const dashOfDuffs = (duffs) => (Number(duffs) / DUFFS_PER_DASH).toLocaleString('en-US', { maximumFractionDigits: 8 });
const unit = (network) => (network === 'mainnet' ? 'DASH' : 'tDASH');
const readOnly = () => Boolean(platform.readOnly);
const READ_ONLY = 'Mainnet is read only in this build. You can open groups, compare fingerprints and check balances; making keys, signing and funding are turned off until they have been reviewed.';
const isMainnet = (network) => (platform.hosted ? platform.network : network) === 'mainnet';
const expectOf = (intent) => (typeof intent?.amount === 'string' && dashOfCredits(intent.amount) !== '?' ? dashOfCredits(intent.amount) : 'mainnet');
function mainnetGate(what, expect) {
  return `<div class="dh-notice dh-notice--error mainnet-gate"><p><strong>Mainnet, real DASH.</strong> ${what} This cannot be undone.</p>
    <div class="dh-field"><label class="dh-field__label" for="mn-confirm">Type <code>${esc(expect)}</code> to confirm</label><input class="dh-input" id="mn-confirm" autocomplete="off" autocapitalize="off" spellcheck="false"></div></div>`;
}
function gatePassed(expect, network) {
  if (!isMainnet(network)) return true;
  const field = $('#mn-confirm');
  if (field && typeof expect === 'string' && expect && field.value.trim() === expect) return true;
  say(`Type ${expect} exactly to confirm`, 'bad');
  field?.focus();
  return false;
}
const readOnlyNote = () => `<div class="dh-notice dh-notice--info readonly"><p>${READ_ONLY}</p></div>`;
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
};

const members = () => state?.members ?? [];
const myself = () => members().find((m) => m.me) ?? null;
const onPage = (network) => !platform.hosted || network === platform.network;
const ceremonies = () => (state?.ceremonies ?? []).filter((c) => onPage(c.network));
const ceremony = () => {
  const list = ceremonies();
  return list.filter((c) => c.status === 'complete').at(-1) ?? list.filter((c) => c.status !== 'failed').at(-1) ?? list.at(-1) ?? null;
};
const laterCeremony = () => {
  const c = ceremony();
  return c?.status === 'complete' ? ceremonies().filter((x) => x !== c && !['complete', 'failed'].includes(x.status)).at(-1) ?? null : null;
};
const ceremonyOf = (key) => ceremonies().find((c) => c.cid === key.split('/')[0]) ?? null;
const identity = () => (state?.identities ?? []).filter((i) => onPage(i.network)).at(-1) ?? null;
const proposals = () => (state?.proposals ?? []).filter((p) => onPage(p.network));
const identityProposal = () => proposals().filter((p) => p.type === 'identity-create' && p.status !== 'invalid').at(-1) ?? null;
const blocked = (p) => p.status === 'collecting' && p.requirements.some((r) => {
  const c = ceremonyOf(r.key);
  return c && r.threshold && c.participants.length - (r.rejected ?? []).length < r.threshold;
});
const canSign = (p) => p.status === 'collecting' && !blocked(p) && !replaced(p) && !p.approvedByMe && !p.rejectedByMe && p.requirements.some((r) => ceremonyOf(r.key)?.myIndex);
const groupName = () => {
  const room = (state?.rooms ?? []).find((r) => r.room === state.room);
  if (state?.group) return state.group;
  if (room?.label) return room.label;
  const c = ceremony();
  if (c) return c.label.replace(/\s+keys\b.*$/i, '') || c.label;
  const creator = members()[0];
  return creator ? `${creator.name}'s group` : 'Your group';
};

function stepStatus() {
  const c = ceremony();
  const id = identity();
  const ip = identityProposal();
  const s = {
    members: { done: Boolean(c), note: `${members().length} ${members().length === 1 ? 'member' : 'members'}` },
    keys: { done: c?.status === 'complete', note: c ? (c.status === 'complete' ? `${c.threshold} of ${c.participants.length} needed to sign` : c.status === 'failed' ? 'failed; start again' : 'in progress') : 'not started' },
    identity: { done: Boolean(id), note: id ? short(id.identityId, 12) : ip ? (ip.status === 'ready' ? 'ready to create' : 'collecting signatures') : 'not funded' },
    proposals: { done: false, note: '' },
  };
  const open = proposals().filter((p) => p.type !== 'identity-create' && ['collecting', 'ready'].includes(p.status) && !blocked(p) && !replaced(p));
  const mine = open.filter(canSign).length;
  s.proposals.note = !id ? 'after the identity exists' : mine ? `${mine} ${mine === 1 ? 'needs' : 'need'} your signature` : open.length ? `${open.length} open` : 'none open';
  return s;
}

function currentStep(s) {
  if (!ceremony()) return 'members';
  if (!s.keys.done) return 'keys';
  if (!s.identity.done) return 'identity';
  return 'proposals';
}

function seats(people, { threshold, filled = () => false, label = () => '', done = false, refused: refusedRule = false } = {}) {
  return `<ol class="quorum" aria-label="${esc(threshold ? `${threshold} of ${people.length} needed` : 'Members')}">
    ${people.map((p, i) => `<li class="seat${filled(p) ? ' seat--on' : ''}${p.me ? ' seat--me' : ''}">
      <span class="seat__disc" aria-hidden="true">${esc((p.name ?? '?').slice(0, 1).toUpperCase())}</span>
      <span class="seat__name">${esc(p.name)}${p.me ? ' <span class="seat__you">you</span>' : ''}</span>
      <span class="seat__state">${esc(label(p, i))}</span>
    </li>`).join('')}
  </ol>${threshold ? quorumRule(people.filter(filled).length, threshold, { done, refused: refusedRule }) : ''}`;
}

function quorumRule(n, t, { done = false, refused: no = false } = {}) {
  if (no) return `<p class="quorum__rule"><span class="quorum__count">${n} signed</span>, ${t} needed. ${no === 'unconfirmed' ? 'Its outcome on Platform is unknown' : 'Platform refused it'}; see below.</p>`;
  if (done) return `<p class="quorum__rule"><span class="quorum__count">${n} signed</span>. Done on Platform.</p>`;
  return `<p class="quorum__rule"><span class="quorum__count">${n} signed</span>, ${t} needed.${n >= t ? ' Enough to go ahead.' : ` ${t - n} more to go.`}${n === 0 ? ' Proposing doesn\'t count as signing.' : ''}</p>`;
}

function waitingOn(c) {
  for (const [field, what] of PHASES) {
    const missing = c.participants.filter((p) => !p[field]);
    if (missing.length) return { field, what, missing };
  }
  return null;
}

const reminder = (wait, c = ceremony()) => {
  const others = wait?.missing.filter((p) => p.index !== c?.myIndex && !p.me) ?? [];
  if (!others.length) return '';
  const text = `${groupName()} is waiting for you to ${wait.what}. Open the group: ${inviteText()}`;
  return `<p><button class="dh-btn dh-btn--sm" data-action="remind" data-text="${esc(text)}">Copy a reminder for ${esc(others.map((p) => p.name).join(', '))}</button></p><p class="note">If someone never comes back, start a new group without them.</p>`;
};

const names = (list) => {
  const n = list.map((p) => (p.index === ceremony()?.myIndex || p.me ? 'you' : p.name));
  return n.length <= 2 ? n.join(' and ') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`;
};

function inviteText() {
  if (!state?.room) return '';
  return platform.inviteUrl ? platform.inviteUrl(state.room, groupName()) : `room ${state.room}${state.relay ? ` on relay ${state.relay}` : ''}`;
}

/* ---------------------------------------------------------------- views */

function startView() {
  const invited = platform.invite;
  const rooms = state?.rooms ?? [];
  return `<section class="start">
    <div class="start__intro">
      <h1 class="start__title">${invited ? `Join ${platform.inviteLabel ? `"${esc(platform.inviteLabel)}"` : 'your group'}` : 'Start or join a group'}</h1>
      <p class="lede">A group is the people who will hold the identity together. One member starts it and invites the others with a link.</p>
    </div>
    <div class="start__paths${invited ? ' start__paths--invited' : ''}">
      <form class="panel panel--path" id="form-join-room" data-form="join">
        <h2 class="panel__title">${invited ? 'You were invited' : 'Join with an invite'}</h2>
        ${invited ? `<p>Group <code>${esc(short(invited, 12))}</code>. Choose the name the others will see.</p><input type="hidden" name="room" value="${esc(invited)}">` : `<div class="dh-field"><label class="dh-field__label" for="join-room">Invite link or group id</label><input class="dh-input dh-input--mono" id="join-room" name="room" autocomplete="off" spellcheck="false" required></div>`}
        <div class="dh-field"><label class="dh-field__label" for="join-name">Your name in the group</label><input class="dh-input" id="join-name" name="name" autocomplete="off" required></div>
        ${platform.relayField ? `<div class="dh-field"><label class="dh-field__label" for="join-relay">Relay URL <span class="dh-field__optional">optional</span></label><input class="dh-input" id="join-relay" name="relay" autocomplete="off"></div>` : ''}
        <button class="dh-btn ${invited ? 'dh-btn--primary' : ''}">Join group</button>
      </form>
      <form class="panel panel--path" id="form-create-room" data-form="create">
        <h2 class="panel__title">Start a new group</h2>
        <div class="dh-field"><label class="dh-field__label" for="create-label">Group name</label><input class="dh-input" id="create-label" name="label" maxlength="80" placeholder="Example foundation" autocomplete="off" required></div>
        <div class="dh-field"><label class="dh-field__label" for="create-name">Your name in the group</label><input class="dh-input" id="create-name" name="name" autocomplete="off" required></div>
        ${platform.relayField ? `<div class="dh-field"><label class="dh-field__label" for="create-relay">Relay URL <span class="dh-field__optional">optional; without one, pass bundles around</span></label><input class="dh-input" id="create-relay" name="relay" autocomplete="off"></div>` : ''}
        <button class="dh-btn ${invited ? '' : 'dh-btn--primary'}">Start group</button>
      </form>
    </div>
    ${rooms.length ? `<p class="start__resume">Or open a group from this session: ${rooms.map((r) => `<button class="dh-btn dh-btn--link" data-action="open-room" data-room="${esc(r.room)}">${esc(r.label ?? short(r.room, 8))}</button>`).join(' ')}</p>` : ''}
    <p class="start__resume"><label class="dh-btn dh-btn--link file">Import a group bundle<input type="file" id="import-start" accept="application/json"></label></p>
  </section>`;
}

function rail(s, active) {
  const current = currentStep(s);
  return `<nav class="rail" aria-label="Steps">
    <ol>
      ${STEPS.map((step, i) => {
        const st = s[step.id];
        const state_ = st.done ? 'done' : step.id === current ? 'now' : 'todo';
        return `<li class="rail__step rail__step--${state_}"${step.id === active ? ' aria-current="step"' : ''}>
          <button type="button" data-action="view" data-view="${step.id}">
            <span class="rail__mark" aria-hidden="true">${st.done ? '✓' : i + 1}</span>
            <span class="rail__text"><span class="rail__title">${esc(step.title)}</span><span class="rail__note">${step.id === current && step.id !== active && !st.done ? 'Next step' : esc(st.note)}</span></span>
          </button>
        </li>`;
      }).join('')}
    </ol>
  </nav>`;
}

const loopback = () => /\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(inviteText());

function header() {
  const c = ceremony();
  const meta = [`${members().length} ${members().length === 1 ? 'member' : 'members'}`];
  if (c?.status === 'complete') meta.push(`${c.threshold} of ${c.participants.length} sign`);
  if (idInfo && identity()?.identityId === idInfo.identityId) meta.push(`balance ≈${roughDash(idInfo.balance)} ${platform.unit ?? unit(identity()?.network ?? ceremony()?.network)}`);
  meta.push(platform.hosted ? platform.label : c?.network ?? '');
  return `<header class="group">
    <div class="group__text">
      <h1 class="group__name">${esc(groupName())}</h1>
      <p class="group__meta">${meta.filter(Boolean).map((m) => `<span>${esc(m)}</span>`).join('')}</p>
    </div>
    <div class="group__actions">
      ${c || members().length < 2 ? '' : loopback() ? '<button class="dh-btn" data-action="copy-room">Copy group id</button>' : '<button class="dh-btn" data-action="copy-invite">Copy invite link</button>'}
      <details class="more" id="more-menu">
        <summary class="dh-btn dh-btn--quiet" aria-label="More actions">More <span aria-hidden="true">▾</span></summary>
        <div class="more__menu" role="menu">
          ${c ? `<button role="menuitem" data-action="${loopback() ? 'copy-room' : 'copy-invite'}">${loopback() ? 'Copy group id' : 'Copy invite link'}</button>` : ''}
          ${!ceremony() && members().length > 1 && !readOnly() ? '<button role="menuitem" data-action="skip-check">Continue without checking fingerprints</button>' : ''}
          <button role="menuitem" data-action="sync">Check for updates now</button>
          <button role="menuitem" data-action="export">Export group bundle</button>
          <label role="menuitem" class="file">Import group bundle<input type="file" id="import" accept="application/json"></label>
          <button role="menuitem" data-action="copy-room">Copy group id</button>
          <button role="menuitem" data-action="leave">Open or start another group</button>
        </div>
      </details>
    </div>
  </header>`;
}

function membersView() {
  const list = members();
  const me = myself();
  const alone = list.length < 2;
  const canCheck = !alone && !ceremony() && !readOnly() && me?.fingerprint === state.me.fingerprint;
  return `<section class="step">
    <h2 class="step__title">Members</h2>
    <p class="step__lede">Everyone who will hold the identity joins this group from their own device, with their own seed phrase.</p>
    ${alone ? `<div class="empty">
      <p class="empty__title">You're the only member so far</p>
      <p>Send the invite link to the others. They appear here as soon as they join.</p>
      ${loopback() ? `<div class="dh-actions"><button class="dh-btn dh-btn--primary" data-action="copy-room">Copy group id</button></div>
      <p class="groupid"><code>${esc(state.room)}</code></p>
      <p class="note">This page runs on this computer, so a link would only work here. Each member pastes the group id into "Join a group" on their own copy of this page.</p>` : `<div class="dh-actions"><button class="dh-btn dh-btn--primary" data-action="copy-invite">Copy invite link</button></div>
      <p class="invite"><code>${esc(inviteText())}</code></p>
      <p class="groupid">Or share the group id <code>${esc(state.room)}</code> <button class="dh-btn dh-btn--sm" data-action="copy-room">Copy group id</button></p>`}
    </div>` : ''}
    ${list.length ? `<div class="panel">
      ${fingerprints(list, state.groupFingerprint, canCheck)}
      ${canCheck ? `<div class="dh-actions">
        <button class="dh-btn dh-btn--primary" data-action="view" data-view="keys"${verifiedGroup === state.groupFingerprint ? '' : ' disabled'}>Continue to group keys</button>
      </div>` : ''}
    </div>` : ''}
    ${me ? '' : '<p class="note">You have not joined this group yet.</p>'}
    ${platform.hosted ? networkPanel() : ''}
  </section>`;
}

function networkPanel() {
  const s = netStatus;
  const f = funding;
  return `<details class="dh-disclosure netcheck" id="netcheck"${readOnly() ? ' open' : ''}><summary><span>Network check</span></summary>
    <p>${s ? `${esc(platform.label)} Platform is reachable: block ${esc(Number(s.height).toLocaleString('en-US'))}, protocol ${esc(s.protocolVersion)}, Drive ${esc(s.drive)}.` : 'Connect to the network to check it is reachable and see your funding address.'}</p>
    ${f ? `<p>Your funding address <code class="wrap">${esc(f.address)}</code> holds <strong>${esc(dashOfDuffs(f.duffs))} ${esc(platform.unit)}</strong>.</p>` : ''}
    <div class="dh-actions"><button class="dh-btn" data-action="netcheck">Check the network and my balance</button></div>
  </details>`;
}

function keysView() {
  const later = laterCeremony();
  if (newCeremony && !later && !readOnly()) {
    const list = members();
    const t = Math.max(2, Math.min(list.length, ceremony()?.threshold ?? Math.ceil((list.length + 1) / 2)));
    return `<section class="step">
      <h2 class="step__title">New group keys</h2>
      <p class="step__lede">Make a new set of keys, for example to change who is in the group or how many must sign. They join the identity only when the group signs a "Change keys" proposal that adds them, which can also disable the old ones.</p>
      ${ceremonyForm(list, t, nextKeys())}
    </section>`;
  }
  return later ? `${ceremonyPanel(later, 'A new key ceremony')}${keysViewFor(ceremony())}` : keysViewFor(ceremony());
}

function ceremonyPanel(c, title) {
  const me = c.participants.find((p) => p.index === c.myIndex);
  const wait = waitingOn(c);
  return `<section class="step panel ceremony-later">
    <h2 class="step__title">${esc(title)}</h2>
    <p class="step__lede">${esc(c.label)}. ${c.threshold} of ${c.participants.length} would sign with these keys, for example after a key rotation.</p>
    ${seats(c.participants.map((p) => ({ ...p, me: p.index === c.myIndex })), { filled: (p) => p.accepted, label: (p) => (p.completed ? 'done' : p.accepted ? 'accepted' : 'not yet') })}
    ${me && !me.accepted ? (readOnly() ? readOnlyNote() : '') : `<div class="waiting" role="status"><span class="dh-spin" aria-hidden="true"></span><p>${wait ? `Waiting for ${esc(names(wait.missing))} to ${esc(wait.what)}.` : 'Finishing.'}</p></div>${reminder(wait, c)}`}
    ${ceremonyFingerprints(c)}
  </section>`;
}

function ceremonyForm(list, t, rotation = null) {
  return `<form class="panel" id="form-ceremony" data-form="ceremony">
        <fieldset class="dh-fieldset"><legend class="dh-field__label">Who holds a share</legend>
          <div class="picks">${list.map((m) => `<label class="dh-check"><input type="checkbox" id="cm-${esc(m.authPub.slice(0, 24))}" name="member" value="${esc(m.authPub)}" checked> ${esc(m.name)}</label>`).join('')}</div>
        </fieldset>
        <div class="dh-field">
          <label class="dh-field__label" for="ceremony-threshold">Signatures needed</label>
          <div class="threshold"><input class="dh-input" id="ceremony-threshold" name="threshold" type="number" min="2" max="${list.length}" value="${t}" required><span>of the members above</span></div>
          <p class="dh-field__help">With ${t} of ${list.length}, any ${t} members can act together, and the identity survives losing ${list.length - t} seed ${list.length - t === 1 ? 'phrase' : 'phrases'}.</p>
        </div>
        <div class="dh-field"><label class="dh-field__label" for="ceremony-label">What the keys are for</label><input class="dh-input" id="ceremony-label" name="label" value="${esc(rotation ? `${groupName()} new keys` : `${groupName()} keys`)}" required></div>
        ${platform.networks.length > 1 ? `<div class="dh-field"><label class="dh-field__label" for="ceremony-network">Network</label><select class="dh-select" id="ceremony-network" name="network">${platform.networks.map((n) => `<option${rotation && n === identity()?.network ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></div>` : ''}
        <details class="dh-disclosure" id="d-keylayout"><summary><span>Key layout (advanced)</span></summary><p class="dh-field__help">${rotation ? `The new master, critical, document and transfer keys get numbers ${rotation[0].keyId} to ${rotation.at(-1).keyId}, after the keys the group already has.` : 'Leave empty for the standard four keys: master, critical, document and transfer.'}</p><textarea class="dh-textarea dh-input--mono" id="ceremony-keys" name="keys" rows="6">${rotation ? esc(JSON.stringify(rotation, null, 1)) : ''}</textarea></details>
        <div class="dh-actions"><button class="dh-btn dh-btn--primary">Propose the key ceremony</button>${rotation ? '<button type="button" class="dh-btn dh-btn--quiet" data-action="cancel-ceremony">Cancel</button>' : ''}</div>
        <p class="note">Each member checks the group fingerprint and accepts. The rest runs by itself while their pages are open.</p>
      </form>`;
}

function nextKeys() {
  const used = ceremonies().flatMap((c) => Object.values(c.keys ?? {}).map((k) => Number(k.keyId)));
  const start = Math.max(-1, ...used, ...Object.keys(identity()?.keys ?? {}).map(Number)) + 1;
  return [['master', 'AUTHENTICATION', 'MASTER'], ['critical', 'AUTHENTICATION', 'CRITICAL'], ['high', 'AUTHENTICATION', 'HIGH'], ['transfer', 'TRANSFER', 'CRITICAL']].map(([slot, purpose, securityLevel], i) => ({ slot, keyId: start + i, purpose, securityLevel }));
}

function oldKeys(c, id) {
  const ours = new Set(Object.values(c?.keys ?? {}).map((k) => k.groupPublicKey));
  const order = ceremonies().map((x) => x.cid);
  const older = (k) => order.indexOf(k.cid) < order.indexOf(c?.cid);
  return Object.values(id?.keys ?? {}).filter((k) => !k.disabled && Object.hasOwn(c?.keys ?? {}, k.slot) && !ours.has(k.publicKey) && older(k));
}

function keysViewFor(c) {
  const list = members();
  if (!c || c.status === 'failed') {
    const t = Math.max(2, Math.min(list.length, Math.ceil((list.length + 1) / 2)));
    return `<section class="step">
      <h2 class="step__title">Make the group keys</h2>
      <p class="step__lede">The members create the identity's keys together. Afterwards each member holds a share, and a set number of them must sign for anything to happen. Nobody, at any point, holds a whole key.</p>
      ${c?.status === 'failed' ? `<div class="dh-notice dh-notice--error"><p>The last key ceremony failed: ${esc(c.problems.map((p) => p.reason ?? JSON.stringify(p)).join('; ') || 'a member reported a problem')}. Start a new one; members who acted honestly lose nothing.</p></div>` : ''}
      ${readOnly() ? readOnlyNote() : list.length < 2 ? `<div class="empty"><p class="empty__title">Waiting for members</p><p>A key ceremony needs at least two members. Invite the others first.</p><div class="dh-actions"><button class="dh-btn dh-btn--primary" data-action="copy-invite">Copy invite link</button></div></div>` : `
      ${ceremonyForm(list, t)}`}
    </section>`;
  }
  const me = c.participants.find((p) => p.index === c.myIndex);
  const wait = waitingOn(c);
  const done = c.status === 'complete';
  const label = (p) => (p.completed ? 'done' : p.revealed ? 'checking' : p.committed ? 'sharing' : p.accepted ? 'accepted' : 'not yet');
  const id = identity();
  const missing = done && id ? Object.values(c.keys ?? {}).filter((k) => !Object.values(id.keys).some((x) => x.publicKey === k.groupPublicKey)) : [];
  const stale = done && id && !missing.length ? oldKeys(c, id) : [];
  return `<section class="step"${done ? ` data-cid-done="${esc(c.cid)}"` : ''}>
    <h2 class="step__title">${done ? 'The group keys are ready' : 'Making the group keys'}</h2>
    <p class="step__lede">${esc(c.label)}. ${c.threshold} of ${c.participants.length} members must sign anything the identity does.</p>
    ${seats(c.participants.map((p) => ({ ...p, me: p.index === c.myIndex })), { filled: (p) => (done ? true : p.accepted), label })}
    ${done && missing.length ? `<div class="dh-notice dh-notice--warn"><p><strong>These keys are not on the identity yet.</strong> Propose "Change keys" to add them; the same proposal can disable the old keys.</p><div class="dh-actions"><button class="dh-btn dh-btn--primary" data-action="rotate" data-cid="${esc(c.cid)}">Propose adding them</button></div></div>` : ''}
    ${stale.length ? `<div class="dh-notice dh-notice--warn"><p><strong>The old keys are still on the identity.</strong> Every key from this ceremony has been added, but ${stale.map((k) => `#${Number(k.keyId)}`).join(', ')} ${stale.length === 1 ? 'is' : 'are'} still enabled. Propose "Change keys" to disable ${stale.length === 1 ? 'it' : 'them'}.</p><div class="dh-actions"><button class="dh-btn dh-btn--primary" data-action="rotate" data-cid="${esc(c.cid)}">Disable the old keys</button></div></div>` : ''}
    ${done ? `<div class="dh-actions">${missing.length ? '' : `<button class="dh-btn${stale.length ? '' : ' dh-btn--primary'}" data-action="view" data-view="${id ? 'proposals' : 'identity'}">${id ? 'Go to proposals' : 'Continue to the identity'}</button>`}${id && !readOnly() && !laterCeremony() ? '<button class="dh-btn" data-action="new-ceremony">Make new group keys</button>' : ''}</div>
      <details class="dh-disclosure" id="d-pubkeys"><summary><span>Group public keys</span></summary>${keyTable(Object.entries(c.keys ?? {}).map(([slot, k]) => ({ slot, ...k })))}</details>`
      : me && !me.accepted ? (readOnly() ? readOnlyNote() : '')
      : `<div class="waiting" role="status"><span class="dh-spin" aria-hidden="true"></span><p>${wait ? `Waiting for ${esc(names(wait.missing))} to ${esc(wait.what)}.` : 'Finishing.'} ${me ? 'Your part runs by itself while this page is open.' : ''}</p></div>${reminder(wait, c)}`}
    ${done && laterCeremony() ? '' : ceremonyFingerprints(c)}
    ${c.warnings?.length ? `<details class="dh-disclosure" id="d-warnings"><summary><span>${c.warnings.length} warnings</span></summary><pre>${esc(JSON.stringify(c.warnings, null, 1))}</pre></details>` : ''}
    <details class="dh-disclosure" id="cid-${esc(c.cid.slice(0, 16))}"><summary><span>Ceremony details</span></summary><p class="note">Ceremony <code>${esc(c.cid)}</code></p></details>
  </section>`;
}

function fingerprints(list, code, confirm) {
  const mine = list.find((p) => p.me);
  const wrongKey = mine && mine.fingerprint !== state.me.fingerprint;
  const mismatch = mismatched.has(code);
  return `<h3 class="panel__title">Group fingerprint</h3>
    <code class="group-fp">${esc(code)}</code>
    ${code !== state.groupFingerprint ? '<p class="note">This ceremony has a different roster from Members. Compare the code on Group keys with everyone listed here.</p>' : ''}
    ${list.length < 2 ? '<p>The code changes as people join. Wait for everyone before comparing it.</p>' : confirm ? '<p>Check the names below. On a trusted call, confirm everyone sees this same code. It covers every name and fingerprint.</p>' : ''}
    <ul class="people">
      ${list.slice().sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.fingerprint.localeCompare(b.fingerprint)).map((p) => `<li class="person">
        <span class="person__name">${esc(p.name)}${p.me ? ' <span class="seat__you">you</span>' : ''}</span>
        <code class="fp">${esc(p.fingerprint)}</code>
      </li>`).join('')}
    </ul>
    ${wrongKey ? '<p class="dh-notice dh-notice--error">Your listed fingerprint differs from your own key. Stop and check the group with the other members.</p>' : ''}
    ${confirm ? `<div class="dh-actions fp-check">
      <label class="dh-check"><input type="checkbox" data-action="verify" name="fp" value="${esc(code)}" required${verifiedGroup === code ? ' checked' : ''}> Everyone confirmed this code</label>
      <button type="button" class="dh-btn dh-btn--link" data-action="mismatch" data-key="${esc(code)}">Report mismatch</button>
    </div>` : ''}
    ${mismatch ? '<p class="dh-notice dh-notice--error">Stop here. Check the names and individual fingerprints together. If the group codes still differ, start a new group and invite everyone again.</p>' : ''}`;
}

function ceremonyFingerprints(c) {
  const list = c.participants.map((p) => ({ ...p, me: p.index === c.myIndex }));
  const confirm = list.some((p) => p.me && !p.accepted && p.fingerprint === state.me.fingerprint) && !readOnly();
  if (!confirm) return `<div class="panel">${fingerprints(list, c.groupFingerprint, false)}</div>`;
  return `<form class="panel" id="form-accept" data-form="accept" data-cid="${esc(c.cid)}">
    ${fingerprints(list, c.groupFingerprint, confirm)}
    <div class="dh-actions"><button type="submit" class="dh-btn dh-btn--primary"${verifiedGroup === c.groupFingerprint ? '' : ' disabled'}>Accept and make my key share</button></div>
  </form>`;
}

function keyTable(keys) {
  return `<table class="dh-table dh-table--compact keys"><thead><tr><th scope="col">Key</th><th scope="col">Used for</th><th scope="col">Public key</th></tr></thead><tbody>
    ${keys.map((k) => `<tr${k.disabled ? ' class="is-off"' : ''}><td>${esc(SLOT_NAMES[k.slot] ?? k.slot)} <span class="muted">#${Number(k.keyId)}</span>${k.disabled ? ' <span class="dh-badge dh-badge--bad">disabled</span>' : ''}</td><td>${esc(friendly(k.purpose))}, ${esc(String(k.securityLevel).toLowerCase())}</td><td><code>${esc(short(k.groupPublicKey ?? k.publicKey, 18))}</code></td></tr>`).join('')}
  </tbody></table>`;
}

function identityView() {
  const c = ceremony();
  const id = identity();
  if (id) {
    return `<section class="step">
      <h2 class="step__title">The group's identity</h2>
      <p class="step__lede">This identity exists on Platform. Its keys are the group keys, so it acts only when enough members sign.</p>
      <dl class="dh-kv dh-kv--ruled">
        <dt>Balance</dt><dd>${idInfo?.identityId === id.identityId ? `${creditsLine(idInfo.balance)} <span class="dh-badge dh-badge--good">proved</span>` : '<span class="dh-loading"><span class="dh-spin" aria-hidden="true"></span>Reading from Platform…</span>'}</dd>
        <dt>Identity</dt><dd><code class="wrap">${esc(id.identityId)}</code> <button class="dh-btn dh-btn--sm" data-action="copy" data-text="${esc(id.identityId)}">Copy</button></dd>
        <dt>Network</dt><dd>${esc(id.network)}</dd>
      </dl>
      ${(() => { const n = proposals().filter(canSign).length; return n ? `<div class="dh-notice dh-notice--warn pending"><p><strong>${n === 1 ? '1 proposal needs' : `${n} proposals need`} your signature.</strong></p><button class="dh-btn dh-btn--primary" data-action="view" data-view="proposals">Review ${n === 1 ? 'it' : 'them'}</button></div>` : ''; })()}
      <details class="dh-disclosure" id="id-keys"><summary><span>The identity's keys</span></summary>${keyTable(Object.values(id.keys))}</details>
      ${topUpError?.identityId === id.identityId ? `<div class="dh-notice dh-notice--error topup-error"><p><strong>Adding funds failed.</strong> ${esc(topUpError.message)}</p><div class="dh-actions"><button class="dh-btn dh-btn--sm" data-action="copy" data-text="${esc(topUpError.message)}">Copy message</button><button class="dh-btn dh-btn--sm dh-btn--quiet" data-action="dismiss-topup-error">Dismiss</button></div></div>` : ''}
      ${topping && !readOnly() ? topUpForm(id) : ''}
      <div class="dh-actions">${proposals().some(canSign) || topping ? '' : '<button class="dh-btn dh-btn--primary" data-action="view" data-view="proposals">Go to proposals</button>'}${readOnly() || topping ? '' : '<button class="dh-btn" data-action="show-topup">Add funds</button>'}<button class="dh-btn" data-action="read-identity" data-id="${esc(id.identityId)}">Check on Platform</button></div>
    </section>`;
  }
  if (!c || c.status !== 'complete') {
    return `<section class="step"><h2 class="step__title">Create the identity</h2>
      <div class="empty"><p class="empty__title">The group keys come first</p><p>Once the key ceremony is complete, one member funds the identity and the group signs its creation.</p><div class="dh-actions"><button class="dh-btn" data-action="view" data-view="keys">Go to group keys</button></div></div></section>`;
  }
  const net = c.network;
  const f = funding;
  const enough = f && f.duffs > 220000;
  const ip = identityProposal();
  if (ip) {
    const retry = !readOnly() && ip.status !== 'executed' && refused(ip) && ip.proposer === myself()?.name;
    return `<section class="step"><h2 class="step__title">Create the identity</h2>
    <p class="step__lede">${esc(ip.proposer)} funded the identity. The group now signs its keys, and ${esc(ip.proposer)} creates it.</p>
    ${proposalCard(ip, { focus: true })}
    ${retry ? `<h3 class="group-title">Fund it again</h3><p>Platform refused this identity. If its asset lock can't be used, lock new funds and propose the identity again; the group signs the new proposal.</p>${fundForm(net, f, enough, true)}` : ''}</section>`;
  }
  const claims = members().filter((m) => m.funding?.cid === c.cid).sort((a, b) => String(b.funding.at).localeCompare(String(a.funding.at)));
  const payer = claims[0];
  const fundBlock = () => `    <div class="panel">
      <h3 class="panel__title">Your funding address</h3>
      ${f ? `<p class="address"><code class="wrap">${esc(f.address)}</code> <button class="dh-btn dh-btn--sm" data-action="copy" data-text="${esc(f.address)}">Copy</button></p>
        <p>Balance: <strong>${esc(dashOfDuffs(f.duffs))} ${unit(net)}</strong> <button class="dh-btn dh-btn--sm dh-btn--quiet" data-action="funding">Refresh</button></p>`
        : `<div class="dh-loading" role="status"><span class="dh-spin" aria-hidden="true"></span>Reading your address and balance…</div>`}
      ${net === 'mainnet' ? '<p class="note mainnet-warn"><strong>Mainnet, real DASH.</strong> Your seed phrase controls this address, and this page can read it. Send only what you are about to lock, and never use a phrase here that holds other funds.</p>' : ''}
      ${net === 'testnet' ? `<p><a class="dh-link" href="https://faucet.dashhq.org/?network=testnet" target="_blank" rel="noopener noreferrer">Get testnet DASH from the faucet ↗</a> Paste your address there, then refresh.</p>` : ''}
    </div>
    ${readOnly() ? readOnlyNote() : fundForm(net, f, enough)}`;
  const who = readOnly() ? '' : payer && !payer.me
    ? `<div class="dh-notice dh-notice--info payer"><p><strong>${esc(payer.name)} is paying for the identity.</strong> When ${esc(payer.name)}'s lock is confirmed, you'll be asked to sign here.</p></div>`
    : payer?.me ? '<div class="dh-notice dh-notice--info payer"><p><strong>You told the group you are paying.</strong> Lock the funds below.</p></div>'
    : '<div class="panel payer"><h3 class="panel__title">Who pays?</h3><p>Nobody has said they will pay yet. Only one lock becomes the identity, so one member pays and the others sign.</p><div class="dh-actions"><button class="dh-btn dh-btn--primary" data-action="claim-fund" data-cid="' + esc(c.cid) + '">I\'ll pay for it</button></div></div>';
  return `<section class="step">
    <h2 class="step__title">Fund and create the identity</h2>
    <p class="step__lede">One member pays for the identity by locking ${unit(net)} from their own address. It becomes the identity's starting balance. One member says they will pay, then locks the funds; the others sign.</p>
    ${who}
    ${payer && !payer.me ? `<details class="dh-disclosure" id="pay-instead"><summary><span>Pay for it yourself instead</span></summary>${fundBlock()}</details>` : !payer && !readOnly() ? '' : fundBlock()}
  </section>`;
}

function topUpForm(id) {
  const net = id.network;
  const f = funding;
  return `<form class="panel" id="form-topup" data-form="topup" data-id="${esc(id.identityId)}">
      <h3 class="panel__title">Add funds to the identity</h3>
      <p>Any member can top up the identity on their own, without signatures: your page locks ${unit(net)} from your funding address and adds it to the identity's balance.</p>
      ${f ? `<p class="address">Your funding address <code class="wrap">${esc(f.address)}</code> <button type="button" class="dh-btn dh-btn--sm" data-action="copy" data-text="${esc(f.address)}">Copy</button></p>
        <p>Balance: <strong>${esc(dashOfDuffs(f.duffs))} ${unit(net)}</strong> <button type="button" class="dh-btn dh-btn--sm dh-btn--quiet" data-action="funding">Refresh</button></p>`
        : '<div class="dh-loading" role="status"><span class="dh-spin" aria-hidden="true"></span>Reading your address and balance…</div>'}
      ${net === 'mainnet' ? '<p class="note mainnet-warn"><strong>Mainnet, real DASH.</strong> Your seed phrase controls this address, and this page can read it. Send only what you are about to lock.</p>' : ''}
      ${net === 'testnet' ? '<p><a class="dh-link" href="https://faucet.dashhq.org/?network=testnet" target="_blank" rel="noopener noreferrer">Get testnet DASH from the faucet ↗</a></p>' : ''}
      <div class="dh-field"><label class="dh-field__label" for="topup-amount">Amount to add</label>
        <div class="dh-input-group"><input class="dh-input" id="topup-amount" name="amount" inputmode="decimal" autocomplete="off" required><span class="dh-input-group__addon">${unit(net)}</span></div>
        <p class="dh-field__help">At least 0.001 ${unit(net)}. A small network fee is added. ${lockHelp(net)} If the page closes first, the locked ${unit(net)} stays yours and can be added with the command-line tool and the same phrase: join this group with <code>dti room join ${esc(state.room)} --name YOUR_NAME_IN_THE_GROUP --relay ${esc(platform.hosted ? location.origin : state.relay ?? 'RELAY_URL')}</code> (add <code>--passphrase-file FILE</code> to each command if you use a BIP39 passphrase), find the lock with <code>dti fund locks --network ${esc(net)}</code>, then run <code>dti identity topup --identity ${esc(id.identityId)} --index N${net === 'mainnet' ? ' --confirm-mainnet' : ''}</code>.</p></div>
      <div class="dh-actions"><button class="dh-btn dh-btn--primary">Lock and add funds</button><button type="button" class="dh-btn dh-btn--quiet" data-action="cancel-topup">Cancel</button></div>
    </form>`;
}

function fundForm(net, f, enough, fresh = false) {
  return `<form class="panel" id="form-identity-create" data-form="identity">
      <div class="dh-field"><label class="dh-field__label" for="fund-amount">Amount to lock</label>
        <div class="dh-input-group"><input class="dh-input" id="fund-amount" name="amount" inputmode="decimal" value="0.5" required><span class="dh-input-group__addon">${unit(net)}</span></div>
        <p class="dh-field__help">Creating the identity costs about 0.001 ${unit(net)}; the rest stays as its balance. A small network fee is added.</p></div>
      <details class="dh-disclosure" id="fund-advanced"${fresh ? ' open' : ''}><summary><span>Earlier locks</span></summary><p>If an earlier lock of yours was never used, for example because the page closed while it waited, that lock is used instead, at its own amount.</p>
      <label class="dh-check"><input type="checkbox" name="newLock"${fresh ? ' checked' : ''}> Lock new funds even if an earlier unused lock is found</label></details>
      <div class="dh-actions"><button class="dh-btn${f && !enough ? '' : ' dh-btn--primary'}"${f && !enough ? ' aria-describedby="fund-why"' : ''}>Lock and propose the identity</button>${f && !enough ? `<span class="dh-actions__note" id="fund-why">Your address holds ${esc(dashOfDuffs(f.duffs))} ${unit(net)}. Add ${unit(net)} first, unless an earlier unused lock of yours exists.</span>` : ''}</div>
      <p class="note">${lockHelp(net)}</p>
    </form>`;
}

function proposalCard(p, { focus = false } = {}) {
  const sign = canSign(p) && !readOnly();
  const mine = myself();
  const reqs = p.requirements.map((r) => {
    const c = ceremonyOf(r.key);
    const people = c ? c.participants.map((x) => ({ ...x, me: x.index === c.myIndex })) : [];
    return { r, c, people };
  });
  const first = reqs[0];
  const failed = refused(p);
  const held = p.status === 'ready' && !replaced(p) ? heldBack(p) : '';
  const execute = !readOnly() && p.status === 'ready' && !replaced(p) && !held && (p.type !== 'identity-create' || p.proposer === mine?.name);
  return `<article class="proposal proposal--${esc(p.status)}${focus ? ' proposal--focus' : ''}">
    <header class="proposal__head">
      <h3 class="proposal__title">${esc(titleOf(p.type))}${esc(nameTag(p.intent))}</h3>
      ${statusBadge(p)}
    </header>
    <p class="proposal__meta">Proposed by ${esc(p.proposer)} ${esc(ago(p.at))}${p.note ? `. ${esc(p.note)}` : ''}</p>
    ${facts(p.intent, { derived: p.derived }) || `<ul class="proposal__summary">${p.summary.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`}
    ${p.type === 'dpns-name' ? `<ul class="proposal__summary">${p.summary.slice(1).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
    ${held ? `<p class="note">${esc(held)}</p>` : ''}
    ${first ? seats(first.people, { threshold: first.r.threshold, done: p.status === 'executed', refused: p.status === 'ready' && refused(p) && (unconfirmed(p) ? 'unconfirmed' : true), filled: (x) => first.r.approvals.includes(x.index), label: (x) => (first.r.approvals.includes(x.index) ? 'signed' : '') }) : ''}
    ${reqs.length > 1 && p.status !== 'executed' ? `<p class="note">Needs signatures for ${reqs.length} keys; the count above is for the ${esc(SLOT_NAMES[first.r.slot] ?? first.r.slot)}.</p>` : ''}
    ${p.rejections.map((r) => `<p class="dh-notice dh-notice--warn">${esc(r.by)} rejected it: ${esc(r.reason || 'no reason given')}</p>`).join('')}
    ${p.rejectedByMe && !blocked(p) && p.status === 'collecting' ? '<p class="note">You rejected this proposal.</p>' : ''}
    ${blocked(p) ? '<p class="note">Too many members rejected it for it to get enough signatures. It can no longer be sent; propose it again if the group changes its mind.</p>' : ''}
    ${replaced(p) ? '<p class="note">Another proposal with the same nonce went through first, so this one can no longer be sent. Propose it again if it is still needed.</p>' : p.status === 'executed' ? '' : p.broadcasts.filter((b) => !b.ok).slice(-1).map((b) => `<div class="dh-notice dh-notice--${b.unknown ? 'warn' : 'error'}"><p>${b.unknown ? `<strong>Outcome unknown.</strong> ${esc(b.by)} tried to send it: ${esc(String(b.error).replace(/^Outcome unknown: /, '').split(' Last error from Platform: ')[0].slice(0, 500))}` : `${esc(b.by)} tried to send it, and Platform refused: ${esc(plainError(b.error))}`}</p><details id="d-err-${esc(p.id.slice(0, 16))}"><summary>What Platform said</summary><pre>${esc(b.error)}</pre></details></div>`).join('')}
    <div class="dh-actions">
      ${sign ? `<button class="dh-btn dh-btn--primary" data-action="review" data-id="${esc(p.id)}" data-sign="1">Review and sign</button>` : ''}
      ${execute ? `<button class="dh-btn${failed ? '' : ' dh-btn--primary'}" data-action="execute" data-id="${esc(p.id)}">${failed ? 'Try sending again' : p.type === 'identity-create' ? 'Create the identity' : p.intent?.step === 'preorder' && otherStep(p)?.status === 'ready' ? 'Broadcast both steps' : 'Broadcast to Platform'}</button>` : ''}
      ${!sign ? `<button class="dh-btn" data-action="review" data-id="${esc(p.id)}">View details</button>` : ''}
      ${p.status === 'ready' && !execute ? `<p class="note">Enough members signed. ${esc(p.proposer)} creates the identity, since they funded it.</p>` : ''}
    </div>
  </article>`;
}

const creditsLine = (c) => `${esc(dashOfCredits(c))} ${platform.unit ?? unit(identity()?.network ?? ceremony()?.network)} <span class="muted">(${esc(big(c)?.toLocaleString('en-US') ?? String(c))} credits)</span>`;
const idLabel = (id) => {
  const ours = (state?.identities ?? []).some((x) => x.identityId === id);
  return `<code class="wrap">${esc(id)}</code> ${ours ? '<span class="dh-badge dh-badge--info">this group</span>' : '<span class="dh-badge dh-badge--outline">not one of this group\'s identities</span>'}`;
};

function facts(intent, options) {
  try {
    return factsOf(intent, options);
  } catch {
    return '';
  }
}

function factsOf(intent, { full = false, derived = null } = {}) {
  if (!intent || typeof intent !== 'object') return '';
  const rows = [];
  const key = intent.signer ? `${esc(SLOT_NAMES[intent.signer.slot] ?? intent.signer.slot)} #${Number(intent.signer.keyId)}` : null;
  switch (intent.type) {
    case 'credit-transfer':
      rows.push(['Amount', creditsLine(intent.amount)], ['From', idLabel(intent.identityId)], ['To', idLabel(intent.recipientId)]);
      if (full) rows.push(['Fee', `Platform also takes a small processing fee, well under 0.001 ${esc(platform.unit ?? unit(identity()?.network))}, from the identity's balance. The exact fee is set when it is sent.`]);
      break;
    case 'credit-withdrawal':
      rows.push(['Amount', creditsLine(intent.amount)], ['From', idLabel(intent.identityId)], ['To Core address', `<code class="wrap">${esc(intent.outputAddress)}</code>`], ['Core fee', `${esc(intent.coreFeePerByte)} duff per byte`]);
      break;
    case 'document':
      rows.push(['Change', `${esc(intent.document?.action)} a <strong>${esc(intent.document?.documentType)}</strong> document`], ['Contract', `<code class="wrap">${esc(intent.contractId)}</code>`]);
      if (intent.document?.id) rows.push(['Document', `<code class="wrap">${esc(intent.document.id)}</code>`]);
      if (full && intent.document?.properties) rows.push(['Fields', `<pre>${esc(JSON.stringify(intent.document.properties, null, 2))}</pre>`]);
      break;
    case 'dpns-name':
      rows.push(['Username', `<strong>${esc(intent.label)}.dash</strong>`], ['Step', intent.step === 'preorder' ? '1 of 2: the preorder, which commits the identity to the name without showing it' : '2 of 2: the domain, which names it and points it at the identity'], ['For identity', idLabel(intent.ownerId)]);
      if (intent.contestFund !== undefined) rows.push(['Contested', `Masternodes vote on who gets this name. This step pays the contest's fund, at most ${creditsLine(intent.contestFund)}, which is not returned.`]);
      break;
    case 'contract-create':
    case 'contract-update':
      rows.push(['Owner', idLabel(intent.ownerId)]);
      if (intent.contractId) rows.push(['Contract', `<code class="wrap">${esc(intent.contractId)}</code>`], ['New version', esc(intent.version)]);
      rows.push(['Document types', esc(Object.keys(intent.contract?.documentSchemas ?? {}).join(', ') || 'none')]);
      if (intent.contractGroup) rows.push(['Registers group', `<strong>${esc(intent.contractGroup.name)}</strong>: ${esc(intent.contractGroup.description)}<br>${derived?.groupId ? `<code class="wrap" data-derived="groupId">${esc(derived.groupId)}</code><br>` : ''}Owned by this identity alone, with no admins.`]);
      if (intent.contractGroupMemberships?.length) rows.push(['Joins groups', intent.contractGroupMemberships.map((ms) => `<code class="wrap">${esc(ms.contractGroupId)}</code> ${ms.contractGroupId === derived?.groupId ? '<span class="dh-badge dh-badge--info">the new group</span> ' : ''}<span class="muted">${esc(ms.member === 'contract' ? 'whole contract' : ms.member?.documentType !== undefined ? `document type ${ms.member.documentType}` : `token ${ms.member?.token}`)}</span>`).join('<br>')]);
      break;
    case 'identity-create':
      rows.push(['Funded by', `asset lock <code class="wrap">${esc(short(intent.assetLockProof?.txid, 16))}</code>`], ['Keys', esc((intent.keys ?? []).map((k) => SLOT_NAMES[k.slot] ?? k.slot).join(', '))]);
      break;
    case 'identity-update':
      rows.push(['Identity', idLabel(intent.identityId)], ['Add keys', esc((intent.addKeys ?? []).map((k) => `${SLOT_NAMES[k.slot] ?? k.slot} #${k.keyId}`).join(', ') || 'none')], ['Disable keys', esc((intent.disableKeyIds ?? []).map((k) => `#${k}`).join(', ') || 'none')]);
      break;
    default:
  }
  const made = (field, label) => { if (typeof derived?.[field] === 'string' && !intent[field]) rows.push([label, `<code class="wrap" data-derived="${field}">${esc(derived[field])}</code> <button class="dh-btn dh-btn--sm" data-action="copy" data-text="${esc(derived[field])}">Copy</button>`]); };
  if (intent.type === 'contract-create') made('contractId', 'New contract');
  if (intent.type === 'document' && intent.document?.action === 'create') made('documentId', 'New document');
  if (intent.type === 'dpns-name' && full) made('documentId', 'New document');
  if (key) rows.push(['Signing key', key]);
  if (full && (intent.nonce ?? intent.identityContractNonce ?? intent.identityNonce)) rows.push(['Nonce', esc(intent.nonce ?? intent.identityContractNonce ?? intent.identityNonce)]);
  return rows.length ? `<dl class="dh-kv dh-kv--ruled facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>` : '';
}

function plainError(text) {
  if (text?.includes('(ChainLock recovery failed:')) return 'The InstantSend proof was rejected. ChainLock recovery also failed. The funder can retry this proposal with the same funds.';
  const m = String(text).match(/balance (\d+) required (\d+)/);
  if (m) return `The identity has ${dashOfCredits(m[1])} ${platform.unit ?? unit(identity()?.network ?? ceremony()?.network)}; this needs ${dashOfCredits(m[2])}.`;
  if (/nonce/i.test(text)) return 'Platform refused it because its nonce is already used. If this proposal, or another one with the same nonce, was sent before, check what that did before proposing it again.';
  return String(text).split(/\n|\| /).filter(Boolean).at(-1)?.slice(0, 200) ?? String(text);
}

const titleOf = (type) => KINDS[type]?.title ?? (type === 'identity-create' ? 'Create the identity' : type);
const nameTag = (i) => (i?.type === 'dpns-name' && typeof i.label === 'string' ? `: ${i.label}.dash, step ${i.step === 'preorder' ? 1 : 2} of 2` : '');
const stepNonce = (p) => big(p.intent?.identityContractNonce) ?? 0n;
const otherStep = (p) => (p.type !== 'dpns-name' ? null : proposals().filter((q) => q.id !== p.id && q.type === 'dpns-name' && ['collecting', 'ready', 'executed'].includes(q.status) && q.intent?.ownerId === p.intent?.ownerId && q.intent?.label === p.intent?.label && q.intent?.step !== p.intent?.step
  && stepNonce(q) === stepNonce(p) + (p.intent?.step === 'preorder' ? 1n : -1n)).sort((a, b) => ['executed', 'ready', 'collecting'].indexOf(a.status) - ['executed', 'ready', 'collecting'].indexOf(b.status)).at(0) ?? null);
function heldBack(p) {
  if (p.type !== 'dpns-name') return '';
  const other = otherStep(p);
  if (p.intent.step === 'preorder') {
    if (!other) return 'There is no step 2 for this name in the group. A preorder alone registers nothing, so it is not broadcast; propose the name again.';
    return other.status === 'collecting' ? 'Step 2 still needs signatures. The preorder expires an hour after it lands, so it is broadcast only once step 2 is signed and can follow it.' : '';
  }
  if (!other || other.status === 'executed') return '';
  return other.status === 'collecting' ? 'Step 1 (the preorder) still needs signatures. Once both steps are signed, broadcasting step 1 sends this step after it.' : 'Broadcast step 1. It sends this step after it.';
}
const refused = (p) => p.broadcasts.some((b) => !b.ok);
const unconfirmed = (p) => p.broadcasts.filter((b) => !b.ok).at(-1)?.unknown === true;
const nonceOf = (i) => (i?.nonce ?? i?.identityNonce) !== undefined ? `identity|${i.identityId ?? i.ownerId}|${i.nonce ?? i.identityNonce}` : i?.identityContractNonce !== undefined ? `contract|${i.ownerId}|${i.contractId}|${i.identityContractNonce}` : null;
const replaced = (p) => ['ready', 'collecting'].includes(p.status) && nonceOf(p.intent) !== null && proposals().some((q) => q !== p && q.status === 'executed' && nonceOf(q.intent) === nonceOf(p.intent));

function doneRow(p) {
  const f = typeof p.intent?.amount === 'string' ? ` ${dashOfCredits(p.intent.amount)} ${platform.unit ?? unit(identity()?.network)}` : '';
  return `<details class="done-row" id="done-${esc(p.id.slice(0, 16))}"><summary><span class="done-row__title">${esc(titleOf(p.type))}${esc(nameTag(p.intent))}${esc(f)}</span><span class="muted">${esc(ago(p.at))}, proposed by ${esc(p.proposer)}</span>${replaced(p) ? '<span class="dh-badge dh-badge--outline">replaced, not sent</span>' : '<span class="dh-badge dh-badge--good">done</span>'}<span class="done-row__to muted">${p.intent?.recipientId ? `to ${esc(short(p.intent.recipientId, 10))}` : p.intent?.outputAddress ? `to ${esc(short(p.intent.outputAddress, 10))}` : ''}</span></summary>${proposalCard(p)}</details>`;
}

function statusBadge(p) {
  const map = {
    executed: ['good', 'done'], ready: unconfirmed(p) ? ['warn', 'outcome unknown'] : refused(p) ? ['bad', 'refused by Platform'] : ['info', 'ready to broadcast'], collecting: [canSign(p) ? 'warn' : 'info', canSign(p) ? 'needs your signature' : p.approvedByMe ? 'you signed' : 'collecting signatures'],
    invalid: ['bad', 'invalid'], failed: ['bad', 'failed'],
  };
  const [tone, text] = replaced(p) ? ['outline', 'replaced'] : blocked(p) ? ['bad', 'rejected'] : map[p.status] ?? ['info', p.status];
  return `<span class="dh-badge dh-badge--${tone}">${esc(text)}</span>`;
}

function proposalsView() {
  const id = identity();
  if (!id) return `<section class="step"><h2 class="step__title">Proposals</h2><div class="empty"><p class="empty__title">Nothing to propose yet</p><p>Once the identity exists, anything it does starts here as a proposal that enough members sign.</p></div></section>`;
  const list = proposals().filter((p) => p.type !== 'identity-create' || p.status === 'executed').slice().reverse();
  const groups = [
    ['Needs your signature', list.filter(canSign)],
    ['Ready to broadcast', list.filter((p) => p.status === 'ready' && !refused(p) && !replaced(p))],
    ['Outcome unknown', list.filter((p) => p.status === 'ready' && unconfirmed(p) && !replaced(p))],
    ['Refused by Platform', list.filter((p) => p.status === 'ready' && refused(p) && !unconfirmed(p) && !replaced(p))],
    ['Waiting for others', list.filter((p) => p.status === 'collecting' && !canSign(p) && !blocked(p) && !replaced(p))],
    ['History', list.filter((p) => p.status === 'executed' || replaced(p))],
    ['Rejected or invalid', list.filter((p) => ['invalid', 'failed'].includes(p.status) || blocked(p))],
  ].filter(([, items]) => items.length);
  return `<section class="step">
    <div class="step__head"><h2 class="step__title">Proposals</h2>${readOnly() || view === 'new' ? '' : `<button class="dh-btn${list.some(canSign) ? '' : ' dh-btn--primary'}" data-action="new-proposal">New proposal</button>`}</div>
    ${readOnly() ? readOnlyNote() : ''}
    <p class="step__lede">Everything the identity does starts as a proposal. Before you sign, your page rebuilds the transaction from the proposal and checks that it is exactly what the proposal shows. Whether the payment itself is right is for the group to agree.</p>
    ${view === 'new' ? newProposal(id) : ''}
    ${view === 'new' && list.some(canSign) ? `<p class="note"><strong>${list.filter(canSign).length} waiting for your signature.</strong> <button class="dh-btn dh-btn--link" data-action="cancel-new">Show them</button></p>` : ''}
    ${view === 'new' ? '' : groups.length ? groups.map(([title, items]) => `<h3 class="group-title">${esc(title)} <span class="count">${items.length}</span></h3>${items.map((p) => (title === 'History' ? doneRow(p) : proposalCard(p))).join('')}`).join('')
      : '<div class="empty"><p class="empty__title">No proposals yet</p><p>Propose sending credits, writing a document or anything else the identity should do. The others see it here and sign.</p></div>'}
  </section>`;
}

function amountField() {
  const u = platform.unit ?? unit(identity()?.network);
  const bal = idInfo?.identityId === identity()?.identityId ? ` The identity holds ${dashOfCredits(idInfo.balance)} ${u}.` : '';
  return `<div class="dh-field"><label class="dh-field__label" for="np-amount">Amount</label><div class="dh-input-group"><input class="dh-input" id="np-amount" name="amount" inputmode="decimal" autocomplete="off" required><span class="dh-input-group__addon">${esc(u)}</span></div><p class="dh-field__help">Sent as credits: 1 ${esc(u)} is 100,000,000,000 credits.${esc(bal)}</p></div>`;
}

const creditsOf = (text) => {
  const t = String(text).trim().replace(/[,_\s]/g, '');
  if (!/^\d+(\.\d{1,11})?$/.test(t)) throw new Error('Enter the amount as a number, for example 0.001');
  const [whole, frac = ''] = t.split('.');
  return (BigInt(whole) * CREDITS_PER_DASH + BigInt(frac.padEnd(11, '0'))).toString();
};

function groupArgs(f, plan) {
  const joins = (f.joinGroups ?? '').split(/[\s,]+/).filter(Boolean);
  const register = f.registerGroup === 'on';
  if (plan) {
    if (register || joins.length) throw new Error('A contract plan carries its own groups; clear the contract group fields');
    return {};
  }
  if (register && !(f.groupName?.trim() && f.groupDescription?.trim())) throw new Error('Give the new contract group a name and a description');
  const memberships = [...(register && f.joinNew === 'on' ? ['new'] : []), ...joins].map((contractGroupId) => ({ contractGroupId, member: 'contract' }));
  return { contractGroup: register ? { name: f.groupName.trim(), description: f.groupDescription.trim() } : undefined, contractGroupMemberships: memberships };
}

function nameChecked() {
  if (!nameCheck) return '';
  if (nameCheck.error) return `<p class="dh-notice dh-notice--error">${esc(nameCheck.error)}</p>`;
  const r = nameCheck.result;
  const verdict = r.problems.length ? 'cannot be registered now' : r.contested ? 'is a contested name: registering it enters a masternode vote' : 'is free and registers at once';
  return `<div class="dh-notice dh-notice--${r.problems.length ? 'error' : r.contested ? 'warn' : 'info'}"><p><strong>${esc(r.name)}</strong> ${verdict}.</p><ul>${[...r.problems, ...r.lines].map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>`;
}

function newProposal(id) {
  const k = KINDS[kind];
  const field = (name, label, help = '', attrs = '', mono = false) => `<div class="dh-field"><label class="dh-field__label" for="np-${name}">${label}</label><input class="dh-input${mono ? ' dh-input--mono' : ''}" id="np-${name}" name="${name}" ${attrs}>${help ? `<p class="dh-field__help">${help}</p>` : ''}</div>`;
  const area = (name, label, help = '', placeholder = '') => `<div class="dh-field"><label class="dh-field__label" for="np-${name}">${label}</label><textarea class="dh-textarea dh-input--mono" id="np-${name}" name="${name}" rows="6" placeholder="${esc(placeholder)}"></textarea>${help ? `<p class="dh-field__help">${help}</p>` : ''}</div>`;
  const fields = {
    'credit-transfer': field('recipientId', 'Recipient identity', '', 'required autocomplete="off" spellcheck="false"', true) + amountField(),
    'credit-withdrawal': field('toAddress', 'Core address', 'A P2PKH address on the same network.', 'required autocomplete="off" spellcheck="false"', true) + amountField(),
    document: field('contractId', 'Contract id', '', 'required autocomplete="off" spellcheck="false"') + field('documentType', 'Document type', '', 'required autocomplete="off"')
      + `<div class="dh-field"><label class="dh-field__label" for="np-action">Change</label><select class="dh-select" id="np-action" name="action"><option value="create">Create a document</option><option value="replace">Replace a document</option><option value="delete">Delete a document</option></select></div>`
      + field('documentId', 'Document id', 'Only for replace and delete.', 'autocomplete="off" spellcheck="false"') + area('properties', 'Document fields (JSON)', '', '{"message": "hello"}'),
    'dpns-name': field('label', 'Username', 'Without <code>.dash</code>: 3 to 63 letters, digits and hyphens. Names are stored lowercase, with o read as 0 and i and l as 1. A name that is then 3 to 19 characters of a-z, 0, 1 and - is contested: masternodes vote on who gets it, and entering costs a fund that is not returned.', 'required autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="68"', true)
      + `<div class="dh-actions"><button type="button" class="dh-btn" data-action="check-name">Check this name</button></div>${nameChecked()}`,
    'contract-create': area('contract', 'Contract (JSON)', 'The document schemas, a full contract with <code>documentSchemas</code>, or a contract plan (<code>"type": "contract-create"</code> with <code>expected</code> ids), which pins the nonce, groups and resulting ids and is refused unless they match exactly.', '{"note": {"type": "object", ...}}')
      + `<details class="dh-disclosure" id="d-groups"><summary><span>Contract groups <span class="dh-field__optional">optional</span></span></summary>
        <p class="dh-field__help">A contract can join groups only when it is created. A plan file carries its own groups; leave these empty with one.</p>
        <label class="dh-check"><input type="checkbox" name="registerGroup"> Register a new contract group. The identity becomes its only owner, with no admins.</label>
        ${field('groupName', 'Group name', 'Up to 64 characters.', 'autocomplete="off"')}
        ${field('groupDescription', 'Group description', 'Up to 256 characters.', 'autocomplete="off"')}
        <label class="dh-check"><input type="checkbox" name="joinNew" checked> The contract joins the new group</label>
        ${field('joinGroups', 'Existing groups to join', 'Group ids, comma separated. The whole contract joins each. The identity must own the group or be one of its admins.', 'autocomplete="off" spellcheck="false"', true)}
      </details>`,
    'contract-update': field('contractId', 'Contract id', '', 'required autocomplete="off" spellcheck="false"') + area('contract', 'New contract (JSON)'),
    'identity-update': field('addKeys', 'Keys to add', 'Ceremony id and key name, comma separated, e.g. <code>7801516c/master</code>.', 'autocomplete="off" spellcheck="false"') + field('disableKeyIds', 'Key numbers to disable', 'Comma separated, e.g. 0, 1.', 'autocomplete="off"'),
  };
  return `<form class="panel panel--new" id="form-propose" data-form="propose">
    <h3 class="panel__title">What should the identity do?</h3>
    ${picked ? `<div class="kind-picked"><p><strong>${esc(k.title)}</strong> <span class="muted">${esc(k.desc)}</span></p><button type="button" class="dh-btn dh-btn--sm" data-action="change-kind">Change</button></div>` : `<div class="dh-choices kinds">${Object.entries(KINDS).map(([key, v]) => `<button type="button" class="dh-choice" data-action="kind" data-kind="${key}" aria-pressed="${key === kind}"><span class="dh-choice__title">${esc(v.title)}</span><span class="dh-choice__desc">${esc(v.desc)}</span></button>`).join('')}</div>`}
    ${fields[kind]}
    ${field('note', 'Note for the group <span class="dh-field__optional">optional</span>', '', 'autocomplete="off"')}
    <details class="dh-disclosure" id="d-signer"><summary><span>Signing key</span></summary>${field(`signer-${kind}`, 'Key', `Defaults to the ${esc(SLOT_NAMES[k.slot])}, which Platform requires for this.`, `value="${esc(k.slot)}" autocomplete="off"`)}</details>
    <div class="dh-actions"><button class="dh-btn dh-btn--primary">Propose to the group</button><button type="button" class="dh-btn dh-btn--quiet" data-action="cancel-new">Cancel</button></div>
    <p class="note">Nothing happens until enough members sign and someone broadcasts it.</p>
  </form>`;
}

function render() {
  if (!state) return;
  let html;
  if (!state.room || picking) html = startView();
  else {
    const s = stepStatus();
    const active = view === 'new' ? 'proposals' : view ?? currentStep(s);
    const body = { members: membersView, keys: keysView, identity: identityView, proposals: proposalsView }[active]();
    const c = ceremony();
    const showRoster = active === 'identity' || active === 'proposals'
      || (active === 'keys' && (newCeremony || !c || c.status === 'failed') && !laterCeremony());
    const roster = showRoster && members().length ? `<div class="panel group-roster">${fingerprints(members(), state.groupFingerprint, false)}</div>` : '';
    html = `${header()}<div class="layout">${rail(s, active)}<div class="stage">${state.invalidMessages ? `<p class="dh-notice dh-notice--warn">${state.invalidMessages} messages in this group failed their checks and were ignored.</p>` : ''}${body}${roster}</div></div>`;
  }
  document.body.classList.toggle('is-busy', Boolean(busy));
  if (html === lastHtml) return;
  lastHtml = html;
  morph(app, html);
}

function morph(root, html) {
  const keep = new Map();
  for (const el of root.querySelectorAll('input, textarea, select')) {
    if (!el.id || el.type === 'file' || el.type === 'hidden') continue;
    keep.set(el.id, el.type === 'checkbox' ? { checked: el.checked } : { value: el.value });
  }
  const open = new Map([...root.querySelectorAll('details[id]')].map((d) => [d.id, d.open]));
  const focus = document.activeElement && root.contains(document.activeElement) ? { id: document.activeElement.id, start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd } : null;
  root.innerHTML = html;
  for (const [id, v] of keep) {
    const el = root.querySelector(`#${CSS.escape(id)}`);
    if (!el) continue;
    if ('checked' in v) el.checked = v.checked;
    else el.value = v.value;
  }
  for (const d of root.querySelectorAll('details[id]')) if (open.has(d.id)) d.open = open.get(d.id);
  if (focus?.id) {
    const el = root.querySelector(`#${CSS.escape(focus.id)}`);
    if (el) {
      el.focus();
      try { if (focus.start !== null && focus.start !== undefined) el.setSelectionRange(focus.start, focus.end); } catch { /* not a text field */ }
    }
  }
}

/* ---------------------------------------------------------------- dialogs */

function showDialog(html) {
  dialog.innerHTML = `<div class="dlg">${html}</div>`;
  if (!dialog.open) dialog.showModal();
  const title = dialog.querySelector('.dlg__title');
  if (title) { title.tabIndex = -1; title.focus({ preventScroll: true }); }
  dialog.scrollTop = 0;
}
dialog.addEventListener('click', (e) => {
  if (e.target === dialog || e.target.closest('[data-action=close]')) dialog.close();
});

function share(amount, intentId) {
  const a = big(amount);
  const b = idInfo && identity()?.identityId === idInfo.identityId && (!intentId || intentId === idInfo.identityId) ? big(idInfo.balance) : null;
  if (a === null || !b) return '';
  const pct = Number((a * 10000n) / b) / 100;
  return `, ${pct < 0.01 ? 'under 0.01' : pct.toLocaleString('en-US', { maximumFractionDigits: 2 })}% of its balance,`;
}

function sentBefore(r) {
  const earlier = proposals().filter((p) => p.id !== r.id && p.status === 'executed' && p.intent?.recipientId === r.intent.recipientId);
  if (!earlier.length) return '<p class="dh-notice dh-notice--warn"><strong>First payment to this identity.</strong> The group has never sent to it before, so check the id carefully.</p>';
  const last = earlier.at(-1);
  return `<p class="note">The group has sent to this identity ${earlier.length === 1 ? 'once' : `${earlier.length} times`} before, most recently ${esc(ago(last.at))} (proposed by ${esc(last.proposer)}).</p>`;
}

function reviewDialog(r, offerSign) {
  const title = `${titleOf(r.intent?.type)}${nameTag(r.intent)}`;
  showDialog(`
    <header class="dlg__head"><h2 class="dlg__title">${esc(title)}</h2><span class="dh-badge dlg__net">${esc(platform.label ?? '')}</span>${r.status === 'executed' ? '<span class="dh-badge dh-badge--good">already done</span>' : r.ok ? '<span class="dh-badge dh-badge--info">matches the proposal</span>' : '<span class="dh-badge dh-badge--bad">do not sign</span>'}</header>
    <p class="dlg__lede">Proposed by ${esc(r.proposer)}${r.proposal?.note ? `, with the note "${esc(r.proposal.note)}"` : ''}.</p>
    ${r.ok ? '<p class="checked-line"><span class="dh-badge dh-badge--info">checked</span> Your page rebuilt this transaction and it matches the proposal; details below.</p>' : ''}
    ${r.attention?.length ? `<div class="dh-notice dh-notice--warn"><p><strong>This puts keys under a group's control.</strong> Check who holds them:</p><pre>${esc(r.attention.join('\n'))}</pre></div>` : ''}
    ${r.contractGroups?.length ? `<div class="dh-notice dh-notice--warn"><p><strong>This contract create changes contract groups.</strong> A contract's groups are fixed when it is created. Check each one:</p><ul>${r.contractGroups.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>` : ''}
    ${r.warnings.length || r.notes?.length ? `<div class="dh-notice dh-notice--info"><ul>${[...(r.notes ?? []), ...r.warnings].map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>` : ''}
    ${offerSign && r.ok && r.intent?.recipientId ? sentBefore(r) : ''}
    ${offerSign && r.ok && typeof r.intent?.amount === 'string' ? `<div class="confirm"><p>Before you sign, check with another member, not only ${esc(r.proposer)}, that the group agreed to send <strong>${esc(dashOfCredits(r.intent.amount))} ${esc(platform.unit ?? unit(identity()?.network))}</strong>${share(r.intent.amount, r.intent.identityId)} to:</p><p class="recipient"><code>${esc(chunked(r.intent.recipientId ?? r.intent.outputAddress))}</code></p></div>` : ''}
    ${facts(r.intent, { full: true, derived: r.proposal?.derived }) || `<ul class="proposal__summary">${r.summary.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`}
    ${r.intent?.type === 'dpns-name' ? `<ul class="proposal__summary">${r.summary.slice(1).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
    ${r.ok ? `<div class="checks"><p><strong>What your page checked</strong></p><ul>
      <li>It rebuilt the transaction from the proposal above, and the bytes to sign are exactly those.</li>
      <li>The signing key is the group's own key, with the level Platform requires for this.</li>
      <li>On Platform, that key is enabled on the identity and the nonce is current.</li>
    </ul></div>` : ''}
    ${r.intent?.type === 'contract-create' && r.signableSha256 ? `<p class="note">SHA-256 of the bytes your share signs: <code class="wrap">${esc(r.signableSha256)}</code>. A contract plan's <code>expected.signableSha256</code> should be the same.</p>` : ''}
    ${r.problems.length ? `<div class="dh-notice dh-notice--error"><p><strong>Why not to sign</strong></p><ul>${r.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>` : ''}
    <details class="dh-disclosure"><summary><span>The exact transaction your share signs (${esc(r.decoded?.action ?? 'decoded')})</span></summary><pre>${esc(JSON.stringify(r.decoded?.json, null, 2))}</pre></details>
    <details class="dh-disclosure"><summary><span>The proposal as written</span></summary><pre>${esc(JSON.stringify(r.intent, null, 2))}</pre></details>
    ${offerSign && r.ok && isMainnet(r.proposal?.network) ? mainnetGate(typeof r.intent?.amount === 'string' ? `Your signature lets the group send ${esc(dashOfCredits(r.intent.amount))} DASH to <code>${esc(r.intent.recipientId ?? r.intent.outputAddress ?? '')}</code>.` : r.intent?.type === 'identity-create' ? 'Your signature lets the funder create the group\'s identity on Mainnet from their asset lock.' : r.intent?.contestFund !== undefined ? `Your signature lets the group enter the contest for <strong>${esc(r.intent.label)}.dash</strong> and pay up to ${esc(dashOfCredits(r.intent.contestFund))} DASH into it.` : 'Your signature authorises this change to the group\'s Mainnet identity.', expectOf(r.intent)) : ''}
    ${offerSign && r.ok ? `<form class="reject" id="form-reject" data-form="reject" data-id="${esc(r.id)}" hidden><div class="dh-field"><label class="dh-field__label" for="reject-reason">Why are you rejecting it?</label><input class="dh-input" id="reject-reason" name="reason" required></div><div class="dh-actions"><button class="dh-btn dh-btn--destructive">Reject proposal</button></div></form>` : ''}
    <div class="dh-actions dh-actions--end dlg__foot">
      ${offerSign ? '<button class="dh-btn dh-btn--quiet" data-action="show-reject">Reject…</button>' : ''}
      <button class="dh-btn" data-action="close">${offerSign && r.ok ? 'Not now' : 'Close'}</button>
      ${offerSign && r.ok ? `<button class="dh-btn dh-btn--primary" data-action="sign" data-id="${esc(r.id)}" data-network="${esc(r.proposal?.network ?? '')}" data-expect="${esc(expectOf(r.intent))}" data-ack="${r.attention?.length ? 1 : 0}" data-groups="${r.contractGroups?.length ? 1 : 0}">Sign with my share</button>` : ''}
    </div>`);
}

/* ---------------------------------------------------------------- events */

const lockHelp = (net) => net !== 'local'
  ? 'InstantSend can confirm the lock in seconds. If the proof is unavailable, we’ll wait for a ChainLock. Keep this page open.'
  : 'Keep this page open while the network confirms the lock.';
const LOCK_WAIT = 'Locking funds and checking for confirmation. Keep this page open.';
const fund = (body) => act('Lock and propose the identity', () => api('POST', '/api/identity/create', body), { pending: LOCK_WAIT, done: 'Identity proposed. The others can sign it now.' });
const topUp = (body) => act('Add funds', async () => {
  topUpError = null;
  let r;
  try {
    r = await api('POST', '/api/identity/topup', body);
  } catch (e) {
    topUpError = { identityId: body.identityId, message: e.message };
    throw new Error('the details stay on this page until you dismiss them');
  }
  topping = false;
  idInfo = null;
  funding = null;
  return r;
}, { pending: LOCK_WAIT, done: 'Funds added to the identity' });
const broadcast = (id, mainnet = false) => act('Broadcast', async () => {
  const r = await api('POST', '/api/execute', { id, confirmMainnet: mainnet });
  if (r.replacement) await refresh();
  if (!r.ok && r.unknown) throw Object.assign(new Error('Outcome unknown. Do not propose it again; see the proposal for what to do.'), { quiet: true });
  if (!r.ok) throw new Error(r.error);
  if (idInfo) idInfo.readAt = 0;
  if (r.next && !r.next.ok) throw Object.assign(new Error(r.next.unknown ? 'Step 1 is on Platform. The outcome of step 2 is unknown; see that proposal for what to do.' : `Step 1 is on Platform, but step 2 was not sent: ${r.next.error}`), { quiet: true });
  return r;
}, { pending: 'Combining the signatures and sending the transaction to Platform, then checking it arrived. This can take a few minutes…', done: 'Done on Platform' });

const enteredGroup = () => { verifiedGroup = null; view = null; picking = false; funding = null; newCeremony = false; topping = false; topUpError = null; platform.invite = null; platform.inviteLabel = null; };

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function labelFromInvite(text) {
  const m = String(text).match(/[#&]name=([^&]+)/);
  try { return m ? decodeURIComponent(m[1]).slice(0, 80) : undefined; } catch { return undefined; }
}

function roomFromInvite(text) {
  const t = String(text).trim();
  const m = t.match(/[#&?]room=([A-Za-z0-9_-]{8,64})/);
  return m ? m[1] : t;
}

async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    say(`${what} copied`, 'good');
  } catch {
    showDialog(`<header class="dlg__head"><h2 class="dlg__title">${esc(what)}</h2></header><p><code class="wrap">${esc(text)}</code></p><div class="dh-actions dh-actions--end"><button class="dh-btn" data-action="close">Close</button></div>`);
  }
}

async function importFile(file) {
  if (!file) return;
  await act('Import group bundle', async () => api('POST', '/api/room/import', JSON.parse(await file.text())));
}

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const f = formData(form);
  switch (form.dataset.form) {
    case 'create':
      act('Start group', () => api('POST', '/api/room/create', { label: f.label, name: f.name, relay: f.relay || undefined }), { done: 'Group started. Invite the others.' }).then(enteredGroup);
      break;
    case 'join':
      act('Join group', () => api('POST', '/api/room/join', { room: roomFromInvite(f.room), name: f.name, relay: f.relay || undefined, label: platform.inviteLabel ?? labelFromInvite(f.room) }), { done: 'Joined the group' }).then(enteredGroup);
      break;
    case 'ceremony': {
      const chosen = [...form.querySelectorAll('input[name=member]:checked')].map((x) => x.value);
      let keys;
      try {
        keys = f.keys?.trim() ? JSON.parse(f.keys) : undefined;
      } catch {
        say('The key layout is not valid JSON', 'bad');
        return;
      }
      act('Propose the key ceremony', () => api('POST', '/api/ceremony/propose', { network: f.network ?? platform.networks[0], threshold: f.threshold, label: f.label, members: chosen, keys }), { done: 'Key ceremony proposed. Accept it below.' }).then((out) => { if (out) newCeremony = false; });
      break;
    }
    case 'accept':
      if (!f.fp || f.fp !== verifiedGroup) return;
      verifiedGroup = null;
      act('Accept', () => api('POST', '/api/ceremony/advance', { cid: form.dataset.cid, accept: true }), { done: 'Accepted. Your part now runs by itself.' }).then(advanceCeremonies);
      break;
    case 'identity': {
      const amount = Number(String(f.amount).replace(',', '.'));
      if (!(amount > 0)) { say('Enter how much to lock', 'bad'); return; }
      const c = ceremony();
      const body = { cid: c.cid, duffs: Math.round(amount * DUFFS_PER_DASH), newLock: f.newLock === 'on' };
      if (isMainnet(c.network)) {
        const expect = dashOfDuffs(body.duffs).replace(/,/g, '');
        showDialog(`<header class="dlg__head"><h2 class="dlg__title">Lock ${esc(expect)} DASH on Mainnet</h2></header>
          <p class="dlg__lede">Your page builds an asset lock from your funding address, sends it, and proposes the identity. Once enough members sign and you create it, the locked DASH becomes the identity's balance, less a creation cost of about 0.001 DASH. Until then the lock is held for creating or topping up an identity, and only your seed phrase can use it.</p>
          ${mainnetGate(`This spends ${esc(expect)} DASH from your address, plus a small network fee.${body.newLock ? '' : ' If an earlier unused lock of yours is found, that lock is used instead, at its own amount, and nothing new is spent.'}`, expect)}
          <div class="dh-actions dh-actions--end dlg__foot"><button class="dh-btn" data-action="close">Not now</button><button class="dh-btn dh-btn--destructive" data-action="fund-confirmed" data-network="${esc(c.network)}" data-cid="${esc(c.cid)}" data-duffs="${body.duffs}" data-newlock="${body.newLock ? 1 : 0}" data-expect="${esc(expect)}">Lock real DASH</button></div>`);
        return;
      }
      fund(body);
      break;
    }
    case 'propose': {
      const args = { identityId: identity()?.identityId, note: f.note, signer: f[`signer-${kind}`] || KINDS[kind].slot };
      try {
        if (kind === 'contract-create' || kind === 'contract-update') {
          const c = JSON.parse(f.contract);
          if (kind === 'contract-create' && c?.type === 'contract-create' && c.expected) args.plan = c;
          else args.contract = c.documentSchemas ? c : { documentSchemas: c };
        }
        if (kind === 'contract-update' || kind === 'document') args.contractId = f.contractId;
        if (kind === 'document') Object.assign(args, { documentType: f.documentType, action: f.action, documentId: f.documentId || undefined, properties: f.properties ? JSON.parse(f.properties) : undefined });
      } catch {
        say('That JSON is not valid', 'bad');
        return;
      }
      try {
        if (kind === 'contract-create') Object.assign(args, groupArgs(f, Boolean(args.plan)));
        if (kind === 'dpns-name') args.label = f.label.trim();
        if (kind === 'credit-transfer') Object.assign(args, { recipientId: f.recipientId.trim(), amount: creditsOf(f.amount) });
        if (kind === 'credit-withdrawal') Object.assign(args, { toAddress: f.toAddress.trim(), amount: creditsOf(f.amount) });
      } catch (err) {
        say(err.message, 'bad');
        return;
      }
      if (kind === 'identity-update') Object.assign(args, { addKeys: f.addKeys.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const [cid, slot] = x.split('/'); return { cid, slot }; }), disableKeyIds: f.disableKeyIds.split(',').map((x) => x.trim()).filter(Boolean).map(Number) });
      act('Propose', () => api('POST', '/api/propose', { kind, args }), { pending: kind === 'dpns-name' ? 'Checking the name on Platform and proposing it…' : undefined, done: kind === 'dpns-name' ? 'Proposed. Sign every step of the name; see the proposals.' : 'Proposed. The others see it now.' }).then((out) => { if (out) { view = 'proposals'; nameCheck = null; } });
      break;
    }
    case 'topup': {
      const amount = Number(String(f.amount).replace(',', '.'));
      if (!(amount >= 0.001)) { say('Enter at least 0.001', 'bad'); return; }
      const duffs = Math.round(amount * DUFFS_PER_DASH);
      const network = identity()?.network;
      if (isMainnet(network)) {
        const expect = dashOfDuffs(duffs).replace(/,/g, '');
        const found = await api('GET', '/api/topup-lock', { network, duffs }).catch(() => null);
        const reuse = found?.sent ? found : null;
        showDialog(`<header class="dlg__head"><h2 class="dlg__title">Add ${esc(expect)} DASH on Mainnet</h2></header>
          <p class="dlg__lede">${reuse ? `Your page retries your earlier asset lock <code>${esc(short(reuse.txid, 16))}</code> of the same amount, which is not marked as used yet, and adds it` : 'Your page builds an asset lock from your funding address, sends it, and adds it'} to the group's identity <code>${esc(form.dataset.id)}</code>. Nobody else needs to sign.</p>
          ${mainnetGate(reuse ? `This adds ${esc(expect)} DASH that is already locked. Nothing new is spent from your address.` : `This spends ${esc(expect)} DASH from your address, plus a small network fee.`, expect)}
          <div class="dh-actions dh-actions--end dlg__foot"><button class="dh-btn" data-action="close">Not now</button><button class="dh-btn dh-btn--destructive" data-action="topup-confirmed" data-network="${esc(network)}" data-id="${esc(form.dataset.id)}" data-duffs="${duffs}"${reuse ? ` data-reuse="${esc(reuse.txid)}"` : ''} data-expect="${esc(expect)}">${reuse ? 'Add real DASH' : 'Lock real DASH'}</button></div>`);
        return;
      }
      topUp({ identityId: form.dataset.id, duffs });
      break;
    }
    case 'reject':
      dialog.close();
      act('Reject', () => api('POST', '/api/reject', { id: form.dataset.id, reason: f.reason }));
      break;
    default:
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'import' || e.target.id === 'import-start') importFile(e.target.files[0]);
  if (e.target.dataset?.action === 'verify') {
    verifiedGroup = e.target.checked ? e.target.value : null;
    mismatched.delete(e.target.value);
    lastHtml = '';
    render();
  }
});

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-action]');
  if (!b || b.tagName === 'INPUT') return;
  const a = b.dataset.action;
  const menu = $('#more-menu');
  if (menu?.open && b.closest('#more-menu') && a !== undefined) menu.open = false;
  switch (a) {
    case 'view': toast.hidden = true; view = b.dataset.view; if (view === 'identity' && !funding) loadFunding(); render(); window.scrollTo({ top: 0 }); break;
    case 'copy-invite': copy(inviteText(), 'Invite link'); break;
    case 'copy-room': copy(state.room, 'Group id'); break;
    case 'mismatch': mismatched.add(b.dataset.key); verifiedGroup = null; render(); break;
    case 'remind': copy(b.dataset.text, 'Reminder'); break;
    case 'claim-fund': act('Tell the group', () => api('POST', '/api/fund/claim', { cid: b.dataset.cid }), { done: 'The others now see that you are paying.' }); break;
    case 'skip-check':
      if (confirm('Continue without checking fingerprints? If one is wrong, someone else may be holding a share of the group key. You will still be asked to confirm the group fingerprint before you accept the key ceremony.')) { view = 'keys'; render(); }
      break;
    case 'copy': copy(b.dataset.text, 'Copied text'); break;
    case 'sync': act('Check for updates', () => api('POST', '/api/sync'), { done: 'Up to date' }); break;
    case 'export': act('Export group bundle', async () => {
      const bundle = await api('GET', '/api/room/export');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 1)], { type: 'application/json' }));
      link.download = `group-${bundle.room}.json`;
      link.click();
    }); break;
    case 'leave': picking = true; view = null; render(); break;
    case 'open-room': act('Open group', () => api('POST', '/api/room/select', { room: b.dataset.room })).then(() => { picking = false; funding = null; view = null; render(); }); break;
    case 'funding': loadFunding(); break;
    case 'netcheck': act('Network check', async () => {
      netStatus = await api('GET', '/api/network', { network: platform.network });
      funding = await api('GET', '/api/funding', { network: platform.network });
    }, { pending: `Connecting to ${platform.label} Platform…`, done: `${platform.label} is reachable` }); break;
    case 'new-proposal': view = 'new'; picked = true; render(); break;
    case 'new-ceremony': newCeremony = true; render(); window.scrollTo({ top: 0 }); break;
    case 'cancel-ceremony': newCeremony = false; render(); break;
    case 'show-topup': topping = true; if (!funding) loadFunding(); render(); break;
    case 'cancel-topup': topping = false; render(); break;
    case 'dismiss-topup-error': topUpError = null; render(); break;
    case 'topup-confirmed':
      if (!gatePassed(b.dataset.expect, b.dataset.network)) break;
      dialog.close();
      topUp({ identityId: b.dataset.id, duffs: Number(b.dataset.duffs), confirmMainnet: true, ...(b.dataset.reuse ? { reuseTxid: b.dataset.reuse } : {}) });
      break;
    case 'rotate': {
      const c = ceremonies().find((x) => x.cid === b.dataset.cid);
      kind = 'identity-update';
      picked = true;
      view = 'new';
      render();
      const add = $('#np-addKeys');
      const on = new Set(Object.values(identity()?.keys ?? {}).map((k) => k.publicKey));
      if (add && c) add.value = Object.entries(c.keys ?? {}).filter(([, k]) => !on.has(k.groupPublicKey)).map(([slot]) => `${c.cid}/${slot}`).join(', ');
      const off = $('#np-disableKeyIds');
      if (off && c) off.value = oldKeys(c, identity()).map((k) => k.keyId).join(', ');
      window.scrollTo({ top: 0 });
      break;
    }
    case 'cancel-new': view = 'proposals'; render(); break;
    case 'check-name': {
      const label = $('#np-label')?.value.trim() ?? '';
      if (!label) { say('Enter a name first', 'bad'); break; }
      act('Check the name', async () => {
        nameCheck = null;
        nameCheck = await api('GET', '/api/name', { identityId: identity()?.identityId, label }).then((result) => ({ result }), (e) => ({ error: e.message }));
      }, { pending: 'Checking the name on Platform…', done: 'Checked' });
      break;
    }
    case 'kind': kind = b.dataset.kind; picked = true; nameCheck = null; render(); $('#form-propose input:not([type=hidden])')?.focus(); break;
    case 'change-kind': picked = false; render(); break;
    case 'read-identity': act('Read from Platform', async () => {
      const r = await api('GET', '/api/identity', { identityId: b.dataset.id });
      showDialog(`<header class="dlg__head"><h2 class="dlg__title">On Platform now</h2><span class="dh-badge dh-badge--good">proved read</span></header>
        <dl class="dh-kv dh-kv--ruled"><dt>Balance</dt><dd>${esc(dashOfCredits(r.balance))} ${unit(r.network)} <span class="muted">(${esc(BigInt(r.balance ?? 0).toLocaleString('en-US'))} credits)</span></dd><dt>Revision</dt><dd>${esc(r.revision)}</dd></dl>
        <table class="dh-table dh-table--compact"><thead><tr><th>Key</th><th>Matches the group key</th><th>Status</th></tr></thead><tbody>${r.keys.map((k) => `<tr><td>${esc(SLOT_NAMES[k.slot] ?? k.slot ?? '')} #${Number(k.id)}</td><td>${k.matchesGroupKey ? 'yes' : '<strong>no</strong>'}</td><td>${k.disabledAt ? 'disabled' : 'enabled'}</td></tr>`).join('')}</tbody></table>
        <div class="dh-actions dh-actions--end"><button class="dh-btn" data-action="close">Close</button></div>`);
    }, { done: 'Read from Platform' }); break;
    case 'review': act('Review', async () => reviewDialog(await api('GET', '/api/review', { id: b.dataset.id }), b.dataset.sign === '1'), { pending: 'Rebuilding the transaction and checking it against Platform…', done: 'Review ready' }); break;
    case 'show-reject': { const f = $('#form-reject'); if (f) { f.hidden = false; $('#reject-reason').focus(); } break; }
    case 'sign':
      if (!gatePassed(b.dataset.expect, b.dataset.network)) break;
      dialog.close();
      act('Sign', () => api('POST', '/api/approve', { id: b.dataset.id, acknowledgeKeys: b.dataset.ack === '1', acknowledgeGroups: b.dataset.groups === '1', confirmMainnet: isMainnet(b.dataset.network) }), { done: 'Signed with your share' });
      break;
    case 'execute': {
      const p = proposals().find((x) => x.id === b.dataset.id);
      if (!isMainnet(p?.network)) { broadcast(b.dataset.id); break; }
      const expect = expectOf(p?.intent);
      showDialog(`<header class="dlg__head"><h2 class="dlg__title">${p?.intent?.type === 'identity-create' ? 'Create the identity on Mainnet' : 'Send on Mainnet'}</h2></header>
        ${facts(p?.intent, { full: true })}
        ${mainnetGate(typeof p?.intent?.amount === 'string' ? `This sends ${esc(expect)} DASH to <code>${esc(p.intent.recipientId ?? p.intent.outputAddress ?? '')}</code>.` : p?.intent?.type === 'identity-create' ? 'This creates the group\'s identity on Mainnet and uses up your asset lock.' : p?.intent?.step === 'preorder' ? `This broadcasts the preorder of <strong>${esc(p.intent.label)}.dash</strong> on Mainnet, and then step 2${otherStep(p)?.intent?.contestFund !== undefined ? `, which enters the contest for the name and pays up to ${esc(dashOfCredits(otherStep(p).intent.contestFund))} DASH into it` : ', which registers the name'}.` : 'This broadcasts the signed change on Mainnet.', expect)}
        <div class="dh-actions dh-actions--end dlg__foot"><button class="dh-btn" data-action="close">Not now</button><button class="dh-btn dh-btn--destructive" data-action="execute-confirmed" data-network="${esc(p?.network ?? '')}" data-id="${esc(b.dataset.id)}" data-expect="${esc(expect)}">Send on Mainnet</button></div>`);
      break;
    }
    case 'execute-confirmed':
      if (!gatePassed(b.dataset.expect, b.dataset.network)) break;
      dialog.close();
      broadcast(b.dataset.id, isMainnet(b.dataset.network));
      break;
    case 'fund-confirmed':
      if (!gatePassed(b.dataset.expect, b.dataset.network)) break;
      dialog.close();
      fund({ cid: b.dataset.cid, duffs: Number(b.dataset.duffs), newLock: b.dataset.newlock === '1', confirmMainnet: true });
      break;
    default:
  }
});

document.addEventListener('click', (e) => {
  const menu = $('#more-menu');
  if (menu?.open && !menu.contains(e.target)) menu.open = false;
});

/* ---------------------------------------------------------------- data */

async function loadIdentity() {
  idLoading = true;
  try {
    idInfo = { ...(await api('GET', '/api/identity', { identityId: identity().identityId })), readAt: Date.now() };
  } catch { /* shown as still loading; the next refresh retries */ }
  idLoading = false;
  lastHtml = '';
  render();
}

async function loadFunding() {
  const c = ceremony();
  if (!c) return;
  const room = state.room;
  try {
    const f = await api('GET', '/api/funding', { network: platform.hosted ? platform.network : identity()?.network ?? c.network });
    if (state.room !== room) return;
    funding = f;
  } catch (e) {
    say(`Could not read your balance: ${e.message}`, 'bad');
  }
  lastHtml = '';
  render();
}

let advancing = false;
async function advanceCeremonies() {
  if (advancing) return;
  advancing = true;
  try {
    for (const c of ceremonies()) {
      const me = c.participants.find((p) => p.index === c.myIndex);
      if (me?.accepted && !['complete', 'failed'].includes(c.status)) await api('POST', '/api/ceremony/advance', { cid: c.cid });
    }
  } catch (e) {
    say(`Key ceremony: ${e.message}`, 'bad');
  } finally {
    advancing = false;
  }
}

async function refresh() {
  try {
    state = await api('GET', '/api/status');
  } catch (e) {
    say(e.message, 'bad');
    return;
  }
  if (!state.room) view = null;
  const step = state.room ? (view === 'new' ? 'proposals' : view ?? currentStep(stepStatus())) : null;
  if (step === 'identity' && !funding && ceremony()?.status === 'complete' && !identity()) loadFunding();
  if ((step === 'identity' || step === 'proposals') && identity() && (idInfo?.identityId !== identity().identityId || Date.now() - idInfo.readAt > 60000) && !idLoading) loadIdentity();
  try {
    render();
  } catch (e) {
    say(`Could not show this group: ${e.message}`, 'bad');
  }
}

const active = () => ceremonies().some((c) => c.myIndex && !['complete', 'failed'].includes(c.status));
async function tick() {
  try {
    if (!busy && !dialog.open && state?.room) {
      try {
        await api('POST', '/api/sync');
        await advanceCeremonies();
      } catch { /* the next tick retries */ }
      await refresh();
    }
  } finally {
    setTimeout(tick, active() ? 3000 : 8000);
  }
}

await refresh();
setTimeout(tick, 3000);
