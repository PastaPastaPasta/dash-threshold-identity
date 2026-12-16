// Drives every hosted-page flow with four browser profiles (desktop light and dark, phone dark and light)
// on one network: group, 3-of-4 key ceremony, funding, identity creation, top-up, transfer, withdrawal,
// contract and document, rejection, a stale (replaced) proposal, key rotation, bad input and reloads.
// Needs `npm i --no-save playwright`.
//   BASE       page URL, default https://multisig.dashhq.org/
//   NETWORK    testnet (default), local or devnet-<name>
//   SEEDS      directory with <name>.txt seed phrases (the first member funds the identity)
//   RECIPIENT  an identity on this network that receives a small transfer
//   WITHDRAW   a Core address on this network for the withdrawal (default: the funder's funding address)
//   ROOM       reuse an existing group instead of starting one (skips the setup flows already done)
//   FLOWS      comma-separated subset of flow names to run
//   OUT        output directory for screenshots, the log and results.json
//   BROWSER    chromium (default), webkit or firefox
import fs from 'node:fs';
import { harness } from './lib.mjs';

const NETWORK = process.env.NETWORK ?? 'testnet';
if (NETWORK === 'mainnet') throw new Error('these flows spend; use scripts/e2e/mainnet.mjs for Mainnet')
const OUT = process.env.OUT ?? `e2e-out/${NETWORK}`;
const RECIPIENT = process.env.RECIPIENT;
if (!RECIPIENT) throw new Error('set RECIPIENT to an identity id on this network');
const h = harness({ base: process.env.BASE ?? 'https://multisig.dashhq.org/', network: NETWORK, out: OUT, seeds: process.env.SEEDS ?? 'seeds' });
const { log, until, idle, shot, view, checkAll, unlock, card, propose, sign, reject, execute, step, noBadToast, badToast, toast } = h;
const only = process.env.FLOWS ? new Set(process.env.FLOWS.split(',')) : null;
const run = (name, fn) => (only && !only.has(name) ? Promise.resolve(null) : step(name, fn));
const stamp = Date.now().toString(36);
const LOCK_WAIT = 25 * 60 * 1000;
const tag = (what) => `${what} ${stamp}`;

const [a, b, c, d] = [
  await h.member('ana', 'desktop-light'),
  await h.member('ben', 'desktop-dark'),
  await h.member('cho', 'phone-dark'),
  await h.member('dee', 'phone-light'),
];
const all = [a, b, c, d];
let room = process.env.ROOM ?? null;
let identityId = null;
let contractId = null;
let documentId = null;

const proposalsDone = (m, t) => until(m.page, (x) => [...document.querySelectorAll('details.done-row')].some((r) => r.textContent.includes(x.split(' ')[0]) && r.querySelector('article')?.textContent.includes(x)), t, 180000);
async function balance(m) {
  await view(m, 'identity');
  await until(m.page, () => /proved/.test(document.querySelector('.stage .dh-kv')?.textContent ?? ''), null, 120000);
  return m.page.evaluate(() => document.querySelector('.stage .dh-kv dd')?.textContent.trim());
}

await run('landing', async () => {
  await a.page.goto(h.url());
  const files = [await shot(a, 'landing')];
  await c.page.goto(h.url());
  files.push(await shot(c, 'landing'));
  return files;
});

if (!room) {
  await run('group', async () => {
    await unlock(a);
    await a.page.fill('#create-label', `QA ${NETWORK} ${stamp}`);
    await a.page.fill('#create-name', a.name);
    await a.page.click('#form-create-room button');
    await a.page.waitForSelector('.groupid code');
    room = (await a.page.textContent('.groupid code')).trim();
    log('room', room);
    const files = [await shot(a, 'group-alone')];
    for (const m of [b, c, d]) await unlock(m, room);
    await until(a.page, () => document.querySelectorAll('.person').length === 4, null, 60000);
    for (const m of all) { await view(m, 'members'); await checkAll(m.page, '[data-action=verify]:not(:checked)'); }
    files.push(await shot(a, 'members'), await shot(c, 'members'));
    return files;
  });

  await run('ceremony-3-of-4', async () => {
    await view(a, 'keys');
    await a.page.fill('#ceremony-threshold', '3');
    await a.page.click('#form-ceremony button.dh-btn--primary');
    await idle(a);
    await noBadToast(a, 'propose ceremony');
    for (const m of all) {
      await view(m, 'keys');
      await m.page.waitForSelector('#form-accept', { timeout: 60000 });
      await checkAll(m.page, '#form-accept input[name=fp]:not(:checked)');
      if (m === d) await shot(m, 'ceremony-accept');
      await m.page.click('#form-accept button[type=submit]');
      await idle(m);
      await noBadToast(m, 'accept');
    }
    for (const m of all) await until(m.page, () => /keys are ready/.test(document.querySelector('.step__title')?.textContent ?? ''), null, 240000);
    return [await shot(b, 'keys-ready'), await shot(c, 'keys-ready')];
  });
} else {
  for (const m of all) await unlock(m, room);
}

