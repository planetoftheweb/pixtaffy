import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { webcrypto } from 'node:crypto';
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
function load(path, deps = {}, globals = {}, extra = '') {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(read(path) + extra, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, TextEncoder, crypto: webcrypto, ...globals, require: name => { if (name in deps) return deps[name]; throw Error(name); } });
  return exports;
}
const edit = load('services/editActionService.ts');
const brand = load('services/brandLockService.ts', { './editActionService': edit });
const translate = load('services/translateService.ts', { './brandLockService': brand });
const caps = load('functions/src/geminiImageCapabilities.ts');
const normalizer = load('functions/src/legacyModelNormalizer.ts');
const billing = load('services/billingService.ts', { '../utils/geminiImageCapabilities': caps, '../utils/legacyModelNormalizer': normalizer, './assistRequestKey': {}, './aiAssistGuard': {}, 'firebase/firestore': {}, 'firebase/functions': {}, './firebase': {} });
const ratios = load('services/aspectRatioService.ts', { '../utils/geminiImageCapabilities': caps, '../utils/legacyModelNormalizer': normalizer, '../constants': { ASPECT_RATIOS: [] } });
const layers = load('services/layerService.ts', { './aspectRatioService': ratios });
const items = [0, 1, 2].map(index => ({ generationId: `g${index}`, versionId: 'source', imageSize: '1K' }));

