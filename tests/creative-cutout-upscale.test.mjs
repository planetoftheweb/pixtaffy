import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
const sharp = createRequire(import.meta.url)('../functions/node_modules/sharp');
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
function load(path, deps = {}, globals = {}, extra = '') {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(read(path) + extra, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, Blob, Uint8Array, ArrayBuffer, Date, console, crypto: webcrypto, structuredClone, ...globals,
      require: name => { if (name in deps) return deps[name]; throw Error('Missing mock ' + name); } });
  return exports;
}
const capabilities = load('functions/src/geminiImageCapabilities.ts');
const normalizer = load('functions/src/legacyModelNormalizer.ts');
const pricing = load('functions/src/pricing.ts', { './legacyModelNormalizer': normalizer, './geminiImageCapabilities': capabilities });
const billing = load('services/billingService.ts', {
  '../utils/geminiImageCapabilities': capabilities, '../utils/legacyModelNormalizer': normalizer, './assistRequestKey': {}, './aiAssistGuard': {}, 'firebase/firestore': {}, 'firebase/functions': {}, './firebase': {},
});
const prompts = load('services/editActionService.ts');
const ratios = load('services/aspectRatioService.ts', { '../utils/geminiImageCapabilities': capabilities, '../utils/legacyModelNormalizer': normalizer, '../constants': { ASPECT_RATIOS: [] } });
const layers = load('services/layerService.ts', { './aspectRatioService': ratios });
test('every creative action and size uses the existing client/server price tiers and exact BYOK estimates', () => {
  for (const kind of ['edit_object', 'cutout', 'upscale']) for (const imageSize of kind === 'upscale' ? ['2K', '4K'] : ['1K', '2K']) {
    assert.equal(billing.getCreativeActionMillicredits(kind, { imageSize }), pricing.creativePrice(kind, { imageSize }).milliCredits);
    assert.equal(pricing.creativePrice(kind, { imageSize }).milliCredits, imageSize === '4K' ? 3000 : 2000);
  }
  assert.equal(prompts.creativeActionPriceLabel('key', '2K'), '$0.0504'); assert.equal(prompts.creativeActionPriceLabel('key', '4K'), '$0.113');
  assert.equal(prompts.creativeActionPriceLabel('credits', '1K'), '2 credits');
});
const source = { id: 'source', number: 1, type: 'generation', imageData: 'original', imageUrl: 'data:image/png;base64,eA==', mimeType: 'image/png', modelId: 'openai-2.5' };
const generation = { id: 'synthetic', versions: [source], currentVersionIndex: 0 };
const output = { index: 0, imageUrl: 'https://synthetic.invalid/result.png', storagePath: 'users/synthetic/history/synthetic/edit.png', width: 1024, height: 1024, mimeType: 'image/png', hasAlpha: true };
test('edit, cutout and upscale append independent NB3 versions from GPT source, retain metadata and undo', () => {
  for (const action of ['edit', 'recolor', 'font', 'remove', 'cutout', 'upscale']) {
    const before = JSON.stringify(generation);
    const result = layers.applyEditResult(generation, 'source', output, { action, hex: '#ABCDEF', font: 'Mona Sans' }, 'new-version');
    assert.equal(JSON.stringify(generation), before); assert.equal(result.versions.length, 2); assert.equal(result.currentVersionIndex, 1);
    assert.equal(result.versions[1].hasAlpha, true); assert.equal(result.versions[1].imageData, ''); assert.equal(result.versions[1].modelId, 'gemini-nano-banana-3');
    assert.equal(result.versions[1].editMetadata.font, 'Mona Sans'); assert.equal(result.versions[1].parentVersionId, 'source');
    assert.deepEqual(plain(layers.undoEditVersion(result, 'new-version')), generation);
  }
});
test('creative versions pass canonical source and target ratios to the real Whole image refine pipeline', async () => {
  const app = read('App.tsx');
  const code = app.slice(app.indexOf('  const runRefineOn ='), app.indexOf('  const handleRefine ='));
  for (const scenario of [
    { action: 'edit', sourceRatio: '4:3', width: 2048, height: 1536, expected: '4:3' },
    { action: 'remove', sourceRatio: '16:9', width: 2048, height: 1152, expected: '16:9' },
    { action: 'cutout', sourceRatio: '4:3', width: 1024, height: 1024, expected: '1:1' },
    { action: 'cutout', sourceRatio: '4:3', width: 2048, height: 1536, expected: '4:3' },
    { action: 'upscale', sourceRatio: '4:3', width: 4096, height: 3072, expected: '4:3' },
    { action: 'upscale', sourceRatio: '21:9', width: 4096, height: 1755, expected: '21:9' },
    { action: 'edit', sourceRatio: '16:9', width: 1536, height: 864, expected: '16:9' },
    { action: 'edit', sourceRatio: '16:9', width: 2048, height: 1153, expected: '16:9' },
    { action: 'edit', sourceRatio: undefined, width: 2048, height: 1536, expected: '4:3' },
    { action: 'edit', sourceRatio: '2048:1536', width: 2048, height: 1536, expected: '4:3' },
  ]) {
    const original = { ...generation, config: { aspectRatio: scenario.sourceRatio || '4:3' }, versions: [{ ...source, aspectRatio: scenario.sourceRatio }] };
    const next = layers.applyEditResult(original, source.id, { ...output, ...scenario }, { action: scenario.action }, 'result');
    const version = next.versions[1];
    assert.equal(version.aspectRatio, scenario.expected);
    assert.equal(original.versions.length, 1);
    const requests = [], exports = {};
    const config = { aspectRatio: '1:1' };
    vm.runInNewContext(ts.transpileModule(code + '\nexports.refine = runRefineOn;', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
      exports, user: { preferences: {} }, getActiveApiKey: () => ({}), folders: [], INBOX_FOLDER_ID: 'inbox',
      mergeFolderInstructionsWithSystemPrompt: () => '', selectedModel: 'gemini-nano-banana-3', aspectRatios: [], config,
      ...ratios, setConfig: () => {}, context: {}, geminiImageOptions: {},
      refineGraphic: async (...args) => { requests.push(args); return {}; },
      addRefinementVersion: async g => g, applyGenerationSnapshot: () => {},
      historyService: { updateGeneration: async () => {}, getHistory: async () => [] }, replaceHistorySnapshots: () => {},
    });
    await exports.refine(next, version, 'Keep the composition and improve the lighting');
    assert.equal(requests.length, 1);
    assert.equal(requests[0][2].aspectRatio, scenario.expected);
    assert.equal(requests[0][7], scenario.expected);
    assert.equal(requests[0][0].imageUrl, output.imageUrl);
  }
});

