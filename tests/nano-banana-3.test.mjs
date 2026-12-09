import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
function load(path, dependencies = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(read(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, console: { warn() {}, error() {} }, ...globals,
      require: name => { if (/brandLockService$/.test(name)) return load('services/brandLockService.ts', { './editActionService': load('services/editActionService.ts') }); if (name in dependencies) return dependencies[name]; throw new Error(`Missing mock ${name}`); } });
  return exports;
}
const capabilities = load('functions/src/geminiImageCapabilities.ts');
const normalizer = load('functions/src/legacyModelNormalizer.ts');
const NB3 = capabilities.NANO_BANANA_3_MODEL;
const constants = load('constants.ts', { 'lucide-react': {}, './types': {}, './utils/legacyModelNormalizer': normalizer });
const aspect = load('services/aspectRatioService.ts', {
  '../utils/geminiImageCapabilities': capabilities, '../utils/legacyModelNormalizer': normalizer,
  '../constants': constants,
});
const prices = load('functions/src/pricing.ts', { './legacyModelNormalizer': normalizer, './geminiImageCapabilities': capabilities });

test('NB3 is first in Gemini, labels are complete and app default remains openai-2.5', () => {
  assert.equal(constants.SUPPORTED_MODELS.find(model => model.group === 'Gemini').id, NB3);
  assert.equal(constants.MODEL_COST_PER_IMAGE_USD[NB3], 0.0336);
  assert.ok(constants.OPENROUTER_CURATED_MODELS.some(model => model.slug === `google/${NB3}`));
  assert.match(read('App.tsx'), /const DEFAULT_MODEL_ID = 'openai-2.5'/);
  for (const file of ['components/ControlPanel.tsx', 'components/RecentGenerations.tsx', 'components/AdminPage.tsx', 'components/ImageDisplay.tsx']) {
    assert.match(read(file), /gemini-nano-banana-3.*Nano Banana 3/);
  }
  assert.match(read('components/ImageDisplay.tsx'), /'gemini-nano-banana-3': 'Nano 3'/);
});

test('14 ratios are restricted to capable models and Pro keeps 10', () => {
  for (const model of [NB3, 'gemini-nano-banana-2.1']) {
    const ratios = aspect.getAspectRatiosForModel(model, []).map(row => row.value);
    assert.equal(ratios.length, 14);
    assert.ok(aspect.getAspectRatiosForModel(model, []).every(row => row.scope), 'fallback ratios remain visible in grouped guest menus');
    for (const ratio of ['1:4', '4:1', '1:8', '8:1', '4:5', '5:4', '21:9']) assert.ok(ratios.includes(ratio));
  }
  assert.equal(aspect.getAspectRatiosForModel('gemini', []).length, 10);
  assert.notEqual(aspect.getSafeAspectRatioForModel('gemini', '1:8', []), '1:8');
});

test('size validation is strict and transparency is NB3 only', () => {
  for (const value of [undefined, null, '2k', '8K', 'invalid', 4096]) assert.equal(capabilities.normalizeGeminiImageSize(value), '1K');
  assert.deepEqual(plain(capabilities.GEMINI_IMAGE_SIZES), ['1K', '2K', '4K']);
  assert.equal(capabilities.NB3_MAX_REFERENCE_IMAGES, 14);
  assert.equal(capabilities.supportsGeminiTransparentBackground(NB3), true);
  assert.equal(capabilities.supportsGeminiTransparentBackground('gemini'), false);
});

test('guest NB3 transparent selection never adds background or size to a later OpenAI request', async () => {
  const source = read('App.tsx');
  const request = source.match(/await billingService\.generateGuestImage\((\{[\s\S]*?\n        \})\);/);
  assert.ok(request, 'exercise the actual guest request payload');
  const geminiImageOptions = { imageSize: '4K', background: 'transparent' };
  const payloads = [];
  for (const selectedModel of [NB3, 'openai-2.5', 'openai-2.6', 'gemini']) {
    await vm.runInNewContext(`billingService.generateGuestImage(${request[1]})`, {
      selectedModel, geminiImageOptions,
      supportsGeminiTransparentBackground: capabilities.supportsGeminiTransparentBackground,
      guestConfig: { prompt: 'Synthetic banana' }, guestAspectRatio: '1:1',
      buildStructuredPrompt: config => config.prompt,
      billingService: { generateGuestImage: async payload => payloads.push(plain(payload)) },
    });
  }
  assert.deepEqual(payloads[0], { modelId: NB3, prompt: 'Synthetic banana', aspectRatio: '1:1', ...geminiImageOptions });
  for (const payload of payloads.slice(1)) {
    assert.equal(Object.hasOwn(payload, 'background'), false);
    assert.equal(Object.hasOwn(payload, 'imageSize'), false);
  }
});

