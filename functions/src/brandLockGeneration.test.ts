import sharp from 'sharp';
import { storeReferenceGeneration } from './generationStorage';
import { randomBytes } from 'node:crypto';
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
import { generateOpenRouterImageCore } from './openRouterProvider';
import { assertInputPayloadBudget, validateGenerationReferences } from './paidAi';

const image = { base64Data: 'YQ==', mimeType: 'image/png' };
const read = (name: string) => readFileSync(resolve(__dirname, `../src/${name}.ts`), 'utf8');
function evaluate(source: string, globals: Record<string, unknown>) {
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, ...globals });
  return exports;
}
const fakeStored = { imageUrl: 'https://firebasestorage.googleapis.com/v0/b/test/o/users%2Fsynthetic-owner%2Fhistory%2Fjob%2Fresult.png?alt=media', storagePath: 'users/synthetic-owner/history/job/result.png', mimeType: 'image/png', width: 1024, height: 1024, hasAlpha: true };
const common = { storeReferenceGeneration: async () => fakeStored, ...caps, HttpsError, normalizeLegacyModelId, assertInputPayloadBudget, validateGenerationReferences, createHash, normalizeOpenAIImageBackground: (v: unknown) => v, onCall: (_o: unknown, handler: unknown) => handler };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
function funded(core?: typeof generateOpenRouterImageCore, store = common.storeReferenceGeneration, replay = false) {
  const calls: any[] = [], reservations: any[] = [], keys: string[] = [], events: string[] = [];
  const costs: number[] = [], deliveries: any[] = [], refunds: any[] = [];
  const text = read('paidAi');
  const handler = evaluate(text.slice(text.indexOf('export const generateWithCredits =')).split(/\nexport /)[0], {
    ...common, storeReferenceGeneration: store, baseOptions: {}, OPENROUTER_API_KEY: { value: () => 'synthetic-binding' },
    requireAuth: () => ({ uid: 'synthetic-owner', isAdmin: false }), getPaidModelPrice,
    validateIdempotencyKey: (v: string) => v, readPaidDelivery: async (_uid: string, key: string) => { keys.push(key); return replay ? deliveries[0] || null : null; },
    enforceRateLimit: async () => {}, assertModelEnabled: async () => {}, ensureStarterGrant: async () => {},
    reserveCredits: async (input: unknown) => { reservations.push(input); return { reservationId: 'synthetic', balanceMilliCredits: 10000 }; },
    reserveSpendCapacity: async () => { events.push('hold'); }, releaseSpendCapacity: async () => {},
    generateOpenRouterImageCore: async (input: unknown) => { calls.push(input); if (core) return core(input as any); return { ...image, actualCostUsd: .01, usage: null, providerRequestId: 'synthetic' }; },
    supportsOpenAIBackground: () => false, writePaidDeliveryWithRetry: async (delivery: unknown) => { deliveries.push(delivery); events.push('delivery'); },
    recordSpend: async (_provider: string, cost: number) => { costs.push(cost); events.push('spend'); }, settleDeliveryWithRetry: async () => { events.push('settle'); },
    releaseReservation: async (reservation: unknown) => { refunds.push(reservation); }, logger: { error() {} },
  }).generateWithCredits;
  return { handler, calls, reservations, keys, events, costs, deliveries, refunds };
}
function byok(core?: typeof generateOpenRouterImageCore, store = common.storeReferenceGeneration, generatedImage = image, unavailableModels: string[] = []) {
  const calls: any[] = [], keys: string[] = [], stores: any[] = [];
  const text = read('userApiKeys');
  const handler = evaluate(text.slice(text.indexOf('export const generateWithUserKey ='), text.indexOf('// Admin tables cannot')), {
    ...common, storeReferenceGeneration: async (...args: any[]) => { stores.push(args); return (store as any)(...args); }, options: {}, enabled: async () => 'synthetic-owner',
    resolveUserApiKey: async (_uid: string, model: string) => { keys.push(model); return 'synthetic-user-key'; },
    generateOpenRouterImageCore: async (input: unknown) => { calls.push(input); return core ? core(input as any) : image; },
    GoogleGenAI: class { models = { generateContent: async (request: any) => { calls.push(request); if (unavailableModels.includes(request.model)) throw new Error('Model not supported'); return { candidates: [{ content: { parts: [{ inlineData: { data: generatedImage.base64Data, mimeType: generatedImage.mimeType } }] } }] }; } }; },
    UserKeyProviderError: class extends Error {}, warn() {},
  }).generateWithUserKey;
  return { handler, calls, keys, stores };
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
  const key = byok(); const geminiReply = await key.handler({ data: { model: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', config: { aspectRatio: '1:1' } } });
  assert.deepEqual(plain(geminiReply), { ...image, modelId: caps.NANO_BANANA_3_MODEL });
  assert.deepEqual(plain(key.calls[0]), { model: caps.NANO_BANANA_3_MODEL, contents: [{ role: 'user', parts: [{ text: '\n\n\nSynthetic\nDesign settings: {"aspectRatio":"1:1"}\nDesign context: {}' }] }], config: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '1:1', imageSize: '1K' } } });
  const routerReply = await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', prompt: 'Synthetic', config: { aspectRatio: '1:1' } } });
  assert.deepEqual(plain(routerReply), image); assert.equal(key.stores.length, 0);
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


test('funded Brand Lock generation and saved OpenRouter key edits capture typed references through the shared chat core', async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: any, options: any) => {
    assert.equal(_url, 'https://openrouter.ai/api/v1/chat/completions');
    bodies.push(JSON.parse(options.body));
    const png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#ffffff' } }).png().toBuffer();
    return new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }] } }], usage: { cost: 0.04 } }), { headers: { 'Content-Type': 'application/json' } });
  });
  const credit = funded(generateOpenRouterImageCore);
  await credit.handler({ data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', idempotencyKey: 'synthetic-wire', references: [image, image] } });
  const key = byok(generateOpenRouterImageCore);
  await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', action: 'refine', prompt: 'Synthetic', image, references: Array(13).fill(image) } });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].messages[0].content.length - 1, 2); assert.equal(bodies[1].messages[0].content.length - 1, 14);
  for (const body of bodies) {
    assert.ok(body.messages[0].content.slice(1).every((part: any) => part.type === 'image_url' && part.image_url.url === 'data:image/png;base64,YQ=='));
    for (const field of ['mask', 'task', 'thinking', 'background']) assert.equal(field in body, false);
  }
});