test('billed result persists, selects, retains recovery URLs and supports undo when Storage or cache is blocked', async () => {
  const app = read('App.tsx');
  const code = app.slice(app.indexOf('  const handleCreativeResult:'), app.indexOf('  const handleToggleStarred'));
  for (const failure of ['network', 'http', 'blob', 'cache', 'none']) {
    const events = [], exports = {};
    const original = { ...generation, config: { aspectRatio: '4:3' } };
    const currentGenerationRef = { current: original }, historyRef = { current: [original] }, layerUndoRef = { current: null };
    let balance = { balanceMilliCredits: 10000, balanceCredits: 10 }, persisted;
    vm.runInNewContext(ts.transpileModule(code + '\nexports.deliver = handleCreativeResult;', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
      exports, console: { warn: () => {} }, currentGenerationRef, historyRef, layerUndoRef, applyEditResult: layers.applyEditResult, user: null,
      setBillingState: update => { balance = update(balance); }, setHistory: () => {}, setCurrentGeneration: () => {},
      historyService: { updateGeneration: async (_, next) => { events.push('persist'); persisted = plain(next); } },
      fetch: async url => {
        events.push('fetch'); assert.equal(url, output.imageUrl);
        if (failure === 'network') throw new TypeError('Blocked synthetic Storage');
        return { ok: failure !== 'http', blob: async () => { if (failure === 'blob') throw Error('Blocked body'); return new Blob(['synthetic']); } };
      },
      cacheImageBlob: async (g, v) => { events.push('cache'); assert.equal(g, original.id); assert.equal(v, persisted.versions[1].id); if (failure === 'cache') throw Error('Cache unavailable'); },
    });
    await exports.deliver(original.id, source.id, { outputs: [output], balanceMilliCredits: 8000 }, { action: 'cutout' });
    assert.equal(balance.balanceMilliCredits, 8000); assert.equal(balance.balanceCredits, 8);
    assert.equal(persisted.versions.length, 2); assert.equal(persisted.currentVersionIndex, 1);
    assert.deepEqual(persisted.versions[0], source);
    const saved = persisted.versions[1];
    assert.equal(saved.imageUrl, output.imageUrl); assert.equal(saved.imageStoragePath, output.storagePath);
    assert.equal(saved.hasAlpha, true); assert.equal(saved.editMetadata.action, 'cutout');
    assert.equal(saved.imageData, ''); assert.equal(currentGenerationRef.current.versions[1].id, saved.id);
    assert.equal(historyRef.current[0].versions[1].id, saved.id); assert.equal(layerUndoRef.current.versionId, saved.id);
    assert.deepEqual(events.slice(0, 2), ['persist', 'fetch']);
    assert.deepEqual(plain(layers.undoEditVersion(currentGenerationRef.current, saved.id)), original);
  }
});

