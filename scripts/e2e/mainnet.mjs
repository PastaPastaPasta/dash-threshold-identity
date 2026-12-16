// Walks every Mainnet path of the hosted page up to the point where real DASH would move, with seed
// phrases that hold nothing: the network switch and warnings, a group and key ceremony, the funding
// step and its typed confirmation. The last step confirms a lock from an empty address, which the page
// must refuse before anything is broadcast.
//   BASE, SEEDS (fresh phrases that never held DASH), OUT
import { harness } from './lib.mjs';

const h = harness({ base: process.env.BASE ?? 'https://multisig.dashhq.org/', network: 'mainnet', out: process.env.OUT ?? 'e2e-out/mainnet', seeds: process.env.SEEDS ?? 'seeds-mainnet' });
const { log, until, idle, shot, view, checkAll, unlock, step, noBadToast, badToast, toast } = h;
const a = await h.member('ana', 'desktop-dark');
const b = await h.member('ben', 'phone-light');
let room;

await step('mainnet-switch-and-warnings', async () => {
  await a.page.goto(h.url().replace('mainnet', 'testnet'));
  await a.page.click('#nets-more summary');
  await a.page.click('.nets a[data-net=mainnet]');
  await a.page.waitForURL(/network=mainnet/);
  const strip = await a.page.textContent('.strip');
  if (!/Mainnet\.\s*Real DASH/.test(strip)) throw new Error(`strip says: ${strip}`);
  if ((await a.page.getAttribute('html', 'data-network')) !== 'mainnet') throw new Error('page is not marked as Mainnet');
  if (!/Mainnet/.test(await a.page.title())) throw new Error('title does not name Mainnet');
  return [await shot(a, 'mn-landing')];
});

await step('mainnet-group-and-keys', async () => {
  await unlock(a);
  await a.page.fill('#create-label', `QA mainnet ${Date.now().toString(36)}`);
  await a.page.fill('#create-name', 'ana');
  await a.page.click('#form-create-room button');
  await a.page.waitForSelector('.groupid code');
  room = (await a.page.textContent('.groupid code')).trim();
  if (!room.startsWith('m_')) throw new Error(`Mainnet group id ${room} has no m_ prefix`);
  await unlock(b, room);
  await until(a.page, () => document.querySelectorAll('.person').length === 2, null, 60000);
  for (const m of [a, b]) { await view(m, 'members'); await checkAll(m.page, '[data-action=verify]:not(:checked)'); }
  await view(a, 'keys');
  await a.page.fill('#ceremony-threshold', '2');
  await a.page.click('#form-ceremony button.dh-btn--primary');
  await idle(a);
  for (const m of [a, b]) {
    await view(m, 'keys');
    await m.page.waitForSelector('#form-accept', { timeout: 60000 });
    await checkAll(m.page, '#form-accept input[name=fp]:not(:checked)');
    await m.page.click('#form-accept button[type=submit]');
    await idle(m);
    await noBadToast(m, 'accept');
  }
  for (const m of [a, b]) await until(m.page, () => /keys are ready/.test(document.querySelector('.step__title')?.textContent ?? ''), null, 240000);
  return [await shot(a, 'mn-keys-ready'), await shot(b, 'mn-keys-ready')];
});

await step('mainnet-network-check', async () => {
  await view(a, 'members');
  await a.page.click('#netcheck summary');
  await a.page.click('[data-action=netcheck]');
  await idle(a);
  const text = await a.page.textContent('#netcheck');
  if (!/protocol 14/.test(text) || !/X[1-9A-Za-z]{33}/.test(text)) throw new Error(`network check says: ${text.slice(0, 300)}`);
  log(text.replace(/\s+/g, ' ').slice(0, 200));
  return [await shot(a, 'mn-network-check')];
});

await step('mainnet-fund-gate', async () => {
  await view(a, 'identity');
  await a.page.click('[data-action=claim-fund]');
  await idle(a);
  await a.page.waitForSelector('#fund-amount');
  await until(a.page, () => /Balance/.test(document.querySelector('.stage')?.textContent ?? ''), null, 60000);
  if (!/Mainnet, real DASH/.test(await a.page.textContent('.stage'))) throw new Error('the funding step has no Mainnet warning');
  const files = [await shot(a, 'mn-fund')];
  const held = await a.page.evaluate(() => [...document.querySelectorAll('.stage p')].find((p) => p.textContent.startsWith('Balance:'))?.textContent ?? '');
  if (!/^Balance:\s*0 DASH/.test(held)) throw new Error(`refusing to go on: the funding address is not empty (${held})`);
  await a.page.fill('#fund-amount', '0.25');
  await a.page.click('#form-identity-create .dh-actions button');
  await a.page.waitForSelector('#dialog[open] #mn-confirm');
  files.push(await shot(a, 'mn-fund-confirm'));
  await a.page.fill('#mn-confirm', '0.2');
  await a.page.click('#dialog [data-action=fund-confirmed]');
  await badToast(a, /Type 0\.25 exactly/, 'wrong confirmation');
  if (!(await a.page.locator('#dialog[open]').count())) throw new Error('a wrong confirmation closed the dialog');
  await a.page.fill('#mn-confirm', '0.25');
  await a.page.click('#dialog [data-action=fund-confirmed]');
  const t = await badToast(a, /holds 0 spendable duffs|Add DASH|0 DASH/, 'empty address');
  log('refused as expected:', t);
  files.push(await shot(a, 'mn-fund-refused'));
  await view(b, 'identity');
  files.push(await shot(b, 'mn-fund-other'));
  return files;
});

log('RESULTS', JSON.stringify(h.results.map((r) => [r.name, r.ok ? 'PASS' : 'FAIL'])), room);
for (const m of [a, b]) await m.ctx.close().catch(() => {});
