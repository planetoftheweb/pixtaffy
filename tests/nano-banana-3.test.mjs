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
      require: name => { if (name in dependencies) return dependencies[name]; throw new Error(`Missing mock ${name}`); } });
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
  test(`${operation}: opaque fallback preserves size, safe ratios and actual model`, async () => {
    const calls = [];
    const api = client(async request => { calls.push(request); if (calls.length < 3) throw new Error('Model not found'); return result; }, () => { throw new Error('Unexpected Interactions'); });
    const output = await run(api, { imageSize: '4K', background: 'opaque' });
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
  test(`${operation}: transparent Interactions v1beta produces PNG and never falls back`, async () => {
    let calls = 0;
    const api = client(() => { throw new Error('Unexpected GenerateContent'); }, async request => {
      calls++;
      assert.deepEqual(plain(request.response_format), { type: 'image', background: 'transparent', aspect_ratio: '1:8', image_size: '2K' });
      assert.equal(request.system_instruction, 'Synthetic guidance');
      assert.equal(request.input.filter(part => part.type === 'image').length, operation === 'generate' ? 0 : 1);
      return { output_image: { data: image.base64Data, mime_type: 'image/png' } };
    });
    const output = await run(api, { imageSize: '2K', background: 'transparent' });
    assert.equal(output.modelId, NB3);
    assert.equal(output.mimeType, 'image/png');
    assert.equal(calls, 1);
    const failing = client(() => { throw new Error('Unexpected GenerateContent'); }, async () => { throw new Error('Model not found'); });
    await assert.rejects(run(failing, { background: 'transparent' }), /Model not found/);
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
  await assert.rejects(provider.generateOpenRouterImageCore({ apiKey: 'mock-key', modelSlug: `google/${NB3}`, prompt: 'Synthetic', aspectRatio: '8:1', imageSize: '4K', background: 'transparent' }), /Unsupported size/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].image_size, '4K');
  assert.equal(calls[0].background, 'transparent');
  assert.equal(calls[0].aspect_ratio, '8:1');
  assert.equal(calls[0].size, undefined);
});

test('server pricing and replay checks include normalized size', () => {
  const paid = read('functions/src/paidAi.ts');
  assert.match(paid, /normalizeGeminiImageSize\(existingRequest.imageSize\) !== input.imageSize/);
  assert.match(paid, /normalizeGeminiImageSize\(cached.payload.imageSize\)/);
  assert.match(paid, /getPaidModelPrice\(modelId, \{ imageSize \}\)/);
  assert.match(read('functions/src/billing.ts'), /getPaidModelPrice\(item.modelId, \{ imageSize: request.data\?\.imageSize \}\)/);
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
  const output = await capabilities.generateNanoBanana3Image(ai, { parts: [{ text: 'Synthetic' }], aspectRatio: '8:1', imageSize: '4K', background: 'opaque' });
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
    exports, HttpsError, normalizeGeminiImageSize: capabilities.normalizeGeminiImageSize,
    createHash: () => ({ update: () => ({ digest: () => 'synthetic-request-hash' }) }),
    guestClaimRefs: () => ({ claim: {}, device: {}, ip: {} }),
    db: () => ({ runTransaction: fn => fn({ get: async () => ({ data: () => ({}) }) }) }),
    guestRequests: () => ({ 'synthetic-request-hash': { status: 'completed', modelId: NB3, imageSize: '1K', milliCredits: 2000 } }),
    guestSpentMilliCredits: () => 0, GUEST_GRANT_MILLICREDITS: 3000,
  });
  const input = { uid: 'synthetic-guest', installId: 'synthetic-device', ip: 'synthetic-ip', idempotencyKey: 'synthetic-id', modelId: NB3, milliCredits: 2000 };
  assert.equal(await exports.reserveGuestClaim({ ...input, imageSize: '1K' }), 3000);
  await assert.rejects(exports.reserveGuestClaim({ ...input, imageSize: '2K' }), { code: 'already-exists' });
});

test('NB3 estimates scale from 15 seconds at 1K to 1.5x at 2K and 3x at 4K', () => {
  const timing = load('services/timeEstimationService.ts', { '../utils/legacyModelNormalizer': normalizer, '../utils/geminiImageCapabilities': capabilities });
  assert.equal(timing.getModelSecondsPerGen(NB3, '1K'), 15);
  assert.equal(timing.getModelSecondsPerGen(NB3, '2K'), 22.5);
  assert.equal(timing.getModelSecondsPerGen(NB3, '4K'), 45);
});
