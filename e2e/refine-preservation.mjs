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
  const fixture = await server.transformIndexHtml('/index.html', `<!doctype html><html class="dark"><head></head><body style="padding:12px"><div id="root"></div><script type="module">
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
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://**/*', route => route.abort());
  await page.route(origin, route => route.fulfill({ contentType: 'text/html', body: fixture }));
  await page.goto(origin);
  await page.getByRole('button', { name: 'Show refine & recompose panel', exact: true }).click({ timeout: 15000 });
  const input = page.locator('textarea').first();
  const send = page.locator('form button[type="submit"]');
  const recompose = page.locator('button[aria-label^="Recompose image from"]');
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
} finally {
  await browser?.close();
  await server.close();
}