test('history normalizer actually reloads alpha and sanitized edit metadata', () => {
  const src = read('services/historyService.ts');
  const start = src.indexOf('const normalizeVersion ='); const end = src.indexOf('const normalizeGeneration =', start);
  const exports = {};
  vm.runInNewContext(ts.transpileModule(src.slice(start, end) + '\nexports.normalize = normalizeVersion;', { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, isFiniteNumber: Number.isFinite, normalizeLegacyModelId: x => x, normalizeLayerSet: () => undefined, makeImageUrl: () => '', toMarkLabel: () => 'Mark', generateId: () => 'id', Date });
  const restored = exports.normalize('g', 1, { ...source, hasAlpha: true, editMetadata: { action: 'cutout', target: 'cup', hex: '#ABCDEF', font: 'Inter' } }, 0);
  assert.equal(restored.hasAlpha, true); assert.equal(restored.editMetadata.font, 'Inter');
  assert.match(read('App.tsx'), /await cacheImageBlob\(generationId, selected.id, await response.blob\(\)\)/);
  assert.ok(src.indexOf('await cacheImageFromBase64(', src.indexOf('const serializeGenerationForRemote')) < src.indexOf('const uploaded = await uploadGenerationImage(', src.indexOf('const serializeGenerationForRemote')));
});
test('transparent formats and WebP encoding retain real alpha; JPEG is not produced', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 20, g: 70, b: 100, alpha: 0.5 } } }).png().toBuffer();
  const encodings = [];
  class Image { naturalWidth = 8; naturalHeight = 8; set src(_) { queueMicrotask(() => this.onload()); } }
  const document = { createElement: () => ({ getContext: () => ({ drawImage() {} }), toBlob: (cb, mime) => {
    encodings.push(mime); (mime === 'image/webp' ? sharp(png).webp().toBuffer() : Promise.resolve(png)).then(bytes => cb(new Blob([bytes], { type: mime })));
  } }) };
  const formats = load('services/imageFormatService.ts', { './historyService': {}, './versionUtils': {}, './imageConversionService': { makeImageUrl: (data, mime) => `data:${mime};base64,${data}` }, './imageSourceService': { getBlobFromImageSource: () => new Blob([png], { type: 'image/png' }) }, './imageCache': {} }, { document, Image });
  assert.equal(formats.singleDownloadOptions({ ...source, hasAlpha: true })[0].label, 'PNG (transparent)');
  assert.equal(formats.singleDownloadOptions(source)[0].label, 'PNG');
  for (const format of ['png', 'webp']) {
    const result = await formats.buildVersionBlob({ ...source, hasAlpha: true }, format);
    const meta = await sharp(Buffer.from(await result.blob.arrayBuffer())).metadata(); assert.equal(meta.hasAlpha, true);
  }
  assert.deepEqual(encodings, ['image/webp']);
  await assert.rejects(formats.buildVersionBlob({ ...source, hasAlpha: true, mimeType: 'image/jpeg' }, 'original'), /Transparent versions require PNG or WebP/);
});
test('PowerPoint embeds actual PNG alpha in the zip media without JPEG conversion', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 50, g: 80, b: 110, alpha: 0.5 } } }).png().toBuffer();
  class Image { naturalWidth = 8; naturalHeight = 8; set src(_) { queueMicrotask(() => this.onload()); } }
  class Reader { readAsDataURL(blob) { blob.arrayBuffer().then(bytes => { this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`; this.onload(); }); } }
  const document = { createElement: () => ({ getContext: () => ({ drawImage() {}, fillRect() { throw Error('Alpha must not flatten'); } }), toBlob: () => { throw Error('Alpha must not encode JPEG'); } }) };
  const docs = load('services/documentExportService.ts', { './layerService': layers, './imageCache': {}, './batchExportService': { getGenerationExportVersions: g => g.versions, getVersionOriginalBlob: async () => new Blob([png], { type: 'image/png' }) }, pptxgenjs: { default: PptxGenJS } }, { Image, FileReader: Reader, document, URL });
  const result = await docs.buildGenerationsDocumentBlob([{ versions: [{ ...source, hasAlpha: true }], config: { prompt: 'Synthetic' } }], 'pptx');
  const zip = await JSZip.loadAsync(await result.blob.arrayBuffer());
  const media = Object.values(zip.files).filter(f => !f.dir && f.name.startsWith('ppt/media/'));
  assert.equal(media.length, 1);
  const bytes = await media[0].async('nodebuffer'); assert.equal(bytes.subarray(1, 4).toString(), 'PNG'); assert.equal((await sharp(bytes).metadata()).hasAlpha, true);
});
test('UI pins mode switching, guest tips, keyboard selection, Esc, upscale confirmation, cancellation and checkerboard', () => {
  const edit = read('components/EditPanel.tsx'), overlay = read('components/SelectionOverlay.tsx'), menu = read('components/UpscaleMenu.tsx');
  for (const label of ['Whole image', 'Select', 'Describe', 'Brush masks need your own Gemini key', 'Sign in', 'Cut out']) assert.ok(edit.includes(label));
  assert.match(overlay, /tabIndex=\{0\}/); assert.match(overlay, /aria-live="polite"/); assert.match(overlay, /e.shiftKey \? 0.05 : 0.01/); assert.match(edit, /e.key !== 'Escape'/);
  assert.match(menu, /setTimeout\(\(\) => setArmed\(false\), 2500\)/); assert.match(menu, /bg-amber-100/); assert.match(menu, /Google may still bill/); assert.match(menu, /link.href = result.outputs\[0\].imageUrl/);
  assert.match(read('components/ImageDisplay.tsx'), /absolute top-4 right-4 z-40/);
  assert.match(read('components/ImageDisplay.tsx'), /version.hasAlpha \? \{ backgroundColor/);
  for (const file of ['components/EditPanel.tsx', 'components/SelectionOverlay.tsx', 'components/UpscaleMenu.tsx']) {
    const src = read(file); assert.doesNotMatch(src, /\b8K\b/); assert.doesNotMatch(src, /<[a-z][^>]*\stitle=/);
  }
});

test('IndexedDB blob roundtrip retains actual alpha bytes under the new version identity', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 0.5 } } }).png().toBuffer();
  const source = read('services/imageCache.ts');
  const code = source.slice(source.indexOf('export const cacheImageBlob ='), source.indexOf('// Returns a fresh'));
  const records = new Map(), exports = {};
  const db = { transaction: () => {
    const tx = { objectStore: () => ({ put: record => { records.set(record.key, record); queueMicrotask(() => tx.oncomplete()); }, get: key => records.get(key) }) }; return tx;
  } };
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, Date, console,
    isBrowser: () => true, openDb: async () => db, STORE_NAME: 'images', buildImageCacheKey: (g, v) => `${g}:${v}`, enforceBudget: async () => {}, promisifyRequest: async record => record });
  await exports.cacheImageBlob('generation', 'cutout-version', new Blob([png], { type: 'image/png' }));
  assert.equal(await exports.getCachedImageBlob('generation', 'source'), null);
  const restored = await exports.getCachedImageBlob('generation', 'cutout-version');
  const bytes = Buffer.from(await restored.arrayBuffer()); assert.deepEqual(bytes, png); assert.equal((await sharp(bytes).metadata()).hasAlpha, true);
});
