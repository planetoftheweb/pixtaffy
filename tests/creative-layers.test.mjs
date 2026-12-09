import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import JSZip from 'jszip';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
const require = createRequire(import.meta.url);
const sharp = require('../functions/node_modules/sharp');
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
function load(path, deps = {}, globals = {}, extra = '') {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(read(path) + extra, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, Blob, Uint8Array, ArrayBuffer, Date, console, crypto: webcrypto, structuredClone, ...globals,
      require: name => { if (name in deps) return deps[name]; throw new Error(`Missing mock ${name}`); } });
  return exports;
}
const ratios = load('services/aspectRatioService.ts', { '../utils/geminiImageCapabilities': load('functions/src/geminiImageCapabilities.ts'), '../utils/legacyModelNormalizer': load('functions/src/legacyModelNormalizer.ts'), '../constants': { ASPECT_RATIOS: [] } });
const layers = load('services/layerService.ts', { './aspectRatioService': ratios });
const sample = (i, extra = {}) => ({ id: `layer-${i}`, name: i ? `Subject ${i}` : 'Background', index: i, order: i, visible: true, role: i ? 'foreground' : 'background',
  imageUrl: `https://synthetic.invalid/${i}.png`, storagePath: `users/synthetic/history/generation/layer-${i}.png`, width: 4, height: 3, mimeType: 'image/png', ...extra });
const layerSet = () => ({ layers: [0, 1, 2, 3].map(i => sample(i)), sourceWidth: 16, sourceHeight: 9, createdAt: 1 });
const normalizer = load('functions/src/legacyModelNormalizer.ts');
const capabilities = load('functions/src/geminiImageCapabilities.ts');
const constants = load('constants.ts', { 'lucide-react': {}, './types': {}, './utils/legacyModelNormalizer': normalizer });
const serverPrice = load('functions/src/pricing.ts', { './legacyModelNormalizer': normalizer, './geminiImageCapabilities': capabilities });
const billing = load('services/billingService.ts', {
  '../utils/geminiImageCapabilities': capabilities, '../utils/legacyModelNormalizer': normalizer, './assistRequestKey': {}, './aiAssistGuard': {}, 'firebase/firestore': {}, 'firebase/functions': {}, './firebase': {},
});

