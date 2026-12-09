// Offline browser tests of the real production sheet and progress components.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { writeFile } from 'node:fs/promises';
const output = '/Users/otis/supervisors/pt-nb3-features/screens';
const metrics = [];
after(async () => { await writeFile(`${output}/review-fixes-component-metrics.json`, JSON.stringify(metrics, null, 2)); });
for (const theme of ['light', 'dark']) for (const width of [390, 768, 1280]) test(`real TranslatePanel ${theme} ${width}: contrast, Escape, confirm and partial siblings`, { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width, height: 1100 }, colorScheme: theme, hasTouch: false });
    const page = await context.newPage(); page.setDefaultTimeout(10000); const blocked = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== '127.0.0.1' && !['data:', 'blob:'].includes(url.protocol)) { blocked.push(url.hostname); return route.abort(); }
      if (url.pathname === '/__review_translate__') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html class="${theme === 'dark' ? 'dark' : ''}"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>PixTaffy offline component evidence</title><script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script><script type="module" src="/@vite/client"></script><link rel="stylesheet" href="/index.css"></head><body><div id="root"></div><script type="module" src="/e2e/translate.fixture.tsx"></script></body></html>` });
      return route.continue();
    });
    const shot = name => page.screenshot({ path: `${output}/review-fixes-${theme}-${width}-${name}.png`, fullPage: true });
    const contrasts = {};
    const measure = async (name, locator) => {
      contrasts[name] = await locator.evaluate(el => {
        // Canvas resolves computed oklch colors to sRGB for WCAG relative luminance.
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const rgb = color => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
        const foreground = getComputedStyle(el).color;
        let node = el, background;
        while (node) { background = getComputedStyle(node).backgroundColor; if (rgb(background)[3] === 255) break; node = node.parentElement; }
        const lum = color => rgb(color).slice(0, 3).map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
        const a = lum(foreground), b = lum(background);
        return { foreground, background, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05), classes: el.className };
      });
      assert.ok(contrasts[name].ratio >= 4.5, `${name}: ${JSON.stringify(contrasts[name])}`);
    };
    await page.goto('http://127.0.0.1:5187/__review_translate__');
    const panel = page.getByRole('region', { name: 'Translate text', exact: true }); await panel.waitFor();
    const glossary = panel.getByRole('textbox', { name: 'Do not translate (optional)' });
    await glossary.fill('PixTaffy, ACME Pro'); await page.keyboard.press('Escape');
    assert.equal(await glossary.inputValue(), 'PixTaffy, ACME Pro'); assert.equal(await glossary.evaluate(el => el === document.activeElement), false); assert.equal(await panel.count(), 1);
    await page.keyboard.press('Escape'); assert.equal(await panel.count(), 0);
    await page.getByRole('button', { name: 'Translate selected (3)', exact: true }).click();
    const search = panel.getByRole('textbox', { name: 'Search languages' });
    await search.fill('Japanese'); await page.keyboard.press('Escape');
    assert.equal(await search.inputValue(), ''); assert.equal(await search.evaluate(el => el === document.activeElement), false); assert.equal(await panel.count(), 1);
    await page.keyboard.press('Escape'); assert.equal(await panel.count(), 0);
    await page.getByRole('button', { name: 'Translate selected (3)', exact: true }).click();
    const spanish = panel.getByRole('button', { name: 'Spanish', exact: true });
    await spanish.click(); await panel.getByRole('button', { name: 'French', exact: true }).click();
    await page.mouse.move(1, 1); await measure('selected', spanish);
    assert.match(contrasts.selected.classes, /bg-brand-teal text-\[#0d1117\]/);
    const primary = panel.getByRole('button', { name: 'Translate', exact: true });
    await measure('idle-primary', primary); await shot('selected');
    await spanish.hover(); await page.waitForTimeout(400); await measure('selected-hover', spanish); await shot('chip-tip');
    await primary.hover(); await page.waitForTimeout(400); await measure('primary-hover', primary); assert.notEqual(contrasts['primary-hover'].background, contrasts['idle-primary'].background); await shot('primary-tip');
    await primary.click(); const armed = panel.getByRole('button', { name: 'Sure?', exact: true }); await armed.waitFor();
    assert.match(await armed.getAttribute('class'), /bg-amber-500 text-\[#0d1117\] animate-pulse/);
    await measure('armed', armed); await shot('armed');
    await page.waitForTimeout(2700); assert.equal(await primary.count(), 1);
    await primary.click(); await armed.click();
    const progress = page.getByRole('complementary', { name: 'Translation progress' });
    await progress.getByText('5/6 kept.', { exact: false }).waitFor();
    await measure('partial-failure', progress.getByText('Translation failed.', { exact: false })); await shot('partial');
    await progress.getByRole('button', { name: 'Dismiss', exact: true }).click();
    const rail = page.getByRole('listbox', { name: 'Generation versions', exact: true });
    await rail.getByRole('button', { name: 'Delete FR', exact: true }).focus();
    const proof = await page.evaluate(() => window.__translateProof);
    assert.deepEqual(proof.labels, ['Original', 'ES', 'FR']); assert.ok(proof.sourceUnchanged);
    await page.waitForTimeout(350);
    const visibleLabels = await rail.getByRole('option').evaluateAll(options => options.map(option => {
      const label = option.querySelector('span.truncate'), bounds = label.getBoundingClientRect(), railBounds = option.closest('[role=listbox]').getBoundingClientRect();
      let opacity = 1; for (let node = label; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
      return { label: label.textContent.trim(), opacity, fullyVisible: bounds.top >= railBounds.top && bounds.bottom <= railBounds.bottom };
    }));
    assert.deepEqual(visibleLabels.map(item => item.label), ['Original', 'ES', 'FR']);
    assert.ok(visibleLabels.every(item => item.opacity === 1 && item.fullyVisible));
    await shot('versions');
    // Guest status uses the same production error element as aspect/preflight failures.
    await page.goto('http://127.0.0.1:5187/__review_translate__?guest');
    await page.getByRole('button', { name: 'Translate selected (3)', exact: true }).click();
    await panel.getByRole('button', { name: 'Spanish', exact: true }).click();
    await panel.getByRole('button', { name: 'Translate', exact: true }).click();
    await panel.getByRole('button', { name: 'Sure?', exact: true }).click();
    await measure('status', panel.getByRole('status')); await shot('status');
    const bounds = await panel.evaluate(el => {
      const visible = e => e.getClientRects().length > 0;
      return { overflow: document.documentElement.scrollWidth > innerWidth,
        under44: [...el.querySelectorAll('button,input,textarea,summary')].filter(visible).filter(e => { const r = e.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).length,
        under12: [...el.querySelectorAll('*')].filter(visible).filter(e => [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 12).length,
        titles: el.querySelectorAll('[title]').length };
    });
    assert.deepEqual(bounds, { overflow: false, under44: 0, under12: 0, titles: 0 }); assert.deepEqual(errors, []);
    assert.equal(blocked.some(host => /identitytoolkit|securetoken|firestore|storage|openrouter|cloudfunctions|run.app|generativelanguage/.test(host)), false);
    metrics.push({ theme, width, contrasts, bounds, proof, visibleLabels, blocked, errors });
  } finally { await browser.close(); }
});
for (const width of [390, 768, 1280]) test(`unsupported 2:1 production panels at ${width} block paid actions with guidance`, { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const kind of ['creative-layers', 'creative-edit', 'translate']) {
      const context = await browser.newContext({ viewport: { width, height: 1100 }, colorScheme: 'dark' });
      const page = await context.newPage(); page.setDefaultTimeout(10000); const blocked = [];
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.hostname !== '127.0.0.1' && !['data:', 'blob:'].includes(url.protocol)) { blocked.push(url.hostname); return route.abort(); }
        if (url.pathname === '/__review_aspect__') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html class="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"><script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script><script type="module" src="/@vite/client"></script><link rel="stylesheet" href="/index.css"></head><body><div id="root"></div><script type="module" src="/e2e/${kind}.fixture.tsx"></script></body></html>` });
        return route.continue();
      });
      await page.goto('http://127.0.0.1:5187/__review_aspect__?unsupported');
      const guidance = page.getByText('Resize this image to one of the 14 supported Nano Banana 3 aspect ratios', { exact: false }); await guidance.waitFor();
      if (kind === 'creative-layers') {
        const button = page.getByRole('button', { name: 'Split into layers', exact: true }); assert.equal(await button.getAttribute('aria-disabled'), 'true');
        await button.dispatchEvent('click'); await button.dispatchEvent('click'); assert.equal(await page.evaluate(() => window.__syntheticLayerRequests), undefined);
      } else if (kind === 'creative-edit') {
        await page.getByRole('tab', { name: 'Describe', exact: true }).click();
        await page.getByRole('textbox', { name: 'Describe the object', exact: true }).fill('coffee cup');
        const button = page.getByRole('button', { name: 'Apply edit', exact: true }); assert.equal(await button.getAttribute('aria-disabled'), 'true');
        await button.dispatchEvent('click'); assert.equal(await page.evaluate(() => window.__syntheticRequest), undefined);
      } else {
        await page.getByRole('button', { name: 'Spanish', exact: true }).click();
        const button = page.getByRole('button', { name: 'Translate', exact: true }); assert.equal(await button.getAttribute('aria-disabled'), 'true'); await button.dispatchEvent('click');
        assert.equal(await page.getByRole('complementary', { name: 'Translation progress' }).count(), 0);
      }
      assert.ok(await guidance.isVisible()); await page.screenshot({ path: `${output}/review-fixes-aspect-${kind}-${width}.png`, fullPage: true });
      assert.equal(blocked.some(host => /identitytoolkit|securetoken|firestore|storage|openrouter|cloudfunctions|run.app|generativelanguage/.test(host)), false);
      metrics.push({ width, kind, unsupportedAspectBlocked: true, blocked }); await context.close();
    }
  } finally { await browser.close(); }
});
