import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
function load(path, dependencies = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(read(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, console, TextEncoder, ...globals, require: name => { if (name in dependencies) return dependencies[name]; throw Error(name); } });
  return exports;
}
const edit = load('services/editActionService.ts');
const api = load('services/brandLockService.ts', { './editActionService': edit });
const caps = load('functions/src/geminiImageCapabilities.ts');
const normalizer = load('functions/src/legacyModelNormalizer.ts');
const presets = load('utils/toolbarPresetUtils.ts', { '../services/brandLockService': api, '../utils/legacyModelNormalizer': normalizer });
const settings = { enabled: true, includePalette: true, includeFonts: true, referenceIds: [] };
test('Brand Lock exact active palette, structured and design-doc fonts change with active selection', () => {
  const colors = [{ id: 'a', colors: ['#abcdef', '#001122'] }, { id: 'b', colors: ['#123456'] }];
  const styles = [{ id: 'a', fonts: ['Acme Sans'], description: 'Fonts: Acme Serif' }, { id: 'b', description: 'Fonts: Other Sans' }];
  const config = { colorSchemeId: 'a', visualStyleId: 'a', customInstructions: 'Fonts: Design Doc Sans' };
  const active = api.activeBrand(config, colors, styles);
  assert.deepEqual(plain(active), { colors: ['#ABCDEF', '#001122'], fonts: ['Acme Sans', 'Acme Serif', 'Design Doc Sans'] });
  const block = api.brandLockBlock(settings, active.colors, [...active.fonts, 'Safe\nFont']);
  for (const name of [...active.colors, ...active.fonts, 'Safe Font']) assert.ok(block.includes(name));
  assert.ok(!block.includes('\u0000')); assert.ok(block.length <= 2000);
  const changed = api.activeBrand({ ...config, colorSchemeId: 'b', visualStyleId: 'b' }, colors, styles);
  assert.notEqual(api.brandLockBlock(settings, changed.colors, changed.fonts), block);
  assert.throws(() => api.brandLockBlock(settings, [], ['x'.repeat(2100)]), /2000/);
  const app = read('App.tsx'), display = read('components/ImageDisplay.tsx'), panel = read('components/ControlPanel.tsx');
  assert.match(app, /activeBrand\(config, brandColors, visualStyles\)/);
  assert.match(app, /activeColors=\{activeBrandData.colors\} activeFonts=\{activeBrandData.fonts\}/);
  assert.match(display, /colors=\{activeColors \?\?/); assert.match(display, /fonts=\{activeFonts \?\?/);
  assert.match(panel, /isBrandLockModel\(selectedModel\).*<BrandLockControl/);
});
test('generation and edits count every image: 14 total allowed, 15 refused without truncation', () => {
  for (const n of [0, 1, 13, 14]) assert.equal(api.referenceCapacity(n).remaining, 14 - n);
  for (const [count, source, mask] of [[14, 0, 0], [13, 1, 0], [12, 1, 1]]) assert.equal(api.referenceCapacity(count, source, mask).remaining, 0);
  for (const [count, source, mask] of [[15, 0, 0], [14, 1, 0], [13, 1, 1]]) assert.throws(() => api.referenceCapacity(count, source, mask), /14 total/);
  caps.assertNb3InputImageCount(14); assert.throws(() => caps.assertNb3InputImageCount(15));
});
test('presets round-trip only flags and ids, sanitize bytes, support legacy and unavailable references', () => {
  const lock = { ...settings, referenceIds: [{ id: 'g:v', source: 'generation', generationId: 'g', versionId: 'v', base64Data: 'private', imageData: 'private', imageUrl: 'data:image/png;base64,YQ==' }] };
  const saved = presets.sanitizeToolbarPreset({ id: 'preset', name: 'Brand', brandLock: lock });
  const serialized = JSON.stringify(saved);
  assert.doesNotMatch(serialized, /base64Data|imageData|data:/);
  const loaded = presets.sanitizeToolbarPreset(JSON.parse(serialized));
  assert.deepEqual(plain(loaded.brandLock), plain(api.normalizeBrandLock(lock)));
  assert.equal(presets.presetToolbarDiffersFromSnapshot(saved, loaded), false);
  assert.equal(presets.presetToolbarDiffersFromSnapshot(saved, { ...loaded, brandLock: api.emptyBrandLock() }), true);
  assert.equal(presets.presetToolbarDiffersFromSnapshot({ id: 'old', name: 'Legacy' }, {}), false);
  assert.equal(api.resolveBrandReference(loaded.brandLock.referenceIds[0], []), null);
  assert.equal(api.normalizeBrandLock().enabled, false);
});
test('local palette quantization tolerates neutral backgrounds, transparency and antialiasing without network', () => {
  let network = 0;
  const local = load('services/brandLockService.ts', { './editActionService': edit }, { fetch: () => { network++; throw Error('network'); }, callable: () => { network++; } });
  const pixels = rgb => new Uint8Array(Array.from({ length: 100 }, () => [...rgb, 255]).flat());
  assert.equal(local.checkPalettePixels(pixels([255, 0, 0]), ['#FF0000']).status, 'on-palette');
  assert.deepEqual(plain(local.checkPalettePixels(pixels([255, 0, 0]), ['#00FF00', '#EE0000'])), { status: 'on-palette' });
  assert.deepEqual(plain(local.checkPalettePixels(pixels([255, 0, 0]), ['#00FF00', '#0000FF'])), { status: 'off-palette', hex: '#FF0000', nearest: '#00FF00' });
  for (const n of [0, 128, 255]) assert.equal(local.checkPalettePixels(pixels([n, n, n]), ['#FF0000']).status, 'on-palette');
  assert.equal(local.checkPalettePixels(new Uint8Array([255, 0, 0, 0]), ['#0000FF']).status, 'on-palette');
  assert.equal(network, 0);
});
test('references downscale to 2048, reject oversize bytes, and retain all N inputs', async () => {
  const canvases = []; let closed = 0, outputSize = 10;
  const downscale = load('services/brandLockService.ts', { './editActionService': edit }, {
    createImageBitmap: async () => ({ width: 4096, height: 2048, close: () => closed++ }),
    document: { createElement: () => { const canvas = { getContext: () => ({ drawImage() {}, fillRect() {} }), toDataURL: () => 'data:image/png;base64,' + 'A'.repeat(outputSize) }; canvases.push(canvas); return canvas; } },
  });
  for (const n of [0, 1, 13, 14]) {
    const payload = await downscale.prepareBrandLock({ ...settings, referenceIds: Array.from({ length: n }, (_, i) => ({ id: String(i), source: 'upload' })) }, ['#abcdef'], ['Acme Sans'], async () => ({ type: 'image/png' }));
    assert.equal(payload.references.length, n); assert.match(payload.block, /#ABCDEF/);
  }
  assert.ok(canvases.every(c => c.width === 2048 && c.height === 1024)); assert.equal(closed, 28);
  outputSize = 7_500_001;
  await assert.rejects(downscale.downscaleBrandReference({ type: 'image/png' }), /too large/);
  await assert.rejects(downscale.downscaleBrandReference({ type: 'text/plain' }), /PNG/);
  let reads = 0; assert.equal(await downscale.prepareBrandLock(api.emptyBrandLock(), [], [], async () => { reads++; }), undefined); assert.equal(reads, 0);
});
test('lock-off golden prompt identity and edit wiring use F2 recolor and new-version callback', () => {
  const original = 'Exact original prompt\nwith spacing  ';
  assert.equal(api.appendBrandLock(original), original);
  assert.equal(api.brandLockBlock(api.emptyBrandLock(), ['#ABCDEF'], ['Acme Sans']), '');
  assert.throws(() => api.appendBrandLock('x'.repeat(1999), { block: 'brand', references: [] }, 2000), /2000/);
  const panel = read('components/EditPanel.tsx');
  assert.match(panel, /perform\(\{ action: 'recolor', hex: paletteCheck.nearest \}\)/);
  assert.match(panel, /await onResult\?\.\(generation.id, version.id, result/);
  assert.match(panel, /if \(lock\).*request.params.prompt = appendBrandLock/);
  assert.match(panel, /referenceCapacity\(brandLockControl.settings.referenceIds.length, 1, mask/);
  for (const file of ['components/BrandLockControl.tsx']) {
    const source = read(file); assert.doesNotMatch(source, /<(?:button|input|span|div)[^>]*\btitle=/);
    assert.doesNotMatch(source, /text-\[(?:[0-9]|1[01])px\]/); assert.match(source, /<Tip/); assert.match(source, /min-h-11 min-w-11/);
  }
});

test('real App JSX sends changing active brand props through ControlPanel and ImageDisplay to EditPanel', () => {
  const source = read('App.tsx');
  const ast = ts.createSourceFile('App.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const production = new Map();
  const visit = node => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && ['ControlPanel', 'ImageDisplay'].includes(node.tagName.getText(ast))) {
      const attrs = node.attributes.properties.filter(attr => ts.isJsxAttribute(attr) && ['brandLockControl', 'activeColors', 'activeFonts', 'prepareBrandLock'].includes(attr.name.getText(ast)));
      if (attrs.length) production.set(node.tagName.getText(ast), attrs.map(a => a.getText(ast)).join(' '));
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.equal(production.size, 2);
  const initializer = source.match(/const activeBrandData = ([^;]+);/)[1];
  const getProps = config => {
    const exports = {};
    const jsx = `const activeBrandData = ${initializer}; exports.toolbar = <ControlPanel ${production.get('ControlPanel')} />; exports.display = <ImageDisplay ${production.get('ImageDisplay')} />;`;
    vm.runInNewContext(ts.transpileModule(jsx, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React } }).outputText, {
      exports, React: { createElement: (_component, props) => props }, ControlPanel: {}, ImageDisplay: {}, useMemo: fn => fn(), activeBrand: api.activeBrand,
      config, brandColors: [{ id: 'a', colors: ['#abcdef'] }, { id: 'b', colors: ['#123456'] }], visualStyles: [{ id: 'a', description: 'Fonts: Active Sans' }, { id: 'b', fonts: ['Structured Serif'], description: 'Fonts: Other Sans' }],
      brandLock: settings, setBrandLock() {}, brandCandidates: [], folders: [], uploadBrandReference() {}, prepareActiveBrandLock() {},
    });
    return exports;
  };
  const before = getProps({ colorSchemeId: 'a', visualStyleId: 'a', customInstructions: 'Fonts: Design Doc Sans' });
  const after = getProps({ colorSchemeId: 'b', visualStyleId: 'b', customInstructions: 'Fonts: New Doc Serif' });
  assert.deepEqual(plain(before.display.activeColors), ['#ABCDEF']);
  assert.deepEqual(plain(after.display.activeColors), ['#123456']);
  assert.deepEqual(plain(after.display.activeFonts), ['Structured Serif', 'Other Sans', 'New Doc Serif']);
  for (const props of [before, after]) {
    assert.deepEqual(plain(props.toolbar.brandLockControl.colors), plain(props.display.activeColors));
    assert.deepEqual(plain(props.toolbar.brandLockControl.fonts), plain(props.display.activeFonts));
  }
  assert.notEqual(api.brandLockBlock(settings, before.display.activeColors, before.display.activeFonts), api.brandLockBlock(settings, after.display.activeColors, after.display.activeFonts));
  // This source path is the production EditPanel hand-off, checked above for
  // fallback compatibility and here for active selection precedence.
  assert.match(read('components/ImageDisplay.tsx'), /<EditPanel[^>]*[\s\S]*?colors=\{activeColors \?\?[^\n]+[\s\S]*?fonts=\{activeFonts \?\?/);
});

test('production preset save and update persist normalized settings without image bytes', async () => {
  const writes = [];
  const service = load('services/presetService.ts', { './authService': { authService: { updateUserPreferences: async (_uid, preferences) => writes.push(plain(preferences)) } } }, { crypto: { randomUUID: () => 'synthetic-preset' } }).presetService;
  const lock = api.normalizeBrandLock({ ...settings, referenceIds: [{ id: 'g:v', generationId: 'g', versionId: 'v', source: 'generation', base64Data: 'bytes' }] });
  const user = { id: 'synthetic-owner', preferences: {} };
  const saved = await service.savePreset(user, 'Brand', { brandLock: lock });
  const loaded = presets.sanitizeToolbarPresetList(writes[0].presets)[0];
  assert.deepEqual(plain(loaded.brandLock), plain(lock));
  await service.updatePreset({ ...user, preferences: { presets: saved.presets } }, loaded.id, { brandLock: api.normalizeBrandLock({ ...lock, includePalette: false }) });
  assert.equal(writes[1].presets[0].brandLock.includePalette, false);
  assert.doesNotMatch(JSON.stringify(writes), /base64Data|imageData|data:/);
});


test('aggregate input and serialized callable budget includes actual source and mask', () => {
  const part = length => ({ base64Data: 'A'.repeat(length) });
  api.assertBrandInputBudget([part(4_500_000), part(4_500_000)]);
  assert.throws(() => api.assertBrandInputBudget([part(4_500_000), part(4_500_001)]), /Combined input/);
  api.assertBrandInputBudget(Array(14).fill(part(api.BRAND_REFERENCE_BASE64_BUDGET)));
  api.assertBrandInputBudget([], 'x'.repeat(9_499_998));
  assert.throws(() => api.assertBrandInputBudget([], 'x'.repeat(9_499_999)), /Combined input/);
  assert.throws(() => api.assertBrandInputBudget([], '漢'.repeat(3_200_000)), /Combined input/);
  assert.match(read('components/EditPanel.tsx'), /assertBrandInputBudget\(\[request.source, .*request.params.mask.*request.references/);
});

test('uploaded preset ids resolve after reload through production upload and resolver functions', async () => {
  const source = read('App.tsx');
  const uploadBody = source.slice(source.indexOf('  const uploadBrandReference ='), source.indexOf('  const prepareActiveBrandLock'));
  const resolveBody = source.slice(source.indexOf('  const resolveBrandBlob ='), source.indexOf('  const uploadBrandReference'));
  const db = new Map(), storedPresets = [];
  const globals = {
    crypto: { randomUUID: () => 'synthetic-upload' }, Blob, Uint8Array, atob,
    brandUploadOwner: 'synthetic-owner', history: [],
    downscaleBrandReference: async () => ({ base64Data: 'YQ==', mimeType: 'image/png' }),
    persistBrandUpload: api.persistBrandUpload, brandUploadCacheKey: api.brandUploadCacheKey,
    cacheBlobByKey: async (key, blob) => db.set(key, blob), getCachedBlobByKey: async key => db.get(key) || null,
    setBrandUploads() {}, resolveBrandReference: api.resolveBrandReference, getVersionOriginalBlob: () => { throw Error('unexpected history'); },
  };
  const evaluate = code => {
    const exports = {};
    vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, ...globals });
    return exports;
  };
  const candidate = await evaluate(uploadBody + '; exports.upload = uploadBrandReference;').upload({ name: 'Synthetic.png' });
  assert.equal(candidate.ref.source, 'upload');
  assert.doesNotMatch(candidate.label, /session/i);
  const presetService = load('services/presetService.ts', { './authService': { authService: { updateUserPreferences: async (_uid, preferences) => storedPresets.push(plain(preferences)) } } }, { crypto: { randomUUID: () => 'synthetic-preset' } }).presetService;
  await presetService.savePreset({ id: 'synthetic-owner', preferences: {} }, 'Brand', { brandLock: api.normalizeBrandLock({ ...settings, referenceIds: [candidate.ref] }) });
  const json = JSON.stringify(storedPresets[0]); assert.doesNotMatch(json, /base64Data|imageData|data:/);
  const loaded = presets.sanitizeToolbarPresetList(JSON.parse(json).presets)[0];
  // Fresh production resolver has no in-memory upload map after page reload.
  const reloaded = evaluate(resolveBody + '; exports.resolve = resolveBrandBlob;');
  const blob = await reloaded.resolve(loaded.brandLock.referenceIds[0]);
  assert.equal(await blob.text(), 'a');
  assert.ok([...db.keys()][0].startsWith('__brand_upload__|synthetic-owner|'));
  const missing = { ...candidate.ref, id: 'missing-upload' };
  await assert.rejects(reloaded.resolve(missing), /unavailable on this device/);
  assert.match(source, /brandLock.referenceIds.filter\(ref => ref.source === 'upload'\)/);
  assert.match(read('services/imageCache.ts'), /!key.startsWith\(RESERVED_KEY_PREFIX\)/);
  await assert.rejects(api.persistBrandUpload('owner', candidate.ref, blob, { write: async () => {}, read: async () => null }), /Could not save/);
});


test('large references re-encode and progressively shrink to the fourteen-image budget', async () => {
  let encodes = 0;
  const canvases = [];
  const downscale = load('services/brandLockService.ts', { './editActionService': edit }, {
    createImageBitmap: async () => ({ width: 4096, height: 4096, close() {} }),
    document: { createElement: () => {
      const canvas = { getContext: () => ({ drawImage() {}, fillRect() {} }), toDataURL(mime) { encodes++; return `data:${mime};base64,` + 'A'.repeat(mime === 'image/png' ? 8_000_000 : Math.round(this.width * this.height)); } };
      canvases.push(canvas); return canvas;
    } },
  });
  const payload = await downscale.prepareBrandLock({ ...settings, referenceIds: Array.from({ length: 14 }, (_, i) => ({ id: String(i), source: 'upload' })) }, [], [], async () => ({ type: 'image/png' }));
  assert.equal(payload.references.length, 14);
  assert.ok(payload.references.every(ref => ref.mimeType === 'image/jpeg' && ref.base64Data.length <= api.BRAND_REFERENCE_BASE64_BUDGET));
  api.assertBrandInputBudget(payload.references);
  assert.ok(encodes > 28); assert.ok(canvases.every(canvas => canvas.width <= 2048 && canvas.height <= 2048));
});
