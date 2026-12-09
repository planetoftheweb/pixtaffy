import './brand-lock.test.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
function load(path, deps = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../' + path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, Uint8Array, ...globals, require: name => { if (name in deps) return deps[name]; throw Error(name); } });
  return exports;
}
const prompts = load('services/editActionService.ts');
const masks = load('services/selectionMask.ts');
const caps = load('functions/src/geminiImageCapabilities.ts');
test('exact hex, named font, sanitized descriptions and normalized tap targets', () => {
  const target = { kind: 'tap', x: 0.25, y: 0.5 };
  assert.match(prompts.buildObjectEditPrompt(target, { action: 'recolor', hex: '#abcdef' }), /#ABCDEF/);
  assert.match(prompts.buildObjectEditPrompt(target, { action: 'font', font: 'Mona Sans' }), /Mona Sans/);
  assert.throws(() => prompts.buildObjectEditPrompt(target, { action: 'recolor', hex: '#fff' }));
  assert.throws(() => prompts.buildObjectEditPrompt({ ...target, x: 2 }, { action: 'remove' }));
  assert.equal(prompts.sanitizeEditText('cup\nleft\u0000'), 'cup left');
  assert.throws(() => prompts.sanitizeEditText('x'.repeat(101), 100));
});
test('paired downscale and binary continuous brush raster', () => {
  assert.equal(JSON.stringify(masks.matchedSelectionDimensions(4000, 3000)), JSON.stringify({ width: 2048, height: 1536 }));
  const pixels = masks.rasterizeSelection(20, 20, [{ radius: 2, points: [{ x: 0.2, y: 0.5 }, { x: 0.8, y: 0.5 }] }]);
  assert.deepEqual([...new Set(pixels)].sort(), [0, 255]);
  assert.equal(pixels[10 * 20 + 10], 255); assert.equal(pixels[0], 0);
  assert.throws(() => masks.rasterizeSelection(4000, 3000, []));
});
test('complete input count accepts 14 and rejects 15', () => {
  caps.assertNb3InputImageCount(14);
  for (const n of [15, -1, NaN, 1.5]) assert.throws(() => caps.assertNb3InputImageCount(n), /14 total input images/);
});
test('OpenRouter includes all references and preserves the no-reference body', async () => {
  const bodies = [];
  const provider = load('functions/src/openRouterProvider.ts', {
    sharp: {},
    './geminiImageCapabilities': caps,
    './legacyModelNormalizer': { normalizeLegacyOpenRouterSlug: s => s },
    './openaiImageBackground': { normalizeOpenAIImageBackground: v => v || 'auto', supportsOpenAIBackgroundOpenRouterSlug: () => false },
  }, { AbortSignal, fetch: async (_url, options) => { bodies.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ data: [{ b64_json: 'a'.repeat(100) }] }) }; } });
  const input = { apiKey: 'synthetic', modelSlug: 'google/gemini-nano-banana-3', prompt: 'synthetic' };
  await provider.generateOpenRouterImageCore(input);
  assert.deepEqual(JSON.parse(JSON.stringify(bodies[0])), { model: input.modelSlug, prompt: input.prompt, response_format: 'b64_json', resolution: '1K', aspect_ratio: '1:1' });
  const refs = Array(14).fill('data:image/png;base64,YQ==');
  await provider.generateOpenRouterImageCore({ ...input, inputReferences: refs });
  assert.deepEqual(bodies[1].messages[0].content.slice(1), refs.map(url => ({ type: 'image_url', image_url: { url } })));
  for (const field of ['mask', 'task', 'thinking', 'background']) assert.equal(field in bodies[1], false);
  await assert.rejects(provider.generateOpenRouterImageCore({ ...input, inputReferences: [...refs, refs[0]] }), /14 total/);
  assert.equal(bodies.length, 2);
});

test('active guideline typography reaches the production Edit panel', () => {
  assert.deepEqual(Array.from(prompts.getBrandGuidelineFonts('Brand look. Fonts: Acme Sans, "Acme Serif"; geometric shapes.', 'Heading font: Acme Sans\nBody font-family: Source Sans 3')), ['Acme Sans', 'Acme Serif', 'Source Sans 3']);
  assert.deepEqual(Array.from(prompts.getBrandGuidelineFonts('Use bright colors and a serif look.')), []);
  assert.deepEqual(Array.from(prompts.getBrandGuidelineFonts('Fonts: <script>, ' + 'x'.repeat(101))), []);
  const display = readFileSync(new URL('../components/ImageDisplay.tsx', import.meta.url), 'utf8');
  assert.match(display, /fonts=\{activeFonts \?\? getBrandGuidelineFonts\(options.visualStyles.find\(style => style.id === generation.config.visualStyleId\)\?\.description, generation.config.customInstructions\)\}/);
  const integration = display.slice(display.indexOf('id="image-edit-panel"'), display.indexOf('</EditPanel>'));
  assert.doesNotMatch(integration, /Refine &amp; Recompose/);
  assert.match(integration, /headerActions=\{<>/);
  assert.equal((integration.match(/aria-label="Close refine panel"/g) || []).length, 1);
  assert.match(integration, /fixed inset-x-0 bottom-0 sm:left-auto sm:right-4/);
  assert.match(integration, /w-full sm:w-\[40rem\]/);
  assert.match(integration, /rounded-t-2xl sm:rounded-2xl/);
  assert.match(display, /window.innerWidth < 640\) return \{ x: 0, y: 0 \}/);
  const panel = readFileSync(new URL('../components/EditPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /headerActions \|\| button\('Close edit'/);
  assert.match(integration, /value=\{safeRefineModelId\}/);
  assert.match(integration, /onChange=\{onModelChange\}/);
});
