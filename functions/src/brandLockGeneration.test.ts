import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { HttpsError } from 'firebase-functions/v2/https';
import * as caps from './geminiImageCapabilities';
import { normalizeLegacyModelId } from './legacyModelNormalizer';
import { getPaidModelPrice } from './pricing';
import { assertInputPayloadBudget, validateGenerationReferences } from './paidAi';

const image = { base64Data: 'YQ==', mimeType: 'image/png' };
const read = (name: string) => readFileSync(resolve(__dirname, `../src/${name}.ts`), 'utf8');
function evaluate(source: string, globals: Record<string, unknown>) {
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, ...globals });
  return exports;
}
const common = { ...caps, HttpsError, normalizeLegacyModelId, assertInputPayloadBudget, validateGenerationReferences, createHash, normalizeOpenAIImageBackground: (v: unknown) => v, onCall: (_o: unknown, handler: unknown) => handler };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
function funded() {
  const calls: any[] = [], reservations: any[] = [], keys: string[] = [], events: string[] = [];
  const text = read('paidAi');
  const handler = evaluate(text.slice(text.indexOf('export const generateWithCredits =')).split(/\nexport /)[0], {
    ...common, baseOptions: {}, OPENROUTER_API_KEY: { value: () => 'synthetic-binding' },
    requireAuth: () => ({ uid: 'synthetic-owner', isAdmin: false }), getPaidModelPrice,
    validateIdempotencyKey: (v: string) => v, readPaidDelivery: async (_uid: string, key: string) => { keys.push(key); return null; },
    enforceRateLimit: async () => {}, assertModelEnabled: async () => {}, ensureStarterGrant: async () => {},
    reserveCredits: async (input: unknown) => { reservations.push(input); return { reservationId: 'synthetic', balanceMilliCredits: 10000 }; },
    reserveSpendCapacity: async () => { events.push('hold'); }, releaseSpendCapacity: async () => {},
    generateOpenRouterImageCore: async (input: unknown) => { calls.push(input); return { ...image, actualCostUsd: .01, usage: null, providerRequestId: 'synthetic' }; },
    supportsOpenAIBackground: () => false, writePaidDeliveryWithRetry: async () => { events.push('delivery'); },
    recordSpend: async () => { events.push('spend'); }, settleDeliveryWithRetry: async () => { events.push('settle'); },
    releaseReservation: async () => {}, logger: { error() {} },
  }).generateWithCredits;
  return { handler, calls, reservations, keys, events };
}
function byok() {
  const calls: any[] = [], keys: string[] = [];
  const text = read('userApiKeys');
  const handler = evaluate(text.slice(text.indexOf('export const generateWithUserKey ='), text.indexOf('// Admin tables cannot')), {
    ...common, options: {}, enabled: async () => 'synthetic-owner',
    resolveUserApiKey: async (_uid: string, model: string) => { keys.push(model); return 'synthetic-user-key'; },
    generateOpenRouterImageCore: async (input: unknown) => { calls.push(input); return image; },
    GoogleGenAI: class { models = { generateContent: async (request: unknown) => { calls.push(request); return { candidates: [{ content: { parts: [{ inlineData: { data: image.base64Data, mimeType: image.mimeType } }] } }] }; } }; },
    UserKeyProviderError: class extends Error {}, warn() {},
  }).generateWithUserKey;
  return { handler, calls, keys };
}
for (const n of [0, 1, 13, 14]) test(`Brand Lock generation sends every one of ${n} references on funded and Gemini/OpenRouter BYOK routes`, async () => {
  const references = Array(n).fill(image);
  const credit = funded();
  await credit.handler({ data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Brand Lock: #ABCDEF, #001122. Fonts: Acme Sans, Doc Serif.', idempotencyKey: 'synthetic-job', references } });
  assert.equal(credit.calls[0].modelSlug, 'google/gemini-nano-banana-3');
  assert.equal(credit.calls[0].apiKey, 'synthetic-binding');
  assert.equal(credit.calls[0].inputReferences?.length || 0, n);
  assert.equal(credit.reservations[0].milliCredits, getPaidModelPrice(caps.NANO_BANANA_3_MODEL)!.milliCredits);
  assert.deepEqual(credit.events, ['hold', 'delivery', 'spend', 'settle']);
  const key = byok();
  await key.handler({ data: { model: caps.NANO_BANANA_3_MODEL, prompt: 'Brand Lock: #ABCDEF. Fonts: Acme Sans.', references } });
  const parts = key.calls[0].contents[0].parts;
  assert.equal(parts.filter((p: any) => p.inlineData).length, n);
  assert.match(parts[0].text, /#ABCDEF.*Acme Sans/);
  await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', prompt: 'Synthetic', references } });
  assert.equal(key.calls[1].inputReferences?.length || 0, n);
});
test('generation rejects 15, non-image paths and OpenAI references before billing or provider key lookup', async () => {
  for (const references of [Array(15).fill(image), ['gs://other/image'], [{ mimeType: 'image/png', base64Data: 'https://other/image' }], [{ mimeType: 'image/svg+xml', base64Data: 'YQ==' }]]) {
    const credit = funded(); await assert.rejects(credit.handler({ data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', references } }));
    assert.equal(credit.reservations.length, 0); assert.equal(credit.calls.length, 0);
    const key = byok(); await assert.rejects(key.handler({ data: { model: caps.NANO_BANANA_3_MODEL, references } })); assert.equal(key.keys.length, 0);
  }
  for (const model of ['openai-2.5', 'openrouter:openai/gpt-image-2.5', 'gemini']) {
    const key = byok(); await assert.rejects(key.handler({ data: { model, references: [image] } }), /Nano Banana 3/); assert.equal(key.keys.length, 0);
  }
  assert.equal(validateGenerationReferences(Array(13).fill(image), caps.NANO_BANANA_3_MODEL, 1).length, 13);
  assert.throws(() => validateGenerationReferences(Array(14).fill(image), caps.NANO_BANANA_3_MODEL, 1), /14 total/);
});
test('lock-off golden generation requests preserve Gemini, funded and OpenRouter bodies', async () => {
  const credit = funded(); await credit.handler({ data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', idempotencyKey: 'synthetic-job' } });
  assert.deepEqual(plain(credit.calls[0]), { apiKey: 'synthetic-binding', modelSlug: 'google/gemini-nano-banana-3', prompt: 'Synthetic', aspectRatio: '1:1', background: 'auto', imageSize: '1K', user: createHash('sha256').update('pixtaffy:synthetic-owner').digest('hex'), title: 'PixTaffy' });
  assert.equal(credit.keys[0], 'synthetic-job');
  const key = byok(); await key.handler({ data: { model: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', config: { aspectRatio: '1:1' } } });
  assert.deepEqual(plain(key.calls[0]), { model: caps.NANO_BANANA_3_MODEL, contents: [{ role: 'user', parts: [{ text: '\n\n\nSynthetic\nDesign settings: {"aspectRatio":"1:1"}\nDesign context: {}' }] }], config: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '1:1', imageSize: '1K' } } });
  await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', prompt: 'Synthetic', config: { aspectRatio: '1:1' } } });
  assert.deepEqual(plain(key.calls[1]), { apiKey: 'synthetic-user-key', modelSlug: 'google/gemini-nano-banana-3', prompt: '\n\n\nSynthetic\nDesign settings: {"aspectRatio":"1:1"}\nDesign context: {}', aspectRatio: '1:1', imageSize: '1K', background: 'auto', title: 'PixTaffy' });
});
test('funded reference set participates in retry identity; BYOK source and every reference are forwarded', async () => {
  const credit = funded(), data = { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', idempotencyKey: 'same-synthetic-job' };
  for (const references of [[image], [image, image], [image]]) await credit.handler({ data: { ...data, references } });
  assert.notEqual(credit.keys[0], credit.keys[1]); assert.equal(credit.keys[0], credit.keys[2]);
  const key = byok(); await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', action: 'refine', prompt: 'Synthetic', image, references: Array(13).fill(image) } });
  assert.equal(key.calls[0].inputReferences.length, 14);
});

test('zero brand references retain an OpenRouter edit source and lock-on Gemini never substitutes models', async () => {
  const key = byok();
  await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', action: 'refine', prompt: 'Synthetic', image, references: [] } });
  assert.deepEqual(plain(key.calls[0].inputReferences), ['data:image/png;base64,YQ==']);
  const source = read('userApiKeys'); let attempts = 0;
  const handler = evaluate(source.slice(source.indexOf('export const generateWithUserKey ='), source.indexOf('// Admin tables cannot')), {
    ...common, options: {}, enabled: async () => 'synthetic-owner', resolveUserApiKey: async () => 'synthetic',
    GoogleGenAI: class { models = { generateContent: async () => { attempts++; throw new Error('INVALID_ARGUMENT'); } }; },
    UserKeyProviderError: class extends Error {}, warn() {},
  }).generateWithUserKey;
  await assert.rejects(handler({ data: { model: caps.NANO_BANANA_3_MODEL, references: [] } }));
  assert.equal(attempts, 1);
});


test('generation aggregate byte boundaries reject before reservations, key lookup or provider', async () => {
  const part = (length: number) => ({ mimeType: 'image/png', base64Data: 'A'.repeat(length) });
  const references = Array(14).fill(part(400_000));
  assert.equal(validateGenerationReferences(references, caps.NANO_BANANA_3_MODEL).length, 14);
  for (const size of [9_000_000, 9_000_001]) {
    const parts = [part(4_500_000), part(size - 4_500_000)];
    if (size === 9_000_000) assert.doesNotThrow(() => assertInputPayloadBudget({ references: parts }, parts));
    else {
      const credit = funded(); await assert.rejects(credit.handler({ data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', references: parts } }), /Combined input/);
      assert.equal(credit.reservations.length, 0); assert.equal(credit.calls.length, 0);
      const key = byok(); await assert.rejects(key.handler({ data: { model: caps.NANO_BANANA_3_MODEL, image: parts[0], references: [parts[1]] } }), /Combined input/);
      assert.equal(key.keys.length, 0); assert.equal(key.calls.length, 0);
    }
  }
  assert.doesNotThrow(() => assertInputPayloadBudget('x'.repeat(9_499_998), []));
  assert.throws(() => assertInputPayloadBudget('x'.repeat(9_499_999), []), /Combined input/);
  assert.throws(() => assertInputPayloadBudget('漢'.repeat(3_200_000), []), /Combined input/);
});