test('translate catalog suggestions in order and search by name or code', () => {
  assert.deepEqual(plain(translate.SUGGESTED_LANGUAGES), ['es', 'fr', 'de', 'pt', 'ja', 'zh-Hans']);
  assert.equal(translate.filterTranslateLanguages('japanese')[0].code, 'ja');
  assert.equal(translate.filterTranslateLanguages('zh-Hans')[0].name, 'Chinese Simplified');
  assert.equal(translate.filterTranslateLanguages('not-a-language').length, 0);
});
test('translate glossary sanitizing and bounds, prompt quotes terms and preserves brand', () => {
  assert.deepEqual(plain(translate.parseGlossary('Pix\u0000Taffy, Brand\nPixTaffy')), ['PixTaffy', 'Brand']);
  assert.throws(() => translate.parseGlossary('x'.repeat(501)));
  assert.throws(() => translate.parseGlossary(Array.from({ length: 31 }, (_, i) => `term${i}`).join(',')));
  const prompt = translate.buildTranslatePrompt('es', ['PixTaffy', 'ACME Pro']);
  for (const term of ['es', 'layout', 'fonts', 'colors', '"PixTaffy"', '"ACME Pro"']) assert.ok(prompt.includes(term));
  const lock = { block: 'Brand Lock: #ABCDEF #001122. Fonts: Mona Sans, Inter.', references: Array(13).fill({ base64Data: 'YQ==', mimeType: 'image/png' }) };
  const locked = translate.buildTranslatePrompt('ja', ['PixTaffy'], lock);
  for (const term of ['#ABCDEF', '#001122', 'Mona Sans', 'Inter']) assert.ok(locked.includes(term));
  brand.referenceCapacity(13, 1); assert.throws(() => brand.referenceCapacity(14, 1), /13 brand references/);
  assert.equal(translate.buildTranslatePrompt('es', []), translate.buildTranslatePrompt('es', [], undefined));
  assert.throws(() => translate.buildTranslatePrompt('xx', []));
});
test('translate batch estimates credits and USD at both tiers and rejects invalid totals', () => {
  for (const size of ['1K', '2K']) assert.equal(billing.getTranslateBatchTotal(3, 2, billing.getCreativeActionMillicredits('translate', { imageSize: size })), 12000);
  assert.equal(billing.getTranslateBatchTotal(3, 2, 0.0336), 0.2016);
  assert.equal(billing.getTranslateBatchTotal(3, 2, 0.0504), 0.3024);
  assert.throws(() => billing.getTranslateBatchTotal(-1, 2, 2));
});
test('translate creates one stable id per item and language, cap never silently truncates', () => {
  const rows = translate.translateRows(items, ['es', 'fr'], 'synthetic-batch');
  assert.equal(rows.length, 6); assert.equal(new Set(rows.map(row => row.idempotencyKey)).size, 6);
  assert.deepEqual(plain(rows), plain(translate.translateRows(items, ['es', 'fr'], 'synthetic-batch')));
  assert.throws(() => translate.translateRows(items, Array(7).fill('es'), 'synthetic'), /20 requests/);
});
test('translate bounded concurrency, exactly six requests and partial failures retain five successes', async () => {
  const rows = translate.translateRows(items, ['es', 'fr'], 'synthetic');
  let active = 0, peak = 0, calls = 0; const saved = [], snapshots = [];
  const result = await translate.runTranslateBatch({ rows, signal: new AbortController().signal,
    execute: async row => { active++; peak = Math.max(peak, active); calls++; await new Promise(resolve => setTimeout(resolve, 5)); active--; if (row.generationId === 'g1' && row.language === 'fr') throw Error('secret provider detail'); return row.language; },
    onResult: async (row, result) => { saved.push([row.generationId, result]); }, onProgress: rows => snapshots.push(plain(rows)),
  });
  assert.equal(calls, 6); assert.equal(peak, 2); assert.equal(saved.length, 5);
  assert.equal(result.filter(row => row.state === 'done').length, 5);
  assert.equal(result.filter(row => row.state === 'failed').length, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret/); assert.ok(snapshots.some(rows => rows.some(row => row.state === 'running')));
});
test('translate cancel keeps first success, queues nothing further and discards late results', async () => {
  const controller = new AbortController(); let calls = 0; const saved = [];
  const result = await translate.runTranslateBatch({ rows: translate.translateRows(items, ['es', 'fr'], 'synthetic'), signal: controller.signal,
    execute: async row => { calls++; if (row.language === 'fr') await new Promise(resolve => setTimeout(resolve, 15)); return row.language; },
    onResult: async (_row, result) => { saved.push(result); controller.abort(); }, onProgress() {},
  });
  assert.equal(calls, 2); assert.deepEqual(saved, ['es']);
  assert.equal(result.filter(row => row.state === 'done').length, 1); assert.equal(result.filter(row => row.state === 'cancelled').length, 5);
});
test('translate already aborted queues no calls', async () => {
  const controller = new AbortController(); controller.abort();
  const result = await translate.runTranslateBatch({ rows: translate.translateRows(items, ['es'], 'synthetic'), signal: controller.signal, execute: () => { throw Error('must not queue'); }, onResult: async () => {}, onProgress() {} });
  assert.ok(result.every(row => row.state === 'cancelled'));
});
test('translate creates immutable sibling language versions, undo and history reload retain language', () => {
  const original = { id: 'g', versions: [{ id: 'source', number: 1, imageData: 'synthetic', aspectRatio: '1:1' }], currentVersionIndex: 0 };
  const before = JSON.stringify(original);
  const output = { width: 1024, height: 1024, imageUrl: 'https://synthetic.invalid/es.png', mimeType: 'image/png' };
  const es = layers.applyEditResult(original, 'source', output, { action: 'translate', language: 'es' }, 'es-result');
  const zh = layers.applyEditResult(es, 'source', output, { action: 'translate', language: 'zh-Hans' }, 'zh-result');
  assert.equal(JSON.stringify(original), before);
  assert.equal(zh.versions[1].label, 'ES'); assert.equal(zh.versions[2].label, 'zh-Hans');
  assert.equal(zh.versions[1].parentVersionId, 'source'); assert.equal(zh.versions[2].parentVersionId, 'source');
  assert.equal(layers.undoEditVersion(zh, 'zh-result').versions.length, 2);
  const src = read('services/historyService.ts'); const start = src.indexOf('const normalizeVersion ='), end = src.indexOf('const normalizeGeneration =', start); const exports = {};
  vm.runInNewContext(ts.transpileModule(src.slice(start, end) + '\nexports.normalize = normalizeVersion;', { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, isFiniteNumber: Number.isFinite, toMarkLabel: n => `Mark ${n}`, normalizeLayerSet: () => undefined, normalizeLegacyModelId: s => s });
  assert.equal(exports.normalize('g', 1, zh.versions[2], 0).editMetadata.language, 'zh-Hans');
  assert.equal(exports.normalize('g', 1, { ...zh.versions[2], editMetadata: { action: 'translate', language: 'x'.repeat(99) } }, 0).editMetadata.language.length, 20);
});
test('browser BYOK OpenRouter typed references use actual fetch body and omit empty references', async () => {
  const bodies = [], urls = [];
  const provider = load('services/openRouterService.ts', { './brandLockService': brand, '../utils/geminiImageCapabilities': { normalizeGeminiImageSize: v => v || '1K' }, '../utils/legacyModelNormalizer': { normalizeLegacyOpenRouterSlug: s => s }, '../constants': { OPENROUTER_MODEL_PREFIX: 'openrouter:' } },
    { AbortSignal, atob, btoa, Blob, Uint8Array, createImageBitmap: async () => ({ width: 1024, height: 1024, close() {} }),
      document: { createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png;base64,YQ==' }) },
      fetch: async (_url, options) => { urls.push(_url); bodies.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ data: [{ b64_json: 'synthetic' }], choices: [{ message: { images: [{ image_url: { url: 'data:image/jpeg;base64,YQ==' } }] } }] }) }; } });
  const options = { modelSlug: 'google/gemini-nano-banana-3' };
  await provider.generateOpenRouterImage('synthetic', { aspectRatio: '1:1' }, 'synthetic-key', options);
  const lock = { block: '', references: [{ base64Data: 'YQ==', mimeType: 'image/png' }, { base64Data: 'Yg==', mimeType: 'image/jpeg' }] };
  await provider.generateOpenRouterImage('synthetic', { aspectRatio: '1:1' }, 'synthetic-key', { ...options, brandLock: lock });
  assert.equal('input_references' in bodies[0], false);
  assert.match(urls[0], /\/images$/); assert.match(urls[1], /\/chat\/completions$/);
  assert.equal(bodies[1].reasoning.effort, 'medium');
  assert.deepEqual(bodies[1].messages[0].content.slice(1), lock.references.map(ref => ({ type: 'image_url', image_url: { url: `data:${ref.mimeType};base64,${ref.base64Data}` } })));
});
test('translate UI rich tips, readable text, touch controls, amber confirm, Esc layers and nonblocking cancel', () => {
  const panel = read('components/TranslatePanel.tsx'), progress = read('components/TranslateBatchProgress.tsx');
  assert.match(panel, /bg-amber-500 text-\[#0d1117\] animate-pulse/); assert.match(panel, /timeoutMs: 2500/);
  assert.match(panel, /active === searchRef.current/); assert.match(panel, /active.blur/);
  assert.match(panel, /bg-brand-teal text-\[#0d1117\]/); assert.match(panel, /text-amber-700 dark:text-amber-400/);
  assert.match(panel, /fixed inset-x-0 bottom-0/); assert.match(panel, /flex flex-wrap/);
  for (const text of [panel, progress]) { assert.doesNotMatch(text, /<(?:button|input|textarea)[^>]*\btitle=/); assert.doesNotMatch(text, /text-\[(?:[0-9]|1[01])px\]/); assert.match(text, /min-h-11 min-w-11/); assert.match(text, /<Tip title=/); }
  assert.match(progress, /provider may still bill/); assert.doesNotMatch(progress, /aria-modal|inset-0/);
  const app = read('App.tsx'); assert.match(app, /prepareActiveBrandLock\(1\)/); assert.match(app, /buildTranslateRequest\(row/);
  assert.match(read('components/RecentGenerations.tsx'), /Translate selected/); assert.match(read('components/RecentGenerations.tsx'), /Translate folder/);
});

test('production translation result handler uses latest history for concurrent sibling delivery and repeated undo', async () => {
  const original = { id: 'g', versions: [{ id: 'source', number: 1, imageData: 'synthetic', aspectRatio: '1:1' }], currentVersionIndex: 0 };
  const historyRef = { current: [original] }, currentGenerationRef = { current: null }, layerUndoRef = { current: null }, exports = {};
  const app = read('App.tsx'), start = app.indexOf('  const handleCreativeResult:'), end = app.indexOf('  const handleToggleStarred', start);
  vm.runInNewContext(ts.transpileModule(app.slice(start, end) + '\nexports.apply = handleCreativeResult;', { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, historyRef, currentGenerationRef, layerUndoRef, applyEditResult: layers.applyEditResult, user: null,
    setBillingState() {}, setHistory() {}, setCurrentGeneration() {}, historyService: { updateGeneration: async () => {} },
    fetch: async () => ({ ok: false }),
  });
  const result = { outputs: [{ width: 1024, height: 1024, imageUrl: 'https://synthetic.invalid/translation.png', mimeType: 'image/png' }] };
  await Promise.all(['es', 'fr'].map(language => exports.apply('g', 'source', result, { action: 'translate', language })));
  assert.deepEqual(plain(historyRef.current[0].versions.map(version => version.label).slice(1)), ['ES', 'FR']);
  assert.equal(historyRef.current[0].versions[0], original.versions[0]);
  const undoStart = app.indexOf('    const undo =', app.indexOf('  const layerUndoRef'));
  const undoEnd = app.indexOf('    window.addEventListener', undoStart);
  currentGenerationRef.current = historyRef.current[0];
  vm.runInNewContext(ts.transpileModule(app.slice(undoStart, undoEnd) + '\nexports.undo = undo;', { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, historyRef, currentGenerationRef, layerUndoRef, undoEditVersion: layers.undoEditVersion, undoLayerVersion: layers.undoLayerVersion, user: null,
    setHistory() {}, setCurrentGeneration() {}, historyService: { updateGeneration: async () => {} },
  });
  const event = { ctrlKey: true, key: 'z', target: { closest: () => null }, preventDefault() {} };
  exports.undo(event); exports.undo(event);
  assert.equal(historyRef.current[0].versions.length, 1);
});

test('translation request builder preflights source plus every brand reference, off has no brand fields', () => {
  const row = translate.translateRows(items, ['es'], 'synthetic')[0], source = { base64Data: 'YQ==', mimeType: 'image/png' };
  const off = translate.buildTranslateRequest(row, source, 'credits', ['PixTaffy']);
  assert.equal(off.kind, 'translate'); assert.equal('references' in off, false); assert.equal('brandLock' in off, false);
  const references = Array(13).fill(source);
  const on = translate.buildTranslateRequest(row, source, 'key', ['PixTaffy'], { references, block: 'Brand Lock: #ABCDEF #001122; Fonts: Mona Sans, Inter' });
  assert.equal(on.references, references); assert.equal(on.source, source);
  assert.equal('prompt' in on.params, false); assert.equal('constraints' in off.params, false);
  assert.deepEqual(plain(on.params.glossary), ['PixTaffy']);
  for (const text of ['#ABCDEF', '#001122', 'Mona Sans', 'Inter']) assert.ok(on.params.constraints.includes(text));
  assert.equal(on.params.constraints.split('Brand Lock:').length, 2);
  assert.throws(() => translate.buildTranslateRequest(row, source, 'credits', [], { references: [], block: 'x'.repeat(2001) }), /Brand Lock constraints are too long for translation/);
  assert.ok(translate.buildTranslateRequest(row, source, 'credits', ['x'.repeat(500)], { references: [], block: 'y'.repeat(2000) }));
  assert.throws(() => translate.buildTranslateRequest(row, source, 'credits', [], { references: Array(14).fill(source), block: '' }), /13 brand references/);
  assert.throws(() => translate.buildTranslateRequest(row, { ...source, base64Data: 'A'.repeat(7_000_000) }, 'credits', [], { references: [{ ...source, base64Data: 'A'.repeat(3_000_000) }], block: '' }), /Combined input/);
});

for (const failure of ['provider', 'timeout', 'multiple-images']) test(`browser NB3 reference chat ${failure} is safe and makes one request`, async () => {
  let calls = 0;
  const provider = load('services/openRouterService.ts', { './brandLockService': brand, '../utils/geminiImageCapabilities': { normalizeGeminiImageSize: v => v || '1K' }, '../utils/legacyModelNormalizer': { normalizeLegacyOpenRouterSlug: s => s }, '../constants': { OPENROUTER_MODEL_PREFIX: 'openrouter:' } }, {
    AbortSignal,
    fetch: async (url, options) => {
      calls++; assert.match(url, /chat\/completions$/); assert.ok(options.signal);
      if (failure === 'timeout') throw Object.assign(new Error('private payload'), { name: 'TimeoutError' });
      return { ok: failure !== 'provider', json: async () => ({ error: { message: 'private payload' }, choices: [{ message: { images: [{}, {}] } }] }) };
    },
  });
  await assert.rejects(provider.generateOpenRouterImage('synthetic', { aspectRatio: '1:1' }, 'synthetic', { modelSlug: 'google/gemini-nano-banana-3', brandLock: { block: '', references: [{ mimeType: 'image/png', base64Data: 'YQ==' }] } }), error => !String(error).includes('private'));
  assert.equal(calls, 1);
});

test('translated history shows language labels in the production version rail alongside the original', () => {
  const display = read('components/ImageDisplay.tsx');
  assert.match(display, /generation\.versions\.some\(item => item\.editMetadata\?\.action === 'translate'\)/);
  assert.match(display, /text-\[12px\] font-semibold bg-black\/80 text-white truncate[\s\S]*?\{v\.label\}/);
});

test('actual App translate preparation rejects unsupported aspect before Brand Lock or callable, native passes', async () => {
  const app = read('App.tsx'), exports = {}, errors = [], prepared = [];
  const source = { source: { base64Data: 'YQ==', mimeType: 'image/png' }, width: 2048, height: 1024, imageSize: '2K' };
  const start = app.indexOf('  const openTranslate ='), end = app.indexOf('  const startTranslate =', start);
  vm.runInNewContext(ts.transpileModule(app.slice(start, end) + '\nexports.open = openTranslate;', { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, translationAbort: { current: null }, translationPreparation: { current: 0 }, translateSources: { current: new Map() },
    setError: e => errors.push(e), setTranslateError: e => errors.push(e), setTranslateItems: () => {},
    prepareCreativeSource: async () => source, getVersionOriginalBlob: async () => ({}),
    isSupportedSourceAspect: caps.isSupportedSourceAspect, SUPPORTED_SOURCE_ASPECT_MESSAGE: caps.SUPPORTED_SOURCE_ASPECT_MESSAGE,
    prepareActiveBrandLock: async () => { prepared.push(true); },
  });
  await exports.open([{ id: 'g', versions: [{ id: 'v' }] }]);
  assert.match(errors.at(-1), /Resize this image/); assert.equal(prepared.length, 0);
  source.width = 1344; source.height = 756;
  await exports.open([{ id: 'g', versions: [{ id: 'v' }] }]);
  assert.equal(prepared.length, 1); assert.equal(errors.at(-1), '');
});
test('actual App startTranslate uses bounded request builder contract for Brand Lock on and off', async () => {
  const app = read('App.tsx'), start = app.indexOf('  const startTranslate ='), end = app.indexOf('  const handleLayersChange =', start);
  for (const lock of [undefined, { block: 'Brand Lock: #ABCDEF Mona Sans', references: [] }]) {
    const exports = {}, requests = [];
    vm.runInNewContext(ts.transpileModule(app.slice(start, end) + '\nexports.start = startTranslate;', { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
      exports, user: {}, translateItems: [{ generationId: 'g', versionId: 'v', imageSize: '1K' }],
      translationStarting: { current: false }, translationPreparation: { current: 0 }, translationAbort: { current: null },
      translateSources: { current: new Map([['g:v', { source: { base64Data: 'YQ==', mimeType: 'image/png' } }]]) },
      prepareActiveBrandLock: async () => lock, translateRows: translate.translateRows, buildTranslateRequest: translate.buildTranslateRequest,
      makeRequestId: () => 'synthetic-batch', getApiKeyForModel: () => null, AbortController,
      setTranslateError: e => { assert.ok(!e.includes('too long')); }, setTranslateItems() {}, setTranslationRows() {},
      runTranslateBatch: async ({ rows, execute }) => { for (const row of rows) await execute(row); },
      runCreativeAction: async options => { requests.push(options.request); return 'cancelled'; }, handleCreativeResult() {},
    });
    await exports.start(['es', 'fr'], ['PixTaffy']); assert.equal(requests.length, 2);
    for (const request of requests) { assert.equal('prompt' in request.params, false); assert.equal(request.params.constraints, lock?.block); assert.deepEqual(plain(request.params.glossary), ['PixTaffy']); }
  }
});