test('hidden NB3 size is omitted for older requested Gemini models, including batch and resize targets', () => {
  const source = read('App.tsx');
  const helper = source.match(/const getGeminiImageOptions = \(modelId: string\) => \(\{[\s\S]*?\n  \}\);/);
  assert.ok(helper);
  const getOptions = vm.runInNewContext(ts.transpileModule(`${helper[0]}\ngetGeminiImageOptions;`, {}).outputText, {
    geminiImageSize: '4K', imageBackground: 'auto',
    supportsGeminiTransparentBackground: capabilities.supportsGeminiTransparentBackground,
  });
  assert.deepEqual(plain(getOptions(NB3)), { imageSize: '4K', background: 'auto' });
  for (const model of ['gemini', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image-preview']) {
    assert.deepEqual(plain(getOptions(model)), { background: 'auto' });
  }
  for (const model of ['selectedModel', 'modelId', 'targetModel']) {
    assert.ok(source.includes(`const geminiImageOptions = getGeminiImageOptions(${model});`));
  }
});

function client(generateContent, create) {
  return load('services/geminiService.ts', {
    '@google/genai': { GoogleGenAI: class { constructor(options) { assert.equal(options.httpOptions.apiVersion, 'v1beta'); this.models = { generateContent }; this.interactions = { create }; } }, Type: {} },
    '../utils/geminiImageCapabilities': capabilities,
    './aspectRatioService': aspect,
    './correctionAnalysisShared': {},
    './geminiTextModelService': { stringifyGeminiCallError: error => String(error), formatUserFacingGeminiError: error => error },
  });
}
const config = { prompt: 'Synthetic banana', aspectRatio: '1:8' };
const context = { brandColors: [], visualStyles: [], graphicTypes: [] };
const image = { base64Data: 'c3ludGhldGlj', mimeType: 'image/png' };
const result = { candidates: [{ content: { parts: [{ inlineData: image }] } }] };
// Use GenerateContent's actual inline data shape.
result.candidates[0].content.parts[0].inlineData = { data: image.base64Data, mimeType: image.mimeType };
for (const operation of ['generate', 'style', 'refine']) {
  async function run(api, options) {
    if (operation === 'generate') return api.generateGraphic(config, context, 'mock-key', 'Synthetic guidance', NB3, options);
    if (operation === 'style') return api.generateGraphicWithStyleReference(image, 'Synthetic concept', config, context, 'mock-key', 'Synthetic guidance', NB3, options);
    return api.refineGraphic(image, 'Synthetic edit', config, context, 'mock-key', 'Synthetic guidance', NB3, '1:1', options);
  }
  test(`${operation}: auto fallback preserves size, safe ratios and actual model`, async () => {
    const calls = [];
    const api = client(async request => { calls.push(request); if (calls.length < 3) throw new Error('Model not found'); return result; }, () => { throw new Error('Unexpected Interactions'); });
    const output = await run(api, { imageSize: '4K', background: 'auto' });
    assert.deepEqual(calls.map(call => call.model), [NB3, 'gemini-nano-banana-2.1', 'gemini-3-pro-image']);
    assert.equal(output.modelId, 'gemini');
    assert.equal(calls[0].config.imageConfig.aspectRatio, '1:8');
    assert.equal(calls[1].config.imageConfig.aspectRatio, '1:8');
    assert.notEqual(calls[2].config.imageConfig.aspectRatio, '1:8');
    for (const call of calls) {
      assert.equal(call.config.imageConfig.imageSize, '4K');
      assert.deepEqual(Object.keys(call.config.imageConfig).sort(), ['aspectRatio', 'imageSize']);
      assert.equal(call.config.thinkingConfig, undefined);
    }
  });
  for (const background of ['transparent', 'opaque']) test(`${operation}: ${background} Interactions v1beta produces PNG and never falls back`, async () => {
    let calls = 0;
    const api = client(() => { throw new Error('Unexpected GenerateContent'); }, async request => {
      calls++;
      assert.deepEqual(plain(request.response_format), { type: 'image', background, mime_type: 'image/png', aspect_ratio: '1:8', image_size: '2K' });
      assert.equal(request.system_instruction, 'Synthetic guidance');
      assert.equal(request.input.filter(part => part.type === 'image').length, operation === 'generate' ? 0 : 1);
      return { output_image: { data: image.base64Data, mime_type: 'image/png' } };
    });
    const output = await run(api, { imageSize: '2K', background });
    assert.equal(output.modelId, NB3);
    assert.equal(output.mimeType, 'image/png');
    assert.equal(calls, 1);
    const failing = client(() => { throw new Error('Unexpected GenerateContent'); }, async () => { throw new Error('Model not found'); });
    await assert.rejects(run(failing, { background }), /Model not found/);
  });
}

test('Interactions parses output steps and enforces 14 reference limit', async () => {
  const ai = { interactions: { create: async request => {
    assert.equal(request.input.length, 14);
    return { steps: [{ type: 'model_output', content: [{ type: 'image', data: 'cG5n', mime_type: 'image/png' }] }] };
  } } };
  const input = { model: NB3, aspectRatio: '1:1', parts: Array.from({ length: 14 }, () => ({ inlineData: { data: 'cG5n', mimeType: 'image/png' } })) };
  assert.equal((await capabilities.generateTransparentGeminiImage(ai, input)).candidates[0].content.parts[0].inlineData.mimeType, 'image/png');
  await assert.rejects(capabilities.generateTransparentGeminiImage(ai, { ...input, parts: [...input.parts, input.parts[0]] }), /14 reference/);
});

test('client size totals match server prices and other model prices ignore size', () => {
  const billing = load('services/billingService.ts', {
    '../utils/geminiImageCapabilities': capabilities, '../utils/legacyModelNormalizer': normalizer,
    './assistRequestKey': {}, './aiAssistGuard': {}, 'firebase/firestore': {}, 'firebase/functions': {}, './firebase': {},
  });
  for (const model of [NB3, `openrouter:google/${NB3}`]) {
    for (const [imageSize, expected, ceiling] of [['1K', 2000, 0.14], ['2K', 2000, 0.14], ['4K', 3000, 0.22], ['invalid', 2000, 0.14]]) {
      assert.equal(prices.getPaidModelPrice(model, { imageSize }).milliCredits, expected);
      assert.equal(prices.getPaidModelPrice(model, { imageSize }).costCeilingUsd, ceiling);
      assert.equal(billing.getSiteFundedMillicredits(model, imageSize), expected);
    }
  }
  assert.equal(prices.getPaidModelPrice('openai-2.5', { imageSize: '4K' }).milliCredits, 2000);
});

test('OpenRouter sends exact requested size once and never downgrades on 400', async () => {
  const calls = [];
  const provider = load('functions/src/openRouterProvider.ts', {
    './geminiImageCapabilities': capabilities, './legacyModelNormalizer': normalizer,
    './openaiImageBackground': { supportsOpenAIBackgroundOpenRouterSlug: () => false, normalizeOpenAIImageBackground: value => value || 'auto' },
  }, { fetch: async (url, request) => { calls.push(JSON.parse(request.body)); return { ok: false, status: 400, json: async () => ({ error: { message: 'Unsupported size' } }) }; } });
  await assert.rejects(provider.generateOpenRouterImageCore({ apiKey: 'mock-key', modelSlug: `google/${NB3}`, prompt: 'Synthetic', aspectRatio: '8:1', imageSize: '4K', background: 'auto' }), /Unsupported size/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resolution, '4K');
  assert.equal(calls[0].image_size, undefined);
  assert.equal(calls[0].output_format, undefined);
  assert.equal(calls[0].background, undefined);
  assert.equal(calls[0].aspect_ratio, '8:1');
  assert.equal(calls[0].size, undefined);
});

test('server pricing and replay checks include normalized size', () => {
  const paid = read('functions/src/paidAi.ts');
  assert.match(paid, /normalizeGeminiImageSize\(existingRequest.imageSize\) !== input.imageSize/);
  assert.match(paid, /normalizeGeminiImageSize\(cached.payload.imageSize\)/);
  assert.match(paid, /getPaidModelPrice\(modelId, \{ imageSize \}\)/);
  assert.match(read('services/userApiKeyService.ts'), /imageSize: options\?\.imageSize/);
});

test('saved GPT Image Medium preset remains unchanged without a Gemini size', () => {
  const helper = load('utils/toolbarPresetUtils.ts', { '../utils/legacyModelNormalizer': normalizer });
  const saved = { id: 'synthetic-medium', name: 'GPT Image 2 Medium', createdAt: 1, selectedModel: 'openai-2.5', openaiImageQuality: 'medium' };
  assert.equal(helper.sanitizeToolbarPreset(saved).openaiImageQuality, 'medium');
  assert.equal(saved.geminiImageSize, undefined);
  assert.equal(helper.presetToolbarDiffersFromSnapshot(saved, { selectedModel: 'openai-2.5', openaiImageQuality: 'medium' }), false);
});

test('server-side user-key helper uses safe size-aware fallbacks and actual model labels', async () => {
  const requests = [];
  const ai = { models: { generateContent: async request => {
    requests.push(request); if (requests.length < 3) throw new Error('Model not found'); return result;
  } } };
  const output = await capabilities.generateNanoBanana3Image(ai, { parts: [{ text: 'Synthetic' }], aspectRatio: '8:1', imageSize: '4K', background: 'auto' });
  assert.equal(output.modelId, 'gemini');
  assert.deepEqual(requests.map(request => request.model), [NB3, 'gemini-nano-banana-2.1', 'gemini-3-pro-image']);
  assert.notEqual(requests[2].config.imageConfig.aspectRatio, '8:1');
  for (const request of requests) assert.equal(request.config.imageConfig.imageSize, '4K');
  let attempts = 0;
  await assert.rejects(capabilities.generateNanoBanana3Image({ interactions: { create: async () => { attempts++; throw new Error('Model not found'); } } },
    { parts: [], aspectRatio: '1:1', background: 'transparent' }), /Model not found/);
  assert.equal(attempts, 1);
});

test('server allowlist and key resolution use the existing Gemini slot for NB3', async () => {
  const source = read('functions/src/userApiKeys.ts');
  const allowlist = source.match(/!\(\[([^\]]+)\]\.includes\(model\)/)[1];
  assert.ok(allowlist.includes("'gemini-nano-banana-3'"));
  const fn = source.match(/export async function resolveUserApiKey[\s\S]*?\n}/)[0];
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fn, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, normalizeLegacyModelId: normalizer.normalizeLegacyModelId,
    getFirestore: () => ({ doc: () => ({ get: async () => ({ data: () => ({ keys: { gemini: { synthetic: true } } }) }) }) }),
    USER_API_KEYS_ENCRYPTION_KEY: { value: () => 'synthetic-only' },
    decryptKey: (value, secret, slot) => { assert.equal(slot, 'synthetic-user:gemini'); return 'synthetic-provider-key'; },
  });
  assert.equal(await exports.resolveUserApiKey('synthetic-user', NB3), 'synthetic-provider-key');
});