test('shared chat core keeps exact no-reference body for omitted and empty references, accepts 14 and rejects 15', async t => {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: any, options: any) => {
    bodies.push(options.body);
    return new Response(JSON.stringify({ data: [{ b64_json: 'YQ=='.repeat(30), media_type: 'image/png' }] }), { headers: { 'Content-Type': 'application/json' } });
  });
  const input = { apiKey: 'synthetic', modelSlug: 'google/gemini-nano-banana-3', prompt: 'Synthetic' };
  await generateOpenRouterImageCore(input); await generateOpenRouterImageCore({ ...input, inputReferences: [] });
  assert.equal(bodies[0], JSON.stringify({ model: input.modelSlug, prompt: input.prompt, response_format: 'b64_json', resolution: '1K', aspect_ratio: '1:1' }));
  assert.equal(bodies[1], bodies[0]);
  const refs = Array.from({ length: 14 }, (_, i) => `data:image/png;base64,${i === 0 ? 'YQ==' : 'Yg=='}`);
  await generateOpenRouterImageCore({ ...input, inputReferences: refs });
  assert.deepEqual(JSON.parse(bodies[2]).messages[0].content.slice(1), refs.map(url => ({ type: 'image_url', image_url: { url } })));
  await assert.rejects(generateOpenRouterImageCore({ ...input, inputReferences: [...refs, refs[0]] }), /14 total/);
  assert.equal(bodies.length, 3);
});

test('saved NB3 OpenRouter key omits inputReferences when the references field is omitted', async () => {
  const key = byok();
  await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', action: 'refine', prompt: 'Synthetic', image } });
  assert.equal('inputReferences' in key.calls[0], false);
  assert.equal(key.stores.length, 0);
});

const legacyPrompt = (action: string) => action === 'refine' ? [
  'Edit the input image with minimal, localized changes. The supplied image is the source of truth.',
  'Preserve composition, framing, subjects, poses, facial identity, layout, logos, lighting, typography, and illustration style unless the user explicitly asks to change them.',
  'Preserve all existing text verbatim except the specific text the user asks to remove or replace.',
  'Keep the canvas at 1:1. Do not resize, recompose, redraw, or restyle unrelated areas. Apply only the requested change.',
  'User request: Synthetic',
].join('\n\n') : '\n\n\nSynthetic\nDesign settings: {"aspectRatio":"1:1"}\nDesign context: {}\nUse the attached image as a style reference for a new composition.';