await run('fund-and-create-identity', async () => {
  await view(a, 'identity');
  if (!/The group's identity/.test(await a.page.textContent('.step__title'))) {
    if (await a.page.locator('[data-action=claim-fund]').count()) { await a.page.click('[data-action=claim-fund]'); await idle(a); }
    await until(a.page, () => /Balance/.test(document.querySelector('.stage')?.textContent ?? ''), null, 60000);
    const files = [await shot(a, 'fund')];
    await view(b, 'identity');
    files.push(await shot(b, 'fund-other-member'));
    if (await a.page.locator('#fund-amount').count()) {
      await a.page.fill('#fund-amount', '0.6');
      await a.page.click('#form-identity-create button.dh-btn--primary');
      await idle(a, LOCK_WAIT);
      await noBadToast(a, 'fund');
    }
    for (const [i, m] of [b, c, d].entries()) {
      await sign(m, 'Create the identity', { where: 'identity', shotLabel: i === 1 ? 'review-identity' : undefined });
      if (await m.page.locator('.proposal--ready, .proposal--executed').count()) break;
    }
    await view(a, 'identity');
    await a.page.locator('[data-action=execute]').click({ timeout: 120000 });
    await idle(a);
    await noBadToast(a, 'create identity');
  }
  await until(a.page, () => /The group's identity/.test(document.querySelector('.step__title')?.textContent ?? ''), null, 180000);
  identityId = (await a.page.textContent('.stage .dh-kv dd code')).trim();
  log('identity', identityId, await balance(a));
  return [await shot(a, 'identity'), await shot(d, 'identity')];
});

await run('top-up', async () => {
  const before = await balance(b);
  await b.page.click('[data-action=show-topup]');
  await b.page.fill('#topup-amount', '0.2');
  const files = [await shot(b, 'topup-form')];
  await b.page.click('#form-topup button.dh-btn--primary');
  await idle(b, LOCK_WAIT);
  await noBadToast(b, 'top up');
  const after = await balance(b);
  log('top-up', before, '->', after);
  if (before === after) throw new Error(`balance did not change: ${after}`);
  files.push(await shot(b, 'topup-done'));
  return files;
});

await run('transfer', async () => {
  const t = tag('transfer');
  await propose(b, 'credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '0.001' }, t);
  await sign(c, t, { shotLabel: 'review-transfer' });
  await sign(d, t);
  await sign(a, t, { shotLabel: 'review-transfer' });
  await execute(c, t);
  await noBadToast(c, 'broadcast transfer');
  await proposalsDone(c, t);
  return [await shot(c, 'transfer-done'), await shot(a, 'transfer-done')];
});

await run('withdraw', async () => {
  const t = tag('withdraw');
  const to = process.env.WITHDRAW ?? (await (async () => { await view(a, 'members'); await a.page.click('#netcheck summary'); await a.page.click('[data-action=netcheck]'); await idle(a); return a.page.textContent('#netcheck code'); })());
  await propose(a, 'credit-withdrawal', { '#np-toAddress': to.trim(), '#np-amount': '0.01' }, t);
  await sign(b, t, { shotLabel: 'review-withdraw' });
  await sign(c, t);
  await sign(d, t);
  await execute(d, t);
  await noBadToast(d, 'broadcast withdrawal');
  await proposalsDone(d, t);
  return [await shot(d, 'withdraw-done')];
});

await run('contract-and-document', async () => {
  const t = tag('contract');
  await propose(c, 'contract-create', { '#np-contract': fs.readFileSync(new URL('../../examples/notes-v1.json', import.meta.url), 'utf8') }, t);
  for (const m of [a, b, d]) await sign(m, t);
  await execute(a, t);
  await noBadToast(a, 'broadcast contract');
  await proposalsDone(a, t);
  contractId = await a.page.evaluate((x) => [...document.querySelectorAll('article.proposal')].find((el) => el.textContent.includes(x))?.querySelector('[data-derived=contractId]')?.textContent.trim(), t);
  if (!contractId) throw new Error('the page does not show the new contract id');
  log('contract', contractId);
  const td = tag('note');
  await propose(d, 'document', { '#np-contractId': contractId, '#np-documentType': 'note', '#np-properties': JSON.stringify({ message: `hello from ${stamp}` }) }, td);
  for (const m of [a, b, c]) await sign(m, td);
  await execute(b, td);
  await noBadToast(b, 'broadcast document');
  await proposalsDone(b, td);
  documentId = await b.page.evaluate((x) => [...document.querySelectorAll('article.proposal')].find((el) => el.textContent.includes(x))?.querySelector('[data-derived=documentId]')?.textContent.trim(), td);
  log('document', documentId);
  return [await shot(a, 'contract-done'), await shot(b, 'document-done')];
});

await run('reject', async () => {
  const t = tag('reject me');
  await propose(a, 'credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '0.002' }, t);
  await reject(b, t, 'we did not agree to this');
  await reject(c, t, 'no');
  await view(a, 'proposals');
  await until(a.page, (x) => [...document.querySelectorAll('article.proposal')].some((el) => el.textContent.includes(x) && /rejected/i.test(el.querySelector('.dh-badge')?.textContent ?? '')), t, 60000);
  await view(d, 'proposals');
  await until(d.page, (x) => [...document.querySelectorAll('article.proposal')].some((el) => el.textContent.includes(x) && /rejected/i.test(el.querySelector('.dh-badge')?.textContent ?? '') && !el.querySelector('[data-action=review][data-sign="1"]')), t, 60000);
  return [await shot(a, 'rejected'), await shot(d, 'rejected')];
});

await run('stale-nonce', async () => {
  const t1 = tag('first');
  const t2 = tag('second');
  await propose(a, 'credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '0.001' }, t1);
  await propose(b, 'credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '0.001' }, t2);
  for (const m of [b, c, d]) await sign(m, t1);
  for (const m of [a, c, d]) await sign(m, t2);
  await execute(a, t1);
  await noBadToast(a, 'broadcast first');
  await proposalsDone(a, t1);
  await view(b, 'proposals');
  await until(b.page, (x) => [...document.querySelectorAll('details.done-row')].some((r) => r.textContent.includes('replaced') && r.querySelector('article')?.textContent.includes(x)), t2, 60000);
  if (await card(b, t2).locator('[data-action=execute]').count()) throw new Error('a replaced proposal can still be broadcast');
  return [await shot(b, 'stale')];
});

await run('key-rotation', async () => {
  await view(a, 'keys');
  await a.page.click('[data-action=new-ceremony]');
  await a.page.fill('#ceremony-threshold', '3');
  await a.page.click('#form-ceremony button.dh-btn--primary');
  await idle(a);
  await noBadToast(a, 'propose rotation ceremony');
  for (const m of all) {
    await view(m, 'keys');
    await m.page.waitForSelector('#form-accept', { timeout: 60000 });
    await checkAll(m.page, '#form-accept input[name=fp]:not(:checked)');
    await m.page.click('#form-accept button[type=submit]');
    await idle(m);
  }
  await until(a.page, () => document.querySelectorAll('.ceremony-later').length === 0 && /keys are ready/.test(document.querySelector('.step__title')?.textContent ?? ''), null, 240000);
  const cid = await a.page.evaluate(() => [...document.querySelectorAll('[data-cid-done]')].at(-1)?.dataset.cidDone);
  if (!cid) throw new Error('the new ceremony id is not shown');
  const t = tag('rotate');
  await expectRefused(a, 'identity-update', { '#np-addKeys': `${cid.slice(0, 8)}/master`, '#np-disableKeyIds': '2' }, /master key only while disabling/, tag('bad rotate'));
  await view(a, 'keys');
  await a.page.click('[data-action=rotate]');
  const prefill = { add: await a.page.inputValue('#np-addKeys'), off: await a.page.inputValue('#np-disableKeyIds') };
  if (prefill.add !== ['master', 'critical', 'high', 'transfer'].map((slot) => `${cid}/${slot}`).join(', ') || prefill.off !== '0, 1, 2, 3') throw new Error(`rotation prefill is ${JSON.stringify(prefill)}`);
  await a.page.fill('#np-note', t);
  await a.page.click('#form-propose button.dh-btn--primary');
  await idle(a);
  await noBadToast(a, 'propose rotation');
  for (const m of [b, c, d]) await sign(m, t, { shotLabel: m === c ? 'review-rotation' : undefined });
  await execute(b, t);
  await noBadToast(b, 'broadcast rotation');
  await proposalsDone(b, t);
  await view(a, 'identity');
  await a.page.click('#id-keys summary');
  await until(a.page, () => document.querySelectorAll('#id-keys tr.is-off').length === 4 && document.querySelectorAll('#id-keys tbody tr').length === 8, null, 60000);
  const files = [await shot(a, 'rotation-done')];
  const t2 = tag('after rotation');
  await propose(c, 'credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '0.001' }, t2);
  for (const m of [a, b, d]) await sign(m, t2);
  await execute(d, t2);
  await noBadToast(d, 'broadcast with the new keys');
  await proposalsDone(d, t2);
  return files;
});

async function expectRefused(m, kind, fill, re, label) {
  try {
    await propose(m, kind, fill, label);
  } catch (e) {
    if (re.test(e.message)) return;
    throw new Error(`${label}: ${e.message}`);
  }
  const t = await toast(m);
  if (!re.test(t)) throw new Error(`${label}: no clear error (toast "${t}")`);
}

await run('bad-input', async () => {
  const errs = [];
  const expectBad = async (kind, fill, re, label) => { await expectRefused(b, kind, fill, re, tag(label)); errs.push(label); };
  await expectBad('credit-transfer', { '#np-recipientId': 'not-an-id', '#np-amount': '0.001' }, /recipient|identity|id/i, 'bad recipient');
  await expectBad('credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': 'abc' }, /amount|number/i, 'bad amount');
  await expectBad('credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '0' }, /amount|more than/i, 'zero amount');
  await expectBad('credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '9999' }, /balance|holds|more than/i, 'over balance');
  await expectBad('credit-withdrawal', { '#np-toAddress': 'XnmSLA4cEwUYzzk9cRLQHgAYcBCYF4ZZ36', '#np-amount': '0.01' }, /network|address|testnet|mainnet/i, 'mainnet address on testnet');
  await expectBad('contract-create', { '#np-contract': '{not json' }, /JSON/i, 'bad JSON');
  const shotFile = await shot(b, 'bad-input');
  await b.page.goto('about:blank');
  await b.page.goto(h.url('#room=m_0123456789abcdef0123456789abcdef'));
  await b.page.fill('#unlock-mnemonic', b.seed);
  await b.page.click('#form-unlock button.dh-btn--primary');
  await b.page.waitForSelector('#form-join-room');
  await b.page.fill('#join-name', b.name);
  await b.page.click('#form-join-room button');
  await badToast(b, /Mainnet|switch networks/i, 'mainnet group on testnet');
  const net = await shot(b, 'wrong-network-group');
  await unlock(b, room);
  return [shotFile, net, `refused: ${errs.join(', ')}`];
});

await run('reload-mid-flow', async () => {
  const t = tag('reload');
  await propose(c, 'credit-transfer', { '#np-recipientId': RECIPIENT, '#np-amount': '0.001' }, t);
  await d.page.reload();
  await unlock(d, room);
  await sign(d, t);
  await d.ctx.close();
  const d2 = await h.member('dee', 'phone-light');
  all[3] = d2;
  await unlock(d2, room);
  await view(d2, 'proposals');
  if (!(await card(d2, t).textContent()).includes('you signed')) throw new Error('after closing the tab, the signature is not remembered');
  await sign(a, t);
  await sign(b, t);
  await execute(a, t);
  await noBadToast(a, 'broadcast after reload');
  await proposalsDone(a, t);
  return [await shot(d2, 'after-reload')];
});

fs.writeFileSync(`${OUT}/run.json`, JSON.stringify({ network: NETWORK, room, identityId, contractId, documentId, stamp }, null, 1));
log('RESULTS', JSON.stringify(h.results.map((r) => [r.name, r.ok ? 'PASS' : 'FAIL'])));
for (const m of all) await m.ctx.close().catch(() => {});
