// Synthetic component regression: no account, provider key, or generation calls.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = process.env.PIXTAFFY_TEST_ROOT || fileURLToPath(new URL('..', import.meta.url));
// Always use synthetic configuration, including when launched from a configured shell.
Object.assign(process.env, {
  VITE_FIREBASE_API_KEY: 'dummy-local-browser-key',
  VITE_FIREBASE_AUTH_DOMAIN: 'demo-pixtaffy.firebaseapp.com',
  VITE_FIREBASE_PROJECT_ID: 'demo-pixtaffy',
  VITE_FIREBASE_STORAGE_BUCKET: 'demo-pixtaffy.firebasestorage.app',
  VITE_FIREBASE_MESSAGING_SENDER_ID: '123456789012',
  VITE_FIREBASE_APP_ID: '1:123456789012:web:dummy-local-browser',
  VITE_FIREBASE_APPCHECK_SITE_KEY: '',
});
const server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } });
let browser;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  const fixture = await server.transformIndexHtml('/index.html', `<!doctype html><html class="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head><body style="padding:12px"><div id="root" style="height:calc(100dvh - 24px);display:flex;flex-direction:column"></div><script type="module">
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { ImageDisplay } from '/components/ImageDisplay.tsx';
    import '/index.css';
    window.actions = [];
    const noop = () => {};
    const ratios = [{ value: '1:1', label: 'Square (1:1)' }, { value: '16:9', label: 'Landscape (16:9)' }];
    const imageUrl = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#f5f5f5"/><text x="180" y="450" font-size="64">Synthetic landscape image</text></svg>');
    const generation = { id: 'fixture', modelId: 'openai-2.6', createdAt: 1, currentVersionIndex: 0,
      config: { prompt: 'Synthetic original brief', aspectRatio: '16:9', graphicTypeId: '', visualStyleId: '', colorSchemeId: '' },
      versions: [{ id: 'source', number: 1, label: 'I', type: 'generation', timestamp: 1, imageUrl, imageData: '', mimeType: 'image/png', aspectRatio: '16:9', modelId: 'openai-2.6' }] };
    function Fixture() {
      const [busy, setBusy] = useState(false);
      window.finishRefine = () => setBusy(false);
      return React.createElement(ImageDisplay, {
        generation, selectedModel: 'openai-2.6', isRefining: busy, resizeAspectRatios: ratios,
        options: { brandColors: [], visualStyles: [], graphicTypes: [], aspectRatios: ratios },
        onRefine: text => { window.actions.push({ kind: 'refine', text }); setBusy(true); },
        onResizeCanvasRefine: async ratio => { window.actions.push({ kind: 'recompose', ratio }); },
        onAnalyzeRefinePrompt: async () => '', onExpandRefinementPrompt: async text => text,
        onVersionChange: noop, onModelChange: noop, onDeleteRefinementVersion: async () => {},
      });
    }
    createRoot(document.getElementById('root')).render(React.createElement(Fixture));
  </script></body></html>`);
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : { channel: 'chrome' }) });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Only this local Vite origin is reachable, including from guest service mocks.
  await page.route('**/*', route => route.request().url().startsWith(origin)
    ? route.continue() : route.abort());
  await page.route(origin, route => route.fulfill({ contentType: 'text/html', body: fixture }));
  await page.goto(origin);
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0), true,
    'The mobile fixture must use a touch pointer');
  assert.equal(await page.evaluate(() => window.innerWidth), 390, 'The fixture must use the mobile viewport');
  const toggle = page.getByRole('button', { name: 'Show refine & recompose panel', exact: true });
  await toggle.focus();
  await toggle.press('Enter');
  const panel = page.getByRole('dialog', { name: 'Refine and recompose', exact: true });
  await panel.waitFor({ state: 'visible', timeout: 15000 });
  const input = panel.locator('textarea').first();
  const send = panel.locator('form button[type="submit"]');
  const recompose = panel.locator('button[aria-label^="Recompose image from"]');
  assert.equal((await send.getAttribute('aria-disabled') === 'true'), true, 'Empty edit must not enable the send arrow');
  assert.equal((await recompose.getAttribute('aria-disabled') === 'true'), true, 'Target size must default to the source size');

  await page.getByRole('button', { name: 'Landscape (16:9)', exact: true }).click();
  await page.getByRole('button', { name: 'Square (1:1)', exact: true }).click();
  assert.equal((await send.getAttribute('aria-disabled') === 'true'), true, 'Selecting a recompose size must not enable empty edit submission');
  await input.press('Control+Enter');
  assert.deepEqual(await page.evaluate(() => window.actions), [], 'Empty keyboard submit must not resize');

  const prompt = 'remove the chatgpt reference';
  await input.fill(prompt);
  await send.click();
  assert.equal(await input.inputValue(), prompt, 'Retain the edit text for retry');
  assert.equal((await send.getAttribute('aria-disabled') === 'true'), true, 'Do not submit duplicate edits while busy');
  assert.deepEqual(await page.evaluate(() => window.actions), [{ kind: 'refine', text: prompt }]);
  // Deliberately bypass aria-disabled only to exercise the duplicate-submit guard.
  await send.click({ force: true });
  assert.equal(await page.evaluate(() => window.actions.length), 1, 'Busy click must not submit twice');
  await page.evaluate(() => window.finishRefine());
  await send.click();
  assert.equal(await input.inputValue(), prompt, 'A retry must keep the original request');
  await page.evaluate(() => window.finishRefine());
  assert.equal(await page.evaluate(() => window.actions.filter(action => action.kind === 'recompose').length), 0);

  await page.getByRole('button', { name: 'Open refine prompt in full-screen editor', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Refine prompt', exact: true });
  const editor = dialog.locator('textarea');
  await editor.fill('');
  assert.equal((await dialog.getByRole('button', { name: 'Submit', exact: true }).getAttribute('aria-disabled') === 'true'), true);
  await editor.press('Control+Enter');
  assert.equal(await dialog.isVisible(), true, 'Empty modal submit stays in the editor');
  assert.equal(await page.evaluate(() => window.actions.length), 2);
  await editor.fill(prompt);
  await editor.press('Control+Enter');
  await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.finishRefine());
  assert.equal(await input.inputValue(), prompt);
  await recompose.click();
  assert.deepEqual(await page.evaluate(() => window.actions), [
    { kind: 'refine', text: prompt }, { kind: 'refine', text: prompt },
    { kind: 'refine', text: prompt }, { kind: 'recompose', ratio: '1:1' },
  ]);
  await mkdir(new URL('../verify/run4/', import.meta.url), { recursive: true });
  assert.match(await page.locator('body').innerText(), /Edits keep the current size:/);
  const smallText = await page.locator('body').evaluate(body => [...body.querySelectorAll('*')].filter(element => {
    const visible = element.getBoundingClientRect();
    return visible.width && visible.height && [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())
      && Number.parseFloat(getComputedStyle(element).fontSize) < 12;
  }).length);
  assert.equal(smallText, 0, 'Visible text must be at least 12px');
  await page.screenshot({ path: 'verify/run4/refine-390-dark.png', fullPage: true });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.screenshot({ path: 'verify/run4/refine-390-light.png' });
  assert.deepEqual(errors, []);
  console.log('PASS: empty submit, source-size default, retained retry text, busy lock, modal keyboard submit, and explicit recompose');
  await page.close();

  const guestFixture = await server.transformIndexHtml('/index.html', `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head><body><div id="root"></div><script type="module">
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import App from '/App.tsx';
    import { authService } from '/services/authService.ts';
    import { resourceService } from '/services/resourceService.ts';
    import { billingService } from '/services/billingService.ts';
    import { BRAND_COLORS, VISUAL_STYLES, GRAPHIC_TYPES, ASPECT_RATIOS } from '/constants.ts';
    import '/index.css';
    // Resolve a signed-out guest locally without invoking Firebase Auth or Firestore.
    authService.onAuthStateChange = callback => {
      const timer = setTimeout(() => { callback(null); window.guestResolved = true; }, 0);
      return () => clearTimeout(timer);
    };
    authService.ensureAnonymousSession = async () => null;
    resourceService.getAllResources = async () => ({ brandColors: BRAND_COLORS, visualStyles: VISUAL_STYLES, graphicTypes: GRAPHIC_TYPES, aspectRatios: ASPECT_RATIOS });
    billingService.getGuestCreditState = async () => ({ balanceMilliCredits: 2000 });
    localStorage.setItem('pixtaffy_prefer_studio', 'true');
    createRoot(document.getElementById('root')).render(React.createElement(App));
  </script></body></html>`);
  for (const width of [390, 1280]) {
    const guest = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
    const guestErrors = [];
    guest.on('pageerror', () => guestErrors.push('pageerror'));
    await guest.route('**/*', route => route.request().url().startsWith(origin)
      ? route.continue() : route.abort());
    await guest.route(origin, route => route.fulfill({ contentType: 'text/html', body: guestFixture }));
    await guest.goto(origin);
    await guest.getByRole('heading', { name: 'PixTaffy studio', exact: true }).waitFor({ state: 'attached', timeout: 15000 })
      .catch(() => assert.fail('The signed-out studio did not become ready'));
    const toolbar = guest.locator('[data-toolbar-region]');
    await toolbar.waitFor({ state: 'visible' });
    const settleGuestLayout = async () => {
      await guest.evaluate(async () => {
        await Promise.race([
          document.fonts.ready,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Guest fonts did not become ready')), 10000)),
        ]);
        await new Promise((resolve, reject) => {
          const started = performance.now();
          let previous = '';
          let stableSince = started;
          const check = () => {
            const region = document.querySelector('[data-toolbar-region]');
            const rect = region?.getBoundingClientRect();
            const snapshot = JSON.stringify([rect?.x, rect?.y, rect?.width, rect?.height, window.scrollY,
              document.documentElement.scrollHeight]);
            const now = performance.now();
            const transitioning = document.getAnimations().some(animation =>
              animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity);
            if (snapshot !== previous || transitioning) {
              stableSince = now;
              previous = snapshot;
            }
            if (rect && now - stableSince >= 500) return resolve();
            if (now - started >= 10000) return reject(new Error('Guest layout did not settle'));
            requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        });
      });
    };
    const moveOutsideToolbar = async () => {
      const point = await toolbar.evaluate(region => {
        const rect = region.getBoundingClientRect();
        // Prefer the header above the toolbar, then try the other outside bands.
        const candidates = [
          { x: innerWidth / 2, y: Math.min(rect.top, innerHeight) / 2 },
          { x: innerWidth / 2, y: (Math.max(0, rect.bottom) + innerHeight) / 2 },
          { x: rect.left / 2, y: innerHeight / 2 },
          { x: (rect.right + innerWidth) / 2, y: innerHeight / 2 },
        ];
        return candidates.find(({ x, y }) => {
          if (x <= 0 || x >= innerWidth || y <= 0 || y >= innerHeight) return false;
          const target = document.elementFromPoint(x, y);
          return target && !target.closest('[data-toolbar-region], input, textarea, select, [contenteditable], [role="dialog"]');
        }) || null;
      });
      assert.ok(point, 'No outside-toolbar wheel target exists');
      await guest.mouse.move(point.x, point.y);
      assert.equal(await guest.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        return !!target && !target.closest('[data-toolbar-region], input, textarea, select, [contenteditable], [role="dialog"]');
      }, point), true, 'Scroll recovery must start outside the toolbar');
    };
    await settleGuestLayout();
    assert.equal(await guest.getByText(/Guest credits are temporarily unavailable|couldn't check for a saved session/i).count(), 0,
      'The signed-out guest must not show either startup banner');
    const controls = toolbar.locator('[data-toolbar-dropdown-trigger]');
    assert.ok(await controls.count() > 0, 'The guest toolbar must contain controls');
    // Blur startup autofocus so page navigation reaches the scroll handlers.
    await guest.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await guest.keyboard.press('Home');
    await guest.waitForFunction(() => window.scrollY <= 8);
    await settleGuestLayout();
    await guest.waitForFunction(() => {
      const controls = [...document.querySelectorAll('[data-toolbar-dropdown-trigger]')];
      return controls.length > 0 && controls.every(control => !control.closest('[inert]'));
    });
    await moveOutsideToolbar();
    const scrollBeforeWheel = await guest.evaluate(() => window.scrollY);
    await guest.mouse.wheel(0, 650);
    await settleGuestLayout();
    const downwardState = await guest.evaluate(before => {
      const controls = [...document.querySelectorAll('[data-toolbar-dropdown-trigger]')];
      return {
        collapsedControls: controls.filter(control => control.closest('[inert]')).length,
        totalControls: controls.length,
        pageScrolled: window.scrollY > before,
      };
    }, scrollBeforeWheel);
    assert.ok(downwardState.totalControls > 0, 'The guest toolbar controls must remain present after wheel-down');
    console.log(`EVIDENCE: guest toolbar at ${width}px after wheel-down: collapsed controls ${downwardState.collapsedControls}/${downwardState.totalControls}, page scrolled ${downwardState.pageScrolled ? 'yes' : 'no'}`);
    await moveOutsideToolbar();
    await guest.mouse.wheel(0, -1400);
    await guest.keyboard.press('Home');
    await guest.waitForFunction(() => window.scrollY <= 8);
    // Home first reaches physical zero; another Home can then request expansion.
    await guest.keyboard.press('Home');
    await guest.waitForFunction(() => {
      const controls = [...document.querySelectorAll('[data-toolbar-dropdown-trigger]')];
      return controls.length > 0 && controls.every(control => !control.closest('[inert]'));
    }, undefined, { timeout: 10000 });
    await settleGuestLayout();

    const overflow = await toolbar.evaluate(region => {
      const scrollers = [...region.querySelectorAll('*'), region].filter(element =>
        ['auto', 'scroll'].includes(getComputedStyle(element).overflowX) && element.scrollWidth > element.clientWidth);
      return scrollers.map(element => {
        element.scrollLeft = element.scrollWidth;
        const moved = element.scrollLeft > 0;
        element.scrollLeft = 0;
        return moved;
      });
    });
    assert.ok(overflow.every(Boolean), 'Any overflowing toolbar container must scroll horizontally');
    for (const control of await controls.all()) {
      await control.scrollIntoViewIfNeeded();
      await control.click({ trial: true });
      await control.focus();
      assert.equal(await control.evaluate(element => {
        const rect = element.getBoundingClientRect();
        if (element.closest('[inert]') || document.activeElement !== element || rect.left < 0 || rect.right > window.innerWidth
          || rect.top < 0 || rect.bottom > window.innerHeight) return false;
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          const bounds = parent.getBoundingClientRect();
          if (['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowX)
            && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)) return false;
          if (['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowY)
            && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1)) return false;
        }
        return true;
      }), true, 'Every toolbar control must fit, remain unclipped and accept focus after recovery');
    }
    assert.equal(await guest.getByText(/Guest credits are temporarily unavailable|couldn't check for a saved session/i).count(), 0,
      'Neither startup banner may appear after toolbar recovery');
    await guest.screenshot({ path: fileURLToPath(new URL(`../verify/run4/guest-toolbar-${width}.png`, import.meta.url)), fullPage: true });
    assert.deepEqual(guestErrors, [], 'The guest studio must not raise page errors');
    console.log(`PASS: guest toolbar wheel/Home recovery, ${overflow.length ? 'horizontal scrolling' : 'controls fit'}, reachability and both startup banners absent at ${width}px`);
    await guest.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