test('creative client and server prices agree at every 3 to 6 layer x 1K or 2K combination', () => {
  for (const imageSize of ['1K', '2K']) for (const layerCount of [3, 4, 5, 6]) {
    const params = { layerCount, imageSize };
    assert.equal(billing.getCreativeActionMillicredits('split_layers', params), serverPrice.creativePrice('split_layers', params).milliCredits);
    assert.equal(billing.getCreativeActionMillicredits('split_layers', params) / 1000, layerCount * 2);
  }
  for (const count of [2, 7]) assert.throws(() => billing.getCreativeActionMillicredits('split_layers', { layerCount: count, imageSize: '1K' }));
  assert.equal(constants.MODEL_COST_PER_IMAGE_USD['gemini-nano-banana-3'], 0.0336);
});
test('reorder moves in bottom-first stack order and clamps ends; rename trims and preserves empty', () => {
  const set = layerSet();
  const moved = layers.reorderLayers(set.layers, 'layer-1', 3);
  assert.deepEqual(plain(moved.map(l => l.id)), ['layer-0', 'layer-2', 'layer-3', 'layer-1']);
  assert.deepEqual(plain(moved.map(l => l.order)), [0, 1, 2, 3]);
  assert.equal(layers.reorderLayers(moved, 'layer-1', -9)[0].id, 'layer-1');
  assert.equal(layers.renameLayer(set.layers, 'layer-1', '  Cat  ')[1].name, 'Cat');
  assert.equal(layers.renameLayer(set.layers, 'layer-1', ' ')[1].name, 'Subject 1');
  assert.equal(set.layers[1].name, 'Subject 1');
});
test('composite resolves visibility and session-only solo without mutating order', () => {
  const set = layerSet(); set.layers[1].visible = false;
  assert.deepEqual(plain(layers.compositeOrder(set.layers).map(l => l.id)), ['layer-0', 'layer-2', 'layer-3']);
  assert.deepEqual(plain(layers.compositeOrder(set.layers, 'layer-1').map(l => l.id)), ['layer-1']);
});
test('alpha bounds threshold, empty layers, malformed buffers, clamping and normalized coordinates', () => {
  const rgba = new Uint8Array(4 * 3 * 4);
  assert.equal(layers.alphaBounds(rgba, 4, 3), null);
  rgba[(1 * 4 + 2) * 4 + 3] = 16; rgba[3] = 5;
  assert.deepEqual(plain(layers.alphaBounds(rgba, 4, 3)), { x: 0.5, y: 1 / 3, width: 0.25, height: 1 / 3 });
  assert.deepEqual(plain(layers.alphaBounds(rgba, 4, 3, -5)), { x: 0, y: 0, width: 0.75, height: 2 / 3 });
  assert.equal(layers.alphaBounds(rgba, 4, 3, 300), null);
  assert.equal(layers.alphaBounds([], 4, 3), null);
  rgba.fill(255); assert.deepEqual(plain(layers.alphaBounds(rgba, 4, 3)), { x: 0, y: 0, width: 1, height: 1 });
});
test('Build Studio helper yields N-1 steps in stack order and skips hidden or empty foreground', () => {
  const set = layerSet(), b = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
  const bounds = Object.fromEntries(set.layers.map(l => [l.id, b]));
  const steps = layers.layersToBuildSteps(set.layers, bounds);
  assert.equal(steps.length, 3); assert.deepEqual(plain(steps.map(s => s.label)), ['Subject 1', 'Subject 2', 'Subject 3']);
  assert.deepEqual(plain(steps[0].shapes[0].points), [{ x: 0.25, y: 0.25 }, { x: 0.75, y: 0.25 }, { x: 0.75, y: 0.75 }, { x: 0.25, y: 0.75 }]);
  set.layers[1].visible = false; bounds['layer-2'] = null;
  assert.equal(layers.layersToBuildSteps(set.layers, bounds).length, 1);
  const studio = read('components/BuildStudio.tsx');
  const handler = studio.slice(studio.indexOf('const handleUseLayers'), studio.indexOf('const handleAutoSelect'));
  assert.match(handler, /pushHistory\(build.steps\)/); assert.match(handler, /setBuild\(b => \(\{ \.\.\.b, steps \}\)\)/);
  assert.match(studio, /Use layers as build steps/);
});
test('filename sanitization removes path fragments', () => {
  for (const name of ['../../foo/bar', 'a\\b/c', '']) assert.doesNotMatch(layers.sanitizeLayerFilename(name), /[\/\\]|^\./);
});
test('ZIP contains every original alpha PNG and layered PPTX uses visible full-canvas images on one slide', async () => {
  const png = await sharp({ create: { width: 4, height: 3, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 0.5 } } }).png().toBuffer();
  const images = [], layouts = []; let slides = 0;
  class Pptx { defineLayout(layout) { layouts.push(layout); } addSlide() { slides++; return { addImage: image => images.push(image) }; } async write() { return new Blob(['pptx']); } }
  class Reader { readAsDataURL() { this.result = 'data:image/png;base64,' + png.toString('base64'); this.onload(); } }
  const exports = load('services/documentExportService.ts', { './layerService': layers, './imageCache': { getLayerBlob: async () => new Blob([png], { type: 'image/png' }) },
    './batchExportService': {}, jszip: { default: JSZip }, pptxgenjs: { default: Pptx } }, { FileReader: Reader });
  const set = layerSet();
  const zipBlob = await exports.buildLayersZip('generation', 'version', set);
  const zip = await JSZip.loadAsync(await zipBlob.arrayBuffer());
  assert.equal(Object.keys(zip.files).length, 4);
  for (const entry of Object.values(zip.files)) {
    const bytes = await entry.async('nodebuffer'); assert.deepEqual(bytes, png); assert.equal((await sharp(bytes).metadata()).hasAlpha, true);
  }
  set.layers[1].visible = false;
  await exports.buildLayeredPowerPoint('generation', 'version', set);
  assert.equal(slides, 1); assert.equal(images.length, 3);
  assert.equal(layouts[0].width / layouts[0].height, 16 / 9);
  for (const image of images) assert.deepEqual([image.x, image.y, image.w, image.h], [0, 0, 10, 5.625]);
});
test('normalizeVersion and remote serialization round-trip layer metadata with no base64 or solo', async () => {
  const history = load('services/historyService.ts', {
    './layerService': layers, '../utils/legacyModelNormalizer': normalizer, './firebase': {}, 'firebase/firestore': {}, '../types': {}, './versionUtils': { toMarkLabel: n => `Mark ${n}` },
    './imageConversionService': {}, './imageService': {}, './imageCache': {}, './billingService': {},
  }, {}, '\nexport { normalizeVersion, serializeGenerationForRemote };');
  const set = layerSet(); set.layers[1].name = 'Custom title'; set.layers[2].visible = false; set.layers[1].base64Data = 'PRIVATE BYTES'; set.solo = 'layer-1';
  const version = { id: 'v1', number: 1, timestamp: 1, imageData: '', imageUrl: 'https://synthetic.invalid/source.png', mimeType: 'image/png', layers: set };
  const normalized = history.normalizeVersion('g1', 1, version, 0);
  assert.equal(normalized.layers.layers[1].name, 'Custom title'); assert.equal(normalized.layers.layers[2].visible, false);
  const remote = await history.serializeGenerationForRemote('synthetic', { id: 'g1', createdAt: 1, config: { prompt: 'Synthetic' }, modelId: 'gemini-nano-banana-3', versions: [normalized], currentVersionIndex: 0 });
  assert.deepEqual(plain(remote.versions[0].layers), plain(normalized.layers)); assert.doesNotMatch(JSON.stringify(remote), /PRIVATE BYTES|base64|solo/);
});
test('job store cancels late delivery, reuses retry id, assigns new ids after terminal outcomes', () => {
  const { creativeJobStore: store } = load('services/creativeJobStore.ts'); let notifications = 0;
  const unsubscribe = store.subscribe(() => notifications++);
  const first = store.begin('g:v'); store.cancel('g:v');
  assert.equal(store.accept('g:v', first.idempotencyKey, {}), false);
  const second = store.begin('g:v'); assert.notEqual(second.idempotencyKey, first.idempotencyKey);
  store.set('g:v', { state: 'failed', retryable: true });
  const retry = store.begin('g:v', true); assert.equal(retry.idempotencyKey, second.idempotencyKey);
  store.accept('g:v', retry.idempotencyKey, {}); const afterSuccess = store.begin('g:v'); assert.notEqual(afterSuccess.idempotencyKey, retry.idempotencyKey);
  store.set('g:v', { state: 'failed', retryable: false }); assert.notEqual(store.begin('g:v', true).idempotencyKey, afterSuccess.idempotencyKey);
  assert.ok(notifications > 5); unsubscribe();
});
test('client callable has 540s timeout, matching route, immediate cancellation and discards late results', async () => {
  let finish, calls = 0;
  const service = load('services/creativeActionService.ts', { 'firebase/functions': { httpsCallable: (_functions, name, options) => {
    assert.equal(name, 'creativeActionWithUserKey'); assert.equal(options.timeout, 540000);
    return () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  } }, './firebase': { ensureAppCheckToken: async () => {} }, './imageCache': {}, './layerService': layers }, { AbortController });
  const controller = new AbortController(); const work = service.runCreativeAction({ route: 'key', request: {}, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(calls, 1); controller.abort(); assert.equal(await work, 'cancelled');
  finish({ data: { kind: 'split_layers' } });
  const cancelled = new AbortController(); cancelled.abort(); assert.equal(await service.runCreativeAction({ route: 'key', request: {}, signal: cancelled.signal }), 'cancelled'); assert.equal(calls, 1);
});
test('panel states expose guest explanation, armed price, progress, cancel, retry, done, rename and keyboard reorder', () => {
  const panel = read('components/LayersPanel.tsx');
  for (const text of ['Needs a PixTaffy account', 'Sure?', '2500', 'credits · Nano Banana 3', 'plus thinking tokens', 'This can take a few minutes', 'Google may still bill', 'cancelled', 'failed', 'Layers saved', 'Retry request', 'ArrowUp', 'ArrowDown', 'onDragStart', 'onDoubleClick', "e.key === 'Escape'"]) assert.ok(panel.includes(text), text);
  assert.match(panel, /if \(!route\) \{ setError\(guest\); return; \}/);
  assert.match(panel, /if \(!retry && !armed\)/); assert.match(panel, /previousRequest \|\|/);
});
test('new controls have rich Tips, 44px targets, no native titles, selects or text below 12px', () => {
  const source = read('components/LayersPanel.tsx');
  assert.match(source, /min-h-11 min-w-11/); assert.match(source, /<Tip/);
  assert.doesNotMatch(source, /<select\b|<[a-z]\w*[^>]*\stitle=/);
  for (const match of source.matchAll(/text-\[(\d+)px\]/g)) assert.ok(Number(match[1]) >= 12);
  assert.match(read('components/ImageDisplay.tsx'), /tooltip="Split into layers"/);
});
test('phase 1 image cache upload order and default model remain unchanged', () => {
  const history = read('services/historyService.ts');
  assert.ok(history.indexOf('await cacheImageFromBase64(') < history.indexOf('const uploaded = await uploadGenerationImage('));
  assert.match(read('App.tsx'), /const DEFAULT_MODEL_ID = 'openai-2.5'/);
  assert.match(read('services/imageCache.ts'), /key.includes\(':layer:'\)/);
  assert.match(read('functions/src/paidDelivery.ts'), /prefix: "billing-creative-deliveries\/"/);
});
test('focused creative layers regression file runs in npm test', () => {
  assert.ok(JSON.parse(read('package.json')).scripts.test.includes(' tests/creative-layers.test.mjs '));
});

test('split appends an independent Layers version with source raster unchanged, undo removes it, history retains it', async () => {
  const original = { id: 'source', number: 1, type: 'generation', label: 'Mark I', timestamp: 1,
    imageData: 'synthetic-raster-bytes', imageUrl: 'https://synthetic.invalid/source.png', mimeType: 'image/png' };
  const generation = { id: 'g', versions: [original], currentVersionIndex: 0 };
  const before = JSON.stringify(generation);
  const set = layerSet();
  const next = layers.applyLayerSet(generation, 'source', set, 'new-layers');
  assert.equal(JSON.stringify(generation), before); assert.equal('layers' in original, false);
  assert.equal(next.versions.length, 2); assert.equal(next.currentVersionIndex, 1);
  const version = next.versions[1];
  assert.equal(version.imageData, original.imageData); assert.equal(version.imageUrl, original.imageUrl);
  assert.equal(version.label, 'Layers'); assert.equal(version.parentVersionId, 'source');
  set.layers[0].name = 'Changed later'; assert.equal(version.layers.layers[0].name, 'Background');
  assert.deepEqual(plain(layers.undoLayerVersion(next, version.id)), generation);
  const edited = layers.applyLayerSet(next, version.id, { ...version.layers, layers: version.layers.layers.map(l => ({ ...l, visible: false })) });
  assert.equal(edited.versions.length, 2); assert.equal(next.versions[1].layers.layers[0].visible, true);
  const repeated = layers.applyLayerSet(next, version.id, version.layers, 'second-split', true);
  assert.equal(repeated.versions.length, 3); assert.equal(repeated.versions[2].parentVersionId, version.id);
  const app = read('App.tsx'); assert.match(app, /applyLayerSet\(source, versionId, layers, crypto.randomUUID\(\), createVersion\)/);
  assert.match(app, /layerCacheKey\(generationId, selected.id, layer.id\)/);
  assert.match(app, /undoLayerVersion\(current, pending.versionId\)/);
});
test('layer blob cache survives a Storage block after reload and keys each version independently', async () => {
  const blob = new Blob(['synthetic png'], { type: 'image/png' });
  const source = read('services/imageCache.ts');
  const helpers = source.slice(source.indexOf('export const layerCacheKey'));
  const exports = {};
  let network = 0; const cache = new Map();
  const context = { exports, Blob, fetch: async () => { network++; throw new Error('blocked'); },
    buildImageCacheKey: (g, v) => g + ':' + v,
    getCachedBlobByKey: async key => cache.get(key), cacheBlobByKey: async (key, value) => cache.set(key, value) };
  const compiled = ts.transpileModule(helpers, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(compiled, context);
  cache.set(exports.layerCacheKey('g', 'new-version', 'layer-0'), blob);
  assert.equal(await exports.getLayerBlob('g', 'new-version', { id: 'layer-0', imageUrl: 'https://synthetic.invalid' }), blob);
  assert.equal(network, 0);
  await assert.rejects(exports.getLayerBlob('g', 'source', { id: 'layer-0', imageUrl: 'https://synthetic.invalid' }), /Storage/);
  assert.equal(network, 1);
});

test('funded split uses the credits callable and rich exact-price refund confirmation without a key limitation', async () => {
  const panel = read('components/LayersPanel.tsx');
  assert.doesNotMatch(panel, /Splitting into layers needs your own Gemini key|if \(route === 'credits'\) \{ setError/);
  assert.match(panel, /Credits returned if layers are unusable/);
  assert.match(panel, /Charged for the requested count/);
  assert.match(panel, /onChange\(generation.id, version.id, layerSet, true, result.balanceMilliCredits\)/);
  let calls = 0;
  const service = load('services/creativeActionService.ts', { 'firebase/functions': { httpsCallable: (_functions, name) => {
    assert.equal(name, 'creativeActionWithCredits'); return async () => { calls++; return { data: { kind: 'split_layers' } }; };
  } }, './firebase': { ensureAppCheckToken: async () => {} }, './imageCache': {}, './layerService': layers }, { AbortController });
  assert.equal((await service.runCreativeAction({ route: 'credits', request: { kind: 'split_layers' }, signal: new AbortController().signal })).kind, 'split_layers');
  assert.equal(calls, 1);
});

test('funded layer result persists a new undoable version even when layer fetch or cache seeding fails', async () => {
  const app = read('App.tsx');
  const code = app.slice(app.indexOf('  const handleLayersChange ='), app.indexOf('  const handleCreativeResult:'));
  for (const failure of ['fetch', 'cache', 'none']) {
    const original = { id: 'g', versions: [{ id: 'v', number: 1, imageData: 'synthetic', imageUrl: 'https://synthetic.invalid/source', mimeType: 'image/png' }], currentVersionIndex: 0 };
    const before = JSON.stringify(original), exports = {}, currentGenerationRef = { current: original }, historyRef = { current: [original] }, layerUndoRef = { current: null };
    let persisted, cached = 0, balance = { balanceMilliCredits: 20000, balanceCredits: 20 };
    vm.runInNewContext(ts.transpileModule(code + '\nexports.deliver = handleLayersChange;', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
      exports, currentGenerationRef, historyRef, layerUndoRef, crypto: webcrypto, user: null, console: { warn: () => {} },
      setBillingState: update => { balance = update(balance); }, billingService: { clearCache: () => {} },
      applyLayerSet: layers.applyLayerSet, layerCacheKey: (g, v, l) => `${g}:${v}:${l}`,
      getLayerBlob: async () => { if (failure === 'fetch') throw Error('offline'); return new Blob(['synthetic']); },
      cacheBlobByKey: async key => { assert.ok(!key.startsWith('g:v:')); if (failure === 'cache') throw Error('offline cache'); cached++; },
      setHistory: () => {}, setCurrentGeneration: () => {}, historyService: { updateGeneration: async (_, next) => { persisted = next; } },
    });
    await exports.deliver('g', 'v', layerSet(), true, 12000);
    assert.equal(balance.balanceMilliCredits, 12000); assert.equal(balance.balanceCredits, 12);
    assert.equal(JSON.stringify(original), before); assert.equal(persisted.versions.length, 2);
    assert.equal(persisted.versions[1].imageData, 'synthetic'); assert.equal(persisted.versions[1].layers.layers.length, 4);
    assert.equal(layerUndoRef.current.versionId, persisted.versions[1].id);
    assert.equal(cached, failure === 'none' ? 4 : 0);
    assert.deepEqual(plain(layers.undoLayerVersion(persisted, persisted.versions[1].id)), original);
  }
});

for (const [sourceWidth, sourceHeight, width, height] of [[2048, 2048, 1024, 1024], [2048, 1152, 1008, 567], [1536, 2048, 1344, 1792]]) {
  test(`production split handler preserves ${sourceWidth}x${sourceHeight} composite with ${width}x${height} layer canvas through preview, PPTX and Build`, async () => {
    const panel = read('components/LayersPanel.tsx');
    const handler = panel.slice(panel.indexOf('  const start ='), panel.indexOf('  const download ='));
    const original = { id: 'g', versions: [{ id: 'v', number: 1, imageData: 'unchanged-source', mimeType: 'image/png', aspectRatio: `${sourceWidth}:${sourceHeight}` }], currentVersionIndex: 0 };
    const before = JSON.stringify(original), outputs = [0, 1, 2].map(i => sample(i, { width, height }));
    let saved, changed;
    const exports = {};
    vm.runInNewContext(ts.transpileModule(handler + '\nexports.start = start;', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
      exports, route: 'credits', armed: true, source: { current: { width: sourceWidth, height: sourceHeight, source: {} } },
      key: 'g:v', count: 3, size: '1K', generation: original, version: original.versions[0], abort: {}, AbortController,
      setError: () => {}, setArmed: () => {}, Date,
      creativeJobStore: { begin: () => ({ idempotencyKey: 'synthetic-request' }), set: () => {}, accept: () => true },
      execute: async () => ({ outputs, balanceMilliCredits: 12000 }),
      onChange: async (g, v, set, createVersion) => {
        assert.equal(g, 'g'); assert.equal(v, 'v'); assert.equal(createVersion, true);
        saved = set; changed = layers.applyLayerSet(original, v, set, 'new', createVersion);
      },
    });
    await exports.start();
    assert.ok(saved, 'handler delivers result');
    assert.equal(saved.sourceWidth, width); assert.equal(saved.sourceHeight, height);
    assert.equal(JSON.stringify(original), before);
    assert.equal(changed.versions[1].imageData, original.versions[0].imageData);
    assert.deepEqual(plain(layers.undoLayerVersion(changed, 'new')), original);
    assert.deepEqual(plain(saved.layers.map(l => l.name)), ['Background', 'Subject 1', 'Text and lettering']);
    assert.match(panel, /aspectRatio: `\$\{set.sourceWidth\}\/\$\{set.sourceHeight\}`/);
    const rgba = new Uint8Array(width * height * 4);
    for (let y = Math.floor(height / 4); y < Math.floor(height * 3 / 4); y++) {
      for (let x = width / 4; x < width * 3 / 4; x++) rgba[(y * width + x) * 4 + 3] = 255;
    }
    const bounds = layers.alphaBounds(rgba, width, height);
    const steps = layers.layersToBuildSteps(saved.layers, { 'synthetic-request-1': bounds, 'synthetic-request-2': bounds });
    assert.equal(steps.length, 2);
    assert.equal(steps[0].shapes[0].points[0].x, 0.25);
    assert.equal(steps[0].shapes[0].points[0].y, Math.floor(height / 4) / height);
    const pictures = [], layouts = [];
    class Pptx { defineLayout(layout) { layouts.push(layout); } addSlide() { return { addImage: image => pictures.push(image) }; } async write() { return new Blob(['pptx']); } }
    class Reader { readAsDataURL() { this.result = 'data:image/png;base64,synthetic'; this.onload(); } }
    const exporter = load('services/documentExportService.ts', { './layerService': layers, './imageCache': { getLayerBlob: async () => new Blob(['synthetic']) },
      './batchExportService': {}, jszip: { default: JSZip }, pptxgenjs: { default: Pptx } }, { FileReader: Reader });
    await exporter.buildLayeredPowerPoint('g', 'new', saved);
    assert.equal(layouts[0].height, 10 * height / width);
    assert.equal(pictures.length, 3);
    for (const image of pictures) assert.deepEqual([image.x, image.y, image.w, image.h], [0, 0, 10, 10 * height / width]);
  });
}