for (const action of ['refine', 'style']) {
  test(`legacy Gemini NB3 ${action} preserves source parts, base64/model reply and zero Storage writes`, async () => {
    const key = byok();
    const result = await key.handler({ data: { model: caps.NANO_BANANA_3_MODEL, action, prompt: 'Synthetic', config: { aspectRatio: '1:1' }, image } });
    assert.deepEqual(plain(key.calls), [{ model: caps.NANO_BANANA_3_MODEL, contents: [{ role: 'user', parts: [{ text: legacyPrompt(action) }, { inlineData: { data: image.base64Data, mimeType: image.mimeType } }] }], config: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '1:1', imageSize: '1K' } } }]);
    assert.deepEqual(plain(result), { ...image, modelId: caps.NANO_BANANA_3_MODEL });
    assert.equal(key.stores.length, 0);
  });
  test(`legacy OpenRouter NB3 ${action} preserves exact Images wire, base64 reply and zero Storage writes`, async t => {
    const wire: any[] = [], output = 'YQ=='.repeat(30);
    t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
      wire.push({ url, body: options.body });
      return new Response(JSON.stringify({ data: [{ b64_json: output, media_type: 'image/png' }] }));
    });
    const key = byok(generateOpenRouterImageCore);
    const result = await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', action, prompt: 'Synthetic', config: { aspectRatio: '1:1' }, image } });
    assert.deepEqual(plain(key.calls), [{ apiKey: 'synthetic-user-key', modelSlug: 'google/gemini-nano-banana-3', prompt: legacyPrompt(action), aspectRatio: '1:1', imageSize: '1K', background: 'auto', title: 'PixTaffy' }]);
    assert.deepEqual(wire, [{ url: 'https://openrouter.ai/api/v1/images', body: JSON.stringify({ model: 'google/gemini-nano-banana-3', prompt: legacyPrompt(action), response_format: 'b64_json', resolution: '1K', aspect_ratio: '1:1' }) }]);
    assert.deepEqual(plain(result), { base64Data: output, mimeType: 'image/png' });
    assert.equal(key.stores.length, 0);
  });
}

test('legacy oversized OpenRouter source bypasses the new opt-in payload guard', async () => {
  const key = byok();
  const result = await key.handler({ data: { model: 'openrouter:google/gemini-nano-banana-3', action: 'refine', prompt: 'Synthetic', image: { ...image, base64Data: 'A'.repeat(9_000_004) } } });
  assert.equal(key.keys.length, 1); assert.equal(key.calls.length, 1);
  assert.equal('inputReferences' in key.calls[0], false);
  assert.deepEqual(plain(result), image); assert.equal(key.stores.length, 0);
});

test('legacy Gemini source edits retain fallback parts and actual model in base64 replies', async () => {
  for (const action of ['refine', 'style']) for (const unavailable of [
    [caps.NANO_BANANA_3_MODEL],
    [caps.NANO_BANANA_3_MODEL, 'gemini-nano-banana-2.1'],
  ]) {
    const key = byok(undefined, undefined, image, unavailable);
    const result = await key.handler({ data: { model: caps.NANO_BANANA_3_MODEL, action, prompt: 'Synthetic', config: { aspectRatio: '1:1' }, image } });
    assert.deepEqual(key.calls.map(call => call.model), [...unavailable, unavailable.length === 1 ? 'gemini-nano-banana-2.1' : 'gemini-3-pro-image']);
    for (const call of key.calls) assert.deepEqual(plain(call.contents[0].parts), [{ text: legacyPrompt(action) }, { inlineData: { data: image.base64Data, mimeType: image.mimeType } }]);
    assert.deepEqual(plain(result), { ...image, modelId: unavailable.length === 1 ? 'gemini-nano-banana-2.1' : 'gemini' });
    assert.equal(key.stores.length, 0);
  }
});

