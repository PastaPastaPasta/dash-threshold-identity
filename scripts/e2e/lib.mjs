import fs from 'node:fs';
import * as playwright from 'playwright';

export const VIEWS = {
  'desktop-light': { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'light' },
  'desktop-dark': { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark' },
  'phone-dark': { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'dark' },
  'phone-light': { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'light' },
};

export function harness({ base, network, out, seeds }) {
  fs.mkdirSync(`${out}/shots`, { recursive: true });
  const t0 = Date.now();
  const results = [];
  const log = (...a) => {
    const line = `[${((Date.now() - t0) / 1000).toFixed(0)}s] ${a.join(' ')}`;
    console.log(line);
    fs.appendFileSync(`${out}/log.txt`, `${line}\n`);
  };
  const url = (hash = '') => `${base.replace(/\/?(\?.*)?$/, '/')}?network=${network}${hash}`;
  const until = (page, fn, arg, timeout) => page.waitForFunction(fn, arg, { polling: 500, ...(timeout ? { timeout } : {}) });
  const idle = (m, timeout) => until(m.page, () => !document.body.classList.contains('is-busy'), null, timeout);

  async function member(name, viewName) {
    const dir = `${out}/profile-${name}`;
    fs.rmSync(dir, { recursive: true, force: true });
    const ctx = await playwright[process.env.BROWSER ?? 'chromium'].launchPersistentContext(dir, { ...VIEWS[viewName], serviceWorkers: 'block', ignoreHTTPSErrors: process.env.INSECURE_TLS === '1' });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    page.setDefaultTimeout(240000);
    const m = { name, view: viewName, ctx, page, seed: fs.readFileSync(`${seeds}/${name}.txt`, 'utf8').trim(), errors: [] };
    page.on('pageerror', (e) => { m.errors.push(e.message); log(name, 'PAGEERROR', e.message); });
    page.on('console', (msg) => { if (msg.type() === 'error') log(name, 'console.error', msg.text().slice(0, 300)); });
    return m;
  }

  async function shot(m, label) {
    if ((await m.page.evaluate(() => document.querySelector('#unlock-mnemonic')?.value?.length ?? 0)) > 0) throw new Error('seed field not empty at screenshot time');
    const width = await m.page.evaluate(() => document.documentElement.scrollWidth);
    if (width > m.page.viewportSize().width) log('OVERFLOW', label, width);
    const file = `${label}__${m.name}-${m.view}${process.env.BROWSER && process.env.BROWSER !== 'chromium' ? `-${process.env.BROWSER}` : ''}.png`;
    await m.page.screenshot({ path: `${out}/shots/${file}`, fullPage: true });
    return file;
  }

  const toast = async (m) => (await m.page.textContent('#toast')) ?? '';
  async function noBadToast(m, what) {
    if (await m.page.locator('#toast.toast--bad:not([hidden])').count()) throw new Error(`${m.name} ${what}: ${await toast(m)}`);
  }
  async function badToast(m, re, what) {
    await m.page.waitForSelector('#toast.toast--bad:not([hidden])', { timeout: 120000 });
    const t = await toast(m);
    if (re && !re.test(t)) throw new Error(`${m.name} ${what}: expected ${re}, got "${t}"`);
    return t;
  }

  const view = async (m, step) => { await m.page.click(`.rail [data-view=${step}]`); await idle(m); };
  const checkAll = async (page, sel) => { while (await page.locator(sel).count()) await page.locator(sel).first().click(); };

  async function unlock(m, room) {
    await m.page.goto('about:blank');
    await m.page.goto(url(room ? `#room=${room}` : ''));
    await m.page.fill('#unlock-mnemonic', m.seed);
    await m.page.click('#form-unlock button.dh-btn--primary');
    await m.page.waitForSelector('#app:not([hidden]) .start, #app:not([hidden]) .group');
    if (room && (await m.page.locator('#form-join-room').count())) {
      await m.page.fill('#join-name', m.name);
      await m.page.click('#form-join-room button');
      await m.page.waitForSelector('.group');
      await noBadToast(m, 'join');
    }
    log(m.name, 'unlocked', room ?? '');
  }

  const card = (m, tag) => m.page.locator('article.proposal', { hasText: tag }).first();

  async function propose(m, kind, fill, tag) {
    await view(m, 'proposals');
    await m.page.click('[data-action=new-proposal]');
    await m.page.click('[data-action=change-kind]');
    await m.page.click(`[data-action=kind][data-kind=${kind}]`);
    for (const [sel, value] of Object.entries(fill)) {
      if ((await m.page.locator(sel).evaluate((el) => el.tagName)) === 'SELECT') await m.page.selectOption(sel, value);
      else await m.page.fill(sel, value);
    }
    await m.page.fill('#np-note', tag);
    await m.page.click('#form-propose button.dh-btn--primary');
    await idle(m);
    await noBadToast(m, `propose ${kind}`);
    log(m.name, 'proposed', kind, tag);
  }

  async function openReview(m, tag, { sign = true, where = 'proposals' } = {}) {
    await view(m, where);
    const c = card(m, tag);
    await c.waitFor({ timeout: 120000 });
    const btn = c.locator(`[data-action=review]${sign ? '[data-sign="1"]' : ''}`);
    await btn.waitFor({ timeout: 120000 });
    await btn.click();
    await m.page.waitForSelector('#dialog[open] .dlg__title');
    await idle(m);
  }

  async function sign(m, tag, { shotLabel, confirm, where } = {}) {
    await openReview(m, tag, { where });
    await m.page.waitForSelector('#dialog[open] [data-action=sign]');
    if (confirm) await m.page.fill('#mn-confirm', confirm);
    if (shotLabel) await shot(m, shotLabel);
    await m.page.click('#dialog [data-action=sign]');
    await idle(m);
    await noBadToast(m, `sign ${tag}`);
    log(m.name, 'signed', tag);
  }

  async function reject(m, tag, reason) {
    await openReview(m, tag);
    await m.page.click('#dialog [data-action=show-reject]');
    await m.page.fill('#reject-reason', reason);
    await m.page.click('#form-reject button');
    await idle(m);
    await noBadToast(m, `reject ${tag}`);
    log(m.name, 'rejected', tag);
  }

  async function execute(m, tag) {
    await view(m, 'proposals');
    const btn = card(m, tag).locator('[data-action=execute]');
    await btn.waitFor({ timeout: 120000 });
    await btn.click();
    await idle(m);
    log(m.name, 'broadcast', tag, await toast(m));
  }

  async function step(name, fn) {
    const started = Date.now();
    log('STEP', name);
    try {
      const evidence = (await fn()) ?? [];
      results.push({ name, ok: true, secs: Math.round((Date.now() - started) / 1000), evidence });
      log('PASS', name);
      return true;
    } catch (e) {
      results.push({ name, ok: false, secs: Math.round((Date.now() - started) / 1000), error: String(e.message ?? e).slice(0, 600) });
      log('FAIL', name, String(e.message ?? e).slice(0, 600));
      return false;
    } finally {
      fs.writeFileSync(`${out}/results.json`, JSON.stringify(results, null, 1));
    }
  }

  process.on('exit', () => { if (results.some((r) => !r.ok)) process.exitCode = 1; });
  return { log, url, until, idle, member, shot, toast, noBadToast, badToast, view, checkAll, unlock, card, propose, openReview, sign, reject, execute, step, results };
}