test('Gemini size survives preset sanitation and a changed NB3 size marks the preset modified', () => {
  const helper = load('utils/toolbarPresetUtils.ts', { '../utils/legacyModelNormalizer': normalizer });
  const saved = { id: 'synthetic-size', name: 'Large banana', selectedModel: NB3, geminiImageSize: '4K' };
  assert.equal(helper.sanitizeToolbarPreset(saved).geminiImageSize, '4K');
  assert.equal(helper.presetToolbarDiffersFromSnapshot(saved, { selectedModel: NB3, geminiImageSize: '1K' }), true);
});

test('guest claim replay rejects changing 1K to 2K even though the prices match', async () => {
  const source = read('functions/src/paidAi.ts').match(/async function reserveGuestClaim[\s\S]*?\n}\n/)[0];
  const exports = {};
  class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
  vm.runInNewContext(ts.transpileModule(`export ${source}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, HttpsError, supportsGeminiTransparentBackground: capabilities.supportsGeminiTransparentBackground, normalizeGeminiImageSize: capabilities.normalizeGeminiImageSize,
    createHash: () => ({ update: () => ({ digest: () => 'synthetic-request-hash' }) }),
    guestClaimRefs: () => ({ claim: {}, device: {}, ip: {} }),
    db: () => ({ runTransaction: fn => fn({ get: async () => ({ data: () => ({}) }) }) }),
    guestRequests: () => ({ 'synthetic-request-hash': record }),
    guestSpentMilliCredits: () => 0, GUEST_GRANT_MILLICREDITS: 3000,
  });
  const record = { status: 'completed', modelId: NB3, imageSize: '1K', milliCredits: 2000 };
  const input = { uid: 'synthetic-guest', installId: 'synthetic-device', ip: 'synthetic-ip', idempotencyKey: 'synthetic-id', modelId: NB3, milliCredits: 2000 };
  assert.equal(await exports.reserveGuestClaim({ ...input, imageSize: '1K' }), 3000);
  await assert.rejects(exports.reserveGuestClaim({ ...input, imageSize: '2K' }), { code: 'already-exists' });
  await assert.rejects(exports.reserveGuestClaim({ ...input, imageSize: '1K', background: 'opaque' }), { code: 'already-exists' });
  record.modelId = 'openai-2.5';
  delete record.imageSize;
  assert.equal(await exports.reserveGuestClaim({ ...input, modelId: record.modelId, imageSize: '1K' }), 3000);
});

test('NB3 estimates scale from 15 seconds at 1K to 1.5x at 2K and 3x at 4K', () => {
  const timing = load('services/timeEstimationService.ts', { '../utils/legacyModelNormalizer': normalizer, '../utils/geminiImageCapabilities': capabilities });
  assert.equal(timing.getModelSecondsPerGen(NB3, '1K'), 15);
  assert.equal(timing.getModelSecondsPerGen(NB3, '2K'), 22.5);
  assert.equal(timing.getModelSecondsPerGen(NB3, '4K'), 45);
});

class MockHttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function evaluate(source, globals) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, validateGenerationReferences: value => { assert.equal(value, undefined); return []; }, ...globals });
  return exports;
}

test('paid guest and credit callables refuse explicit NB3 backgrounds before any pricing, claim or provider access', async () => {
  const source = read('functions/src/paidAi.ts');
  for (const name of ['generateGuestImage', 'generateWithCredits']) {
    const section = source.slice(source.indexOf(`export const ${name} =`)).split(/\nexport /)[0];
    let effects = 0;
    const forbidden = () => { effects++; throw new Error('Unexpected charge or provider access'); };
    const api = evaluate(section, {
      onCall: (_options, handler) => handler, baseOptions: {}, OPENROUTER_API_KEY: {},
      requireAuth: () => ({ uid: 'synthetic', isAdmin: false }), requireAnonymousAuth: () => 'synthetic',
      normalizeLegacyModelId: normalizer.normalizeLegacyModelId,
      normalizeGeminiImageSize: capabilities.normalizeGeminiImageSize,
      supportsGeminiTransparentBackground: capabilities.supportsGeminiTransparentBackground,
      normalizeOpenAIImageBackground: value => value,
      validateIdempotencyKey: value => value, HttpsError: MockHttpsError,
      getPaidModelPrice: forbidden, reserveGuestClaim: forbidden, reserveCredits: forbidden,
      claimBatchReservationItem: forbidden, generateOpenRouterImageCore: forbidden, readPaidDelivery: forbidden,
    });
    for (const modelId of [NB3, `openrouter:google/${NB3}`]) {
      for (const background of ['transparent', 'opaque']) {
        await assert.rejects(api[name]({ data: { modelId, background, prompt: 'Synthetic', guestInstallId: 'synthetic-install-0001', idempotencyKey: 'synthetic-id' } }), error => error.code === 'failed-precondition' && /own Gemini key/.test(error.message));
      }
    }
    assert.equal(effects, 0);
  }
});

test('BYOK OpenRouter refuses explicit NB3 backgrounds without fetch and sends documented resolution for Auto', async () => {
  const calls = [];
  const api = load('services/openRouterService.ts', {
    '../utils/geminiImageCapabilities': capabilities, '../utils/legacyModelNormalizer': normalizer,
    '../constants': constants,
  }, { fetch: async (_url, request) => { calls.push(JSON.parse(request.body)); return { ok: false, status: 400, json: async () => ({ error: 'Synthetic rejection' }) }; } });
  for (const background of ['transparent', 'opaque']) {
    await assert.rejects(api.generateOpenRouterImage('Synthetic', config, 'synthetic-key', { modelSlug: `google/${NB3}`, background }), /own Gemini key/);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(api.generateOpenRouterImage('Synthetic', config, 'synthetic-key', { modelSlug: `google/${NB3}`, imageSize: '4K' }), /Synthetic rejection/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resolution, '4K');
  for (const field of ['image_size', 'background', 'output_format', 'size']) assert.equal(calls[0][field], undefined);
});

function batchHarness() {
  const source = read('functions/src/billing.ts');
  const section = source.slice(source.indexOf('export const reserveImageBatch ='), source.indexOf('export async function commitBatchReservationItem'));
  const allocations = source.slice(source.indexOf('const takeAllocations ='), source.indexOf('export async function reserveCredits'));
  let parent;
  const items = new Map();
  const reserved = [];
  const parentRef = { id: 'synthetic-batch', get: async () => ({ data: () => parent }), set: async data => { parent = { ...parent, ...plain(data) }; } };
  const api = evaluate(allocations + section, {
    HttpsError: MockHttpsError, callableOptions: {}, onCall: (_options, fn) => fn,
    normalizeLegacyModelId: normalizer.normalizeLegacyModelId, ...capabilities,
    getPaidModelPrice: prices.getPaidModelPrice, validRequestKey: value => value,
    ensureStarterGrant: async () => {}, isVerified: () => true,
    reserveCredits: async input => {
      reserved.push(plain(input));
      parent = { uid: input.uid, action: input.action, state: 'reserved', allocations: [{ bucketId: 'synthetic', milliCredits: input.milliCredits }] };
      return { reservationId: 'synthetic-batch', balanceMilliCredits: 1000, adminBypass: false };
    },
    reservationRef: () => parentRef, batchItemRef: (_id, itemId) => ({ id: itemId }),
    db: () => ({ runTransaction: fn => fn({
      get: async ref => ({ exists: ref === parentRef || items.has(ref.id), data: () => ref === parentRef ? parent : items.get(ref.id) }),
      update: (ref, data) => { assert.equal(ref, parentRef); parent = { ...parent, ...plain(data) }; },
      set: (ref, data) => items.set(ref.id, plain(data)),
    }) }),
  });
  return { api, reserved, items, parent: () => parent };
}

test('batch reserves and claims three NB3 4K items at 3000 each, binding size and totals', async () => {
  const harness = batchHarness();
  const result = await harness.api.reserveImageBatch({ auth: { uid: 'synthetic' }, data: { models: [{ modelId: NB3, count: 3, imageSize: '4K' }], idempotencyKey: 'synthetic-batch' } });
  assert.equal(result.totalMilliCredits, 9000);
  assert.equal(harness.reserved[0].milliCredits, 9000);
  const input = { uid: 'synthetic', reservationId: result.reservationId, modelId: NB3 };
  await assert.rejects(harness.api.claimBatchReservationItem({ ...input, itemId: 'wrong-size', imageSize: '1K', milliCredits: 2000 }), { code: 'failed-precondition' });
  for (let i = 0; i < 3; i++) await harness.api.claimBatchReservationItem({ ...input, itemId: `item-${i}`, imageSize: '4K', milliCredits: 3000 });
  assert.equal(harness.items.size, 3);
  assert.equal([...harness.items.values()].reduce((sum, item) => sum + item.milliCredits, 0), 9000);
  assert.equal(harness.parent().unassignedAllocations.length, 0);
  assert.equal(harness.parent().claimedSizeCounts[`${NB3}:4K`], 3);
});

test('batch without a size keeps default pricing and claims; explicit backgrounds reserve nothing', async () => {
  const harness = batchHarness();
  for (const background of ['transparent', 'opaque']) await assert.rejects(harness.api.reserveImageBatch({ auth: { uid: 'synthetic' }, data: { models: [{ modelId: NB3, count: 2, background }] } }), { code: 'failed-precondition' });
  assert.equal(harness.reserved.length, 0);
  const result = await harness.api.reserveImageBatch({ auth: { uid: 'synthetic' }, data: { models: [{ modelId: NB3, count: 2 }], idempotencyKey: 'synthetic-batch' } });
  assert.equal(result.totalMilliCredits, 4000);
  for (let i = 0; i < 2; i++) await harness.api.claimBatchReservationItem({ uid: 'synthetic', reservationId: result.reservationId, itemId: `default-${i}`, modelId: NB3, milliCredits: 2000 });
  assert.equal(harness.parent().unassignedAllocations.length, 0);
});

test('cached paid deliveries bind NB3 size and background and old missing sizes replay as 1K', async () => {
  const source = read('functions/src/paidAi.ts');
  for (const name of ['generateGuestImage', 'generateWithCredits']) {
    let cached = { modelId: NB3, payload: { imageSize: '1K', background: 'auto', synthetic: true } };
    const api = evaluate(source.slice(source.indexOf(`export const ${name} =`)).split(/\nexport /)[0], {
      onCall: (_options, handler) => handler, baseOptions: {}, OPENROUTER_API_KEY: {},
      requireAuth: () => ({ uid: 'synthetic', isAdmin: false }), requireAnonymousAuth: () => 'synthetic',
      normalizeLegacyModelId: normalizer.normalizeLegacyModelId,
      normalizeGeminiImageSize: capabilities.normalizeGeminiImageSize,
      supportsGeminiTransparentBackground: capabilities.supportsGeminiTransparentBackground,
      normalizeOpenAIImageBackground: value => value,
      validateIdempotencyKey: value => value, HttpsError: MockHttpsError,
      getPaidModelPrice: prices.getPaidModelPrice, readPaidDelivery: async () => cached,
      settleDeliveryWithRetry: async () => {},
    });
    const data = { modelId: NB3, prompt: 'Synthetic', guestInstallId: 'synthetic-install-0001', idempotencyKey: 'synthetic-id' };
    assert.equal((await api[name]({ data })).synthetic, true);
    await assert.rejects(api[name]({ data: { ...data, imageSize: '2K' } }), { code: 'already-exists' });
    cached.payload.background = 'opaque';
    await assert.rejects(api[name]({ data }), { code: 'already-exists' });
    cached = { modelId: 'openai-2.5', payload: { synthetic: true } };
    assert.equal((await api[name]({ data: { ...data, modelId: 'openai-2.5' } })).synthetic, true);
  }
});

test('mixed size batch binds same-price 1K and 2K separately and preserves 4K totals', async () => {
  const harness = batchHarness();
  const models = ['1K', '2K', '4K'].map(imageSize => ({ modelId: NB3, count: 1, imageSize }));
  await harness.api.reserveImageBatch({ auth: { uid: 'synthetic' }, data: { models, idempotencyKey: 'synthetic-batch' } });
  assert.equal(harness.reserved[0].milliCredits, 7000);
  const input = { uid: 'synthetic', reservationId: 'synthetic-batch', modelId: NB3 };
  await harness.api.claimBatchReservationItem({ ...input, itemId: '1k', imageSize: '1K', milliCredits: 2000 });
  await assert.rejects(harness.api.claimBatchReservationItem({ ...input, itemId: 'extra-1k', imageSize: '1K', milliCredits: 2000 }), { code: 'failed-precondition' });
  await harness.api.claimBatchReservationItem({ ...input, itemId: '2k', imageSize: '2K', milliCredits: 2000 });
  await harness.api.claimBatchReservationItem({ ...input, itemId: '4k', imageSize: '4K', milliCredits: 3000 });
  assert.equal(harness.parent().unassignedAllocations.length, 0);
});

test('server Gemini helper enforces opaque via Interactions without a GenerateContent fallback', async () => {
  let calls = 0;
  const output = await capabilities.generateNanoBanana3Image({ interactions: { create: async request => {
    calls++;
    assert.equal(request.response_format.background, 'opaque');
    assert.equal(request.response_format.mime_type, 'image/png');
    assert.equal(request.response_format.image_size, '4K');
    return { output_image: { data: image.base64Data, mime_type: 'image/png' } };
  } } }, { parts: [{ text: 'Synthetic alpha input edit' }], aspectRatio: '1:8', imageSize: '4K', background: 'opaque' });
  assert.equal(output.modelId, NB3);
  assert.equal(calls, 1);
});

function serverUserKeyAdapter({ openRouter, generateContent, create, resolveKey = async () => 'synthetic-key' } = {}) {
  const source = read('functions/src/userApiKeys.ts');
  const section = source.slice(source.indexOf('export const generateWithUserKey ='), source.indexOf('// Admin tables cannot'));
  return evaluate(section, {
    storeReferenceGeneration: async () => ({ imageUrl: 'https://synthetic.invalid/reference.png', storagePath: 'users/synthetic/history/job/result.png', mimeType: 'image/png' }),
    ...capabilities, normalizeLegacyModelId: normalizer.normalizeLegacyModelId,
    onCall: (_options, handler) => handler, options: {}, enabled: async () => 'synthetic-user',
    resolveUserApiKey: resolveKey, HttpsError: MockHttpsError,
    UserKeyProviderError: class extends Error {}, warn() {},
    generateOpenRouterImageCore: openRouter,
    GoogleGenAI: class { constructor() { this.models = { generateContent }; this.interactions = { create }; } },
  }).generateWithUserKey;
}

test('server-held OpenRouter keys preserve old-model options and refuse explicit NB3 backgrounds clearly before provider access', async () => {
  const calls = [];
  let keyReads = 0;
  const handler = serverUserKeyAdapter({
    resolveKey: async () => { keyReads++; return 'synthetic-key'; },
    openRouter: async request => { calls.push(plain(request)); return image; },
  });
  for (const model of ['openrouter:openai/gpt-image-2.5', 'openrouter:google/gemini-3-pro-image']) {
    for (const background of ['auto', 'opaque', 'transparent']) {
      await handler({ data: { model, prompt: 'Synthetic', config, imageSize: '4K', background } });
      const request = calls.at(-1);
      assert.equal(Object.hasOwn(request, 'background'), false, 'legacy provider default stays auto');
      assert.equal(Object.hasOwn(request, 'imageSize'), false);
    }
  }
  const before = { calls: calls.length, keyReads };
  for (const background of ['opaque', 'transparent']) {
    await assert.rejects(handler({ data: { model: `openrouter:google/${NB3}`, prompt: 'Synthetic', background } }),
      error => error.code === 'failed-precondition' && /own Gemini key/.test(error.message));
  }
  assert.equal(calls.length, before.calls);
  assert.equal(keyReads, before.keyReads);
  await handler({ data: { model: `openrouter:google/${NB3}`, prompt: 'Synthetic', imageSize: '4K', background: 'auto' } });
  assert.equal(calls.at(-1).imageSize, '4K');
  assert.equal(calls.at(-1).background, 'auto');
});

test('server-held NB3 generate, style and refine deliver system guidance once for every background', async () => {
  const requests = [];
  const handler = serverUserKeyAdapter({
    generateContent: async request => { requests.push(plain(request)); return result; },
    create: async request => { requests.push(plain(request)); return { output_image: { data: image.base64Data, mime_type: 'image/png' } }; },
  });
  for (const action of ['generate', 'style', 'refine']) {
    for (const background of ['auto', 'opaque', 'transparent']) {
      await handler({ data: { model: NB3, action, prompt: 'Synthetic change', config, context, image,
        systemPrompt: 'UNIQUE_SYNTHETIC_GUIDANCE', background, imageSize: '2K' } });
      const request = requests.at(-1);
      assert.equal(JSON.stringify(request).split('UNIQUE_SYNTHETIC_GUIDANCE').length - 1, 1);
      assert.equal(request.system_instruction, undefined);
      assert.equal(request.config?.systemInstruction, undefined);
      if (background === 'auto') assert.ok(request.contents[0].parts[0].text.includes('UNIQUE_SYNTHETIC_GUIDANCE'));
      else assert.ok(request.input[0].text.includes('UNIQUE_SYNTHETIC_GUIDANCE'));
    }
    await handler({ data: { model: 'gemini', action, prompt: 'Synthetic change', config, systemPrompt: 'LEGACY_GUIDANCE', image } });
    const legacy = requests.at(-1);
    assert.equal(legacy.model, 'gemini-3-pro-image');
    assert.equal(legacy.config.systemInstruction, undefined);
    assert.equal(JSON.stringify(legacy).split('LEGACY_GUIDANCE').length - 1, 1);
  }
});

test('Size panel exposes a labeled listbox with selected teal options and 44px rows', () => {
  const source = read('components/ControlPanel.tsx');
  const panel = source.slice(source.indexOf('            {supportsGeminiTransparentBackground(selectedModel) && onGeminiImageSizeChange'), source.indexOf('            {/* Shared resolution and quality control. */}'));
  assert.match(panel, /role="listbox" aria-label="Image size"/);
  assert.match(panel, /role="option" aria-selected=\{geminiImageSize === size\}/);
  assert.match(panel, /min-h-11/);
  assert.match(panel, /geminiImageSize === size[\s\S]*bg-brand-teal\/10 text-brand-teal font-semibold border-brand-teal/);
  assert.match(panel, /<Tip align="right"/);
  assert.doesNotMatch(panel, /\btitle=/);
});