for (const n of [0, 1, 13]) for (const provider of ['gemini', 'openrouter']) {
  test(`opted-in ${provider} source plus ${n} references is source-first and URL-only`, async t => {
    const source = { ...image, base64Data: 'Yg==' }, references = Array(n).fill(image);
    const wire: any[] = [];
    if (provider === 'openrouter') {
      const png = await sharp({ create: { width: 1024, height: 1024, channels: 4, background: '#ffffff80' } }).png().toBuffer();
      t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
        wire.push(JSON.parse(options.body));
        return new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }] } }], usage: { cost: .01 } }));
      });
    }
    const key = byok(provider === 'openrouter' ? generateOpenRouterImageCore : undefined);
    const result = await key.handler({ data: { model: provider === 'gemini' ? caps.NANO_BANANA_3_MODEL : 'openrouter:google/gemini-nano-banana-3', action: 'refine', prompt: 'Synthetic', image: source, references } });
    if (provider === 'gemini') assert.deepEqual(plain(key.calls[0].contents[0].parts.slice(1)), [source, ...references].map(ref => ({ inlineData: { data: ref.base64Data, mimeType: ref.mimeType } })));
    else {
      assert.equal(wire.length, 1);
      assert.deepEqual(wire[0].messages[0].content.slice(1), [source, ...references].map(ref => ({ type: 'image_url', image_url: { url: `data:${ref.mimeType};base64,${ref.base64Data}` } })));
    }
    assert.equal(key.stores.length, 1); assert.equal(key.stores[0][0], 'synthetic-owner');
    assert.match(result.storagePath, /^users\/synthetic-owner\/history\//);
    assert.equal(result.base64Data, undefined); assert.ok(Buffer.byteLength(JSON.stringify(result)) < 64 * 1024);
  });
}

for (const model of [caps.NANO_BANANA_3_MODEL, 'openrouter:google/gemini-nano-banana-3']) test(`opted-in ${model} rejects source plus 14 references and aggregate overflow before key lookup`, async () => {
  for (const data of [
    { image, references: Array(14).fill(image) },
    { image: { ...image, base64Data: 'A'.repeat(4_500_000) }, references: [{ ...image, base64Data: 'A'.repeat(4_500_004) }] },
  ]) {
    const key = byok();
    await assert.rejects(key.handler({ data: { model, ...data } }), /14 total|Combined input/);
    assert.equal(key.keys.length, 0); assert.equal(key.calls.length, 0); assert.equal(key.stores.length, 0);
  }
});

test('funded Brand Lock invalid billed chat settles actual cost and refunds without delivery', async t => {
  const credit = funded(generateOpenRouterImageCore);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ id: 'synthetic-billed', usage: { cost: 0.090693 }, choices: [{ message: { images: [] } }] })));
  await assert.rejects(credit.handler({ data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', idempotencyKey: 'synthetic-invalid-wire', references: [image] } }), /unusable image/);
  assert.deepEqual(credit.events, ['hold', 'spend']);
});

for (const cost of [undefined, null, 'invalid', -1, 0, 0.090693]) {
  for (const malformed of [false, true]) test(`funded Brand Lock chat cost ${String(cost)} ${malformed ? 'refund' : 'delivery'} accounts for unknown spend conservatively`, async t => {
    const credit = funded(generateOpenRouterImageCore);
    const bytes = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#ffffff' } }).png().toBuffer();
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url: any) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions'); calls++;
      return new Response(JSON.stringify({ id: 'synthetic-cost', usage: { cost }, choices: [{ message: { images: malformed ? [] : [{ image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } }] } }] }));
    });
    const request = { data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', idempotencyKey: 'synthetic-cost', references: [image] } };
    if (malformed) await assert.rejects(credit.handler(request), /unusable image/);
    else await credit.handler(request);
    const expected = typeof cost === 'number' && cost >= 0 ? cost : getPaidModelPrice(caps.NANO_BANANA_3_MODEL)!.costCeilingUsd;
    assert.deepEqual(credit.costs, [expected]); assert.equal(calls, 1);
    assert.equal(credit.refunds.length, malformed ? 1 : 0);
    assert.equal(credit.deliveries.length, malformed ? 0 : 1);
    if (!malformed) assert.equal(credit.deliveries[0].actualCostUsd, expected);
  });
}

