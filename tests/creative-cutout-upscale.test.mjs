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
const layers = load('services/layerService.ts');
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