test('native high-entropy 2K reference outputs use URL-sized credit and saved-key delivery, preserve alpha and replay once', async () => {
  const bytes = await sharp(randomBytes(2048 * 2048 * 4), { raw: { width: 2048, height: 2048, channels: 4 } }).png().toBuffer();
  const base64Data = bytes.toString('base64');
  const oldBytes = Buffer.byteLength(JSON.stringify({ imageUrl: `data:image/png;base64,${base64Data}`, base64Data }));
  assert.ok(oldBytes > 32 * 1024 * 1024, `Old duplicated payload: ${oldBytes}`);
  const saves: any[] = [];
  const bucket: any = { name: 'synthetic-bucket', file: (path: string) => ({ save: async (stored: Buffer, options: any) => saves.push({ path, stored, options }) }) };
  const store = async (uid: string, data: string, mime: string) => storeReferenceGeneration(uid, data, mime, bucket);
  const core: any = async () => ({ base64Data, mimeType: 'image/png', actualCostUsd: .090693, usage: null, providerRequestId: 'synthetic' });
  const credit = funded(core, store as any, true);
  const request = { data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', imageSize: '2K', references: [image], idempotencyKey: 'synthetic-large-output' } };
  const result = await credit.handler(request);
  assert.deepEqual(plain(await credit.handler(request)), plain(result));
  assert.equal(credit.calls.length, 1); assert.equal(credit.deliveries.length, 1);
  assert.deepEqual(credit.costs, [.090693]); assert.equal(credit.refunds.length, 0);
  const key = byok(core, store as any);
  const keyResult = await key.handler({ data: { model: `openrouter:google/${caps.NANO_BANANA_3_MODEL}`, references: [image], imageSize: '2K' } });
  assert.ok(Buffer.byteLength(JSON.stringify(keyResult)) < 64 * 1024); assert.equal(keyResult.base64Data, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 64 * 1024);
  assert.equal(result.base64Data, undefined); assert.equal(result.width, 2048); assert.equal(result.height, 2048); assert.equal(result.hasAlpha, true);
  const geminiKey = byok(undefined, store as any, { base64Data, mimeType: 'image/png' });
  const geminiResult = await geminiKey.handler({ data: { model: caps.NANO_BANANA_3_MODEL, references: [image], imageSize: '2K' } });
  assert.ok(Buffer.byteLength(JSON.stringify(geminiResult)) < 64 * 1024); assert.equal(geminiResult.base64Data, undefined);
  assert.equal(geminiKey.calls.length, 1);
  assert.equal(saves.length, 3);
  assert.notEqual(saves[0].path, saves[1].path);
  for (const saved of saves) {
    assert.match(saved.path, /^users\/synthetic-owner\/history\/[a-f0-9-]+\/[a-f0-9-]+-reference\.png$/);
    assert.equal(saved.options.contentType, 'image/png'); assert.equal(saved.options.preconditionOpts.ifGenerationMatch, 0);
    assert.ok(saved.options.metadata.metadata.firebaseStorageDownloadTokens);
    assert.deepEqual(saved.stored, bytes);
    const meta = await sharp(saved.stored).metadata(); assert.equal(meta.width, 2048); assert.equal(meta.height, 2048); assert.equal(meta.hasAlpha, true);
  }
});
for (const cost of [0.090693, null]) test(`reference Storage failure refunds credits while retaining ${cost === null ? 'ceiling' : 'known'} billed spend`, async () => {
  const credit = funded((async () => ({ ...image, actualCostUsd: cost })) as any, (async () => { throw Error('private SDK request/config/bytes'); }) as any);
  await assert.rejects(credit.handler({ data: { modelId: caps.NANO_BANANA_3_MODEL, prompt: 'Synthetic', references: [image], idempotencyKey: 'synthetic-store-fail' } }), (error: any) => {
    assert.equal(error.code, 'internal'); assert.doesNotMatch(error.message, /private|SDK|config|bytes/); return true;
  });
  assert.deepEqual(credit.costs, [cost ?? getPaidModelPrice(caps.NANO_BANANA_3_MODEL)!.costCeilingUsd]);
  assert.equal(credit.refunds.length, 1); assert.equal(credit.deliveries.length, 0); assert.equal(credit.calls.length, 1);
});

test('reference Storage helper sanitizes SDK errors before propagation and rejects unsafe identities', async () => {
  const bytes = await sharp({ create: { width: 1024, height: 1024, channels: 4, background: '#ffffff80' } }).png().toBuffer();
  let saves = 0;
  const bucket: any = { name: 'synthetic', file: () => ({ save: async () => { saves++; throw Error('private request/config/image bytes'); } }) };
  for (const uid of ['owner', '../stranger', 'owner/stranger']) await assert.rejects(storeReferenceGeneration(uid, bytes.toString('base64'), 'image/png', bucket), (error: any) => {
    assert.equal(error.code, 'internal'); assert.doesNotMatch(JSON.stringify(error), /private|request\/config|image bytes/); return true;
  });
  assert.equal(saves, 1);
});
