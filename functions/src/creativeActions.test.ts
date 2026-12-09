import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { HttpsError } from 'firebase-functions/v2/https';
import {
  buildFundedLayersPrompt, normalizeOpenRouterLayers, buildNb3Interaction, parseLayerOutputs, parseCreativeOutputs, validateCreativePixels, validateCreativeRequest, storeCreativeOutputs,
  runCreativeAction, creativeDependencies, safeCreativeError, creativeUsageCost, CREATIVE_HTTP_OPTIONS,
  creativeActionWithCredits, creativeActionWithUserKey, type CreativeActionRequest,
} from './creativeActions';
import { creativePrice } from './pricing';
import { readCreativeDelivery, writeCreativeDelivery, removeCreativeClaim, deleteExpiredPaidDeliveries } from './paidDelivery';
import { createHash } from 'node:crypto';
import { generateOpenRouterLayersCore, generateOpenRouterImageCore, OPENROUTER_NB3_CAPABILITIES } from './openRouterProvider';
import { recordSpendWithRetry, recordSpend, reserveSpendCapacity } from './paidAi';

const png = async (width = 16, height = 9) => sharp({ create: { width, height, channels: 4, background: { r: 10, g: 30, b: 80, alpha: 0.5 } } }).png().toBuffer();
async function input(): Promise<CreativeActionRequest> {
  return { kind: 'split_layers', route: 'key', idempotencyKey: 'synthetic-job-1234', generationId: 'generation-1', versionId: 'version-1',
    source: { base64Data: (await png()).toString('base64'), mimeType: 'image/png' }, params: { layerCount: 4, imageSize: '1K' } };
}
async function response(count = 4, width = 1344, height = 756) {
  const data = (await png(width, height)).toString('base64');
  return { steps: [{ type: 'thought', content: [{ type: 'image', data: 'ignore', mime_type: 'image/jpeg' }] },
    { type: 'model_output', content: Array.from({ length: count }, (_, i) => ({ type: 'image', data, mime_type: 'image/png', index: i })) }],
    usageMetadata: { promptTokenCount: 100, thoughtsTokenCount: 300 } };
}
async function setup() {
  const events: string[] = [];
  const deliveries = new Map<string, any>();
  const req: any = { auth: { uid: 'caller', token: { admin: false, email_verified: true, firebase: { sign_in_provider: 'password' } } }, data: await input() };
  const output = await response();
  const deps: typeof creativeDependencies = { ...creativeDependencies,
    requireAuth: request => { if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in required.'); return { uid: request.auth.uid, isAdmin: request.auth.token.admin === true }; },
    enabled: async (_req, bucket) => { assert.equal(bucket, 'userkey-generate'); events.push('enabled'); return 'caller'; },
    resolveUserApiKey: async (_uid, model) => { assert.equal(model, 'gemini-nano-banana-3'); return 'synthetic-key'; },
    enforceRateLimit: async (_uid, bucket, limits) => { assert.equal(bucket, 'images'); assert.deepEqual(limits, { perHour: 20, perDay: 100 }); events.push('rate'); },
    assertModelEnabled: async () => { events.push('model'); }, ensureStarterGrant: async () => { events.push('starter'); },
    reserveCredits: async opts => { events.push('reserve'); assert.equal(opts.action, 'creative_split_layers'); assert.equal(opts.milliCredits, 8000);
      return { reservationId: opts.isAdmin ? null : 'reservation', balanceMilliCredits: 12000, adminBypass: !!opts.isAdmin }; },
    commitReservation: async () => { events.push('commit'); }, releaseReservation: async () => { events.push('release'); },
    reserveSpendCapacity: async provider => { assert.equal(provider, 'gemini_image'); events.push('hold'); },
    releaseSpendCapacity: async provider => { assert.equal(provider, 'gemini_image'); events.push('unhold'); },
    recordSpendWithRetry: async provider => { assert.equal(provider, 'gemini_image'); events.push('spend'); return true; },
    read: async (uid, key) => deliveries.get(`${uid}:${key}`) || null,
    write: async (uid, key, value, expected) => {
      const path = `${uid}:${key}`, prior = deliveries.get(path);
      if (expected === true ? !!prior : prior?.storageGeneration !== expected) throw { code: 412 };
      deliveries.set(path, { ...value, storageGeneration: String(Number(prior?.storageGeneration || 0) + 1) });
    },
    remove: async (uid, key, expected) => { const path = `${uid}:${key}`; if (deliveries.get(path)?.storageGeneration !== expected) throw { code: 412 }; deliveries.delete(path); },
    generate: async (_key, wire) => { events.push('provider'); assert.deepEqual(wire, buildNb3Interaction(req.data, 16, 9)); return output; },
    store: async (uid, request, layers) => { events.push('store'); return layers.map((layer, index) => ({ index, width: layer.width, height: layer.height,
      mimeType: 'image/png', imageUrl: `https://synthetic.invalid/layer-${index}`, storagePath: `users/${uid}/history/${request.generationId}/layer-${index}.png` })); },
  };
  return { deps, req, events, deliveries, output };
}

test('wire uses NB3, image then text, HIGH thinking, source ratio, PNG auto background and no n', async () => {
  const request = await input();
  const wire = buildNb3Interaction(request, 1600, 900);
  assert.equal(wire.model, 'gemini-nano-banana-3');
  assert.deepEqual(wire.input[0], { type: 'image', mime_type: 'image/png', data: request.source.base64Data });
  assert.equal(wire.input[1].type, 'text'); assert.match(wire.input[1].text, /exactly 4/);
  assert.deepEqual(wire.generation_config, { thinking_level: 'high' });
  assert.deepEqual(wire.response_format, { type: 'image', mime_type: 'image/png', aspect_ratio: '16:9', image_size: '1K', background: 'auto' });
  assert.equal('n' in wire, false);
  request.params.imageSize = '2K'; assert.equal(buildNb3Interaction(request, 100, 101).response_format.aspect_ratio, '1:1');
  assert.equal(buildNb3Interaction(request, 100, 101).response_format.image_size, '2K');
  assert.deepEqual(CREATIVE_HTTP_OPTIONS, { apiVersion: 'v1beta', timeout: 480000, headers: { 'Api-Revision': '2026-05-20' } });
});

test('installed SDK transport preserves request revision, auth presence, v1beta path and full body', async t => {
  let captured = false;
  const wire = buildNb3Interaction(await input(), 16, 9);
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    captured = true;
    const request = new Request(url, options);
    assert.equal(request.method, 'POST');
    assert.match(request.url, /v1beta\/interactions/);
    assert.equal(request.headers.get('Api-Revision'), '2026-05-20');
    assert.ok(request.headers.has('x-goog-api-key') || request.headers.has('authorization'));
    assert.deepEqual(await request.json(), wire);
    return new Response(JSON.stringify({ id: 'synthetic', steps: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  await creativeDependencies.generate('synthetic-dummy', wire);
  assert.ok(captured);
});

test('parser collects every model_output image in order and ignores thought images and output_image', async () => {
  const data = await response(3); const other = await png(1344, 756);
  data.steps.push({ type: 'model_output', content: [{ type: 'image', data: other.toString('base64'), mime_type: 'image/png', index: 3 }] } as any);
  const layers = await parseLayerOutputs({ ...data, output_image: { data: 'wrong' } });
  assert.equal(layers.length, 4); assert.deepEqual(layers[3].bytes, other);
});
for (const count of [0, 2, 7]) test(`parser rejects ${count} layers`, async () => {
  await assert.rejects(parseLayerOutputs(await response(count)), { code: 'unavailable' });
});
for (const problem of ['non-png', 'different-size', 'missing-alpha', 'truncated']) test(`parser rejects ${problem}`, async () => {
  const data = await response(); const block = data.steps[1].content[2] as any;
  if (problem === 'non-png') block.mime_type = 'image/jpeg';
  if (problem === 'different-size') block.data = (await png(17, 9)).toString('base64');
  if (problem === 'missing-alpha') block.data = (await sharp(await png()).removeAlpha().png().toBuffer()).toString('base64');
  if (problem === 'truncated') block.data = (await png()).subarray(0, 24).toString('base64');
  await assert.rejects(parseLayerOutputs(data), { code: 'unavailable' });
});

test('Storage uses authenticated caller, flat deterministic names, URLs only and overwrites same paths', async () => {
  const request = validateCreativeRequest({ ...await input(), uid: 'stranger', storagePath: 'users/stranger' }, 'key');
  const saves: Array<{ path: string; bytes: Buffer; options: any }> = [];
  const bucket: any = { name: 'synthetic-bucket', file: (path: string) => ({ save: async (bytes: Buffer, options: any) => { saves.push({ path, bytes, options }); } }) };
  const layers = await parseLayerOutputs(await response());
  const first = await storeCreativeOutputs('caller', request, layers, bucket);
  const second = await storeCreativeOutputs('caller', request, layers, bucket);
  assert.deepEqual(first.map(o => o.storagePath), second.map(o => o.storagePath));
  assert.equal(saves.length, 8);
  for (const save of saves) { assert.match(save.path, /^users\/caller\/history\/generation-1\/version-1-layer-[a-f0-9]{64}-\d\.png$/); assert.ok(save.options.metadata.metadata.firebaseStorageDownloadTokens); }
  assert.doesNotMatch(JSON.stringify(first), /base64|stranger/);
  for (const output of first) assert.match(output.imageUrl, /^https:\/\/firebasestorage.googleapis.com\/v0\/b\/synthetic-bucket\/o\/users%2Fcaller/);
});
for (const field of ['generationId', 'versionId']) test(`reject unsafe ${field} path`, async () => {
  const request = await input();
  assert.doesNotThrow(() => validateCreativeRequest(request, 'key'));
  assert.throws(() => validateCreativeRequest({ ...request, [field]: '../stranger' }, 'key'), { code: 'invalid-argument' });
});
test('validates kinds, route, source limit, mime and count before any provider call', async () => {
  const request = await input();
  for (const patch of [{ kind: 'upscale' }, { route: 'credits' }, { source: { base64Data: 'x'.repeat(7_500_001), mimeType: 'image/png' } }, { source: { base64Data: 'abcd', mimeType: 'image/svg+xml' } }, { params: { layerCount: 2, imageSize: '1K' } }, { params: { layerCount: 4, imageSize: '4K' } }]) {
    assert.throws(() => validateCreativeRequest({ ...request, ...patch }, 'key'), { code: 'invalid-argument' });
  }
});

test('durable BYOK delivery replays without a second provider call; changed fingerprint conflicts', async () => {
  const { deps, req, events } = await setup();
  const result = await runCreativeAction(req, 'key', deps);
  assert.deepEqual(await runCreativeAction(req, 'key', deps), result);
  req.data.params.layerCount = 5;
  await assert.rejects(runCreativeAction(req, 'key', deps), { code: 'already-exists' });
  assert.equal(events.filter(e => e === 'provider').length, 1);
});
test('live claim blocks concurrent same-id request with one provider call', async () => {
  const { deps, req, events } = await setup(); let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; }); const generate = deps.generate;
  deps.generate = async (...args) => { events.push('waiting'); await gate; return generate(...args); };
  const first = runCreativeAction(req, 'key', deps);
  while (!events.includes('waiting')) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(runCreativeAction(req, 'key', deps), { code: 'unavailable' });
  finish(); await first; assert.equal(events.filter(e => e === 'provider').length, 1);
});
async function orphan(funded = false) {
  const state = await setup();
  const fingerprint = createHash('sha256').update(JSON.stringify(validateCreativeRequest(state.req.data, 'key'))).digest('hex');
  state.deliveries.set(`caller:${state.req.data.idempotencyKey}`, { fingerprint, attemptId: 'dead', createdAt: 1, leaseExpiresAt: 600001,
    storageGeneration: '1', ...(funded ? { reservationId: 'dead-reservation', hold: 'dead-hold', ceiling: 0.56 } : {}) });
  state.deps.now = () => 700000;
  return state;
}
test('hard-timeout orphan is conditionally taken over and dead billing checkpoints released before provider', async () => {
  const { deps, req, events } = await orphan(true);
  await runCreativeAction(req, 'key', deps);
  assert.deepEqual(events, ['enabled', 'release', 'unhold', 'provider', 'store']);
  await runCreativeAction(req, 'key', deps);
  assert.equal(events.filter(e => e === 'release').length, 1);
  assert.equal(events.filter(e => e === 'unhold').length, 1);
});
test('takeover race has exactly one winner and one reconciliation', async () => {
  const { deps, req, events } = await orphan(true);
  const results = await Promise.allSettled([runCreativeAction(req, 'key', deps), runCreativeAction(req, 'key', deps)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(events.filter(e => e === 'provider').length, 1);
  assert.equal(events.filter(e => e === 'release').length, 1);
  assert.equal(events.filter(e => e === 'unhold').length, 1);
});
test('unexpired claim cannot be recovered early', async () => {
  const { deps, req, events } = await orphan(true); deps.now = () => 600000;
  await assert.rejects(runCreativeAction(req, 'key', deps), { code: 'unavailable' }); assert.deepEqual(events, ['enabled']);
});
test('stale failing worker cannot delete the takeover delivery or expose a Storage conflict', async () => {
  const { deps, req, deliveries, output } = await setup();
  let now = 1, finish!: () => void, started!: () => void;
  deps.now = () => now;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  deps.generate = async () => {
    if (++calls === 1) { started(); await waiting; throw new Error('private provider detail'); }
    return output;
  };
  const stale = runCreativeAction(req, 'key', deps);
  const rejection = assert.rejects(stale, error => {
    assert.equal((error as HttpsError).code, 'unavailable');
    assert.doesNotMatch((error as Error).message, /private|Storage|412/);
    return true;
  });
  await entered;
  now += 600_001;
  const winner = await runCreativeAction(req, 'key', deps);
  const saved = structuredClone(deliveries.get(`caller:${req.data.idempotencyKey}`));
  finish(); await rejection;
  assert.deepEqual(deliveries.get(`caller:${req.data.idempotencyKey}`), saved);
  assert.deepEqual(await runCreativeAction(req, 'key', deps), winner);
  assert.equal(calls, 2);
});
test('claim cleanup outage preserves the original safe error and permits expired takeover', async () => {
  const { deps, req, deliveries } = await setup();
  deps.now = () => 1;
  const generate = deps.generate, remove = deps.remove;
  deps.generate = async () => { throw { status: 504 }; };
  deps.remove = async () => { throw new Error('private Storage detail'); };
  await assert.rejects(runCreativeAction(req, 'key', deps), { code: 'deadline-exceeded' });
  assert.ok(deliveries.get(`caller:${req.data.idempotencyKey}`).attemptId);
  deps.now = () => 600_002; deps.generate = generate; deps.remove = remove;
  const result = await runCreativeAction(req, 'key', deps);
  assert.deepEqual(await runCreativeAction(req, 'key', deps), result);
});
test('reconciliation failure retains checkpoint for another expired takeover', async () => {
  const { deps, req, events, deliveries } = await orphan(true);
  deps.releaseSpendCapacity = async () => { throw new Error('synthetic'); };
  await assert.rejects(runCreativeAction(req, 'key', deps));
  assert.ok(deliveries.get(`caller:${req.data.idempotencyKey}`).hold);
  assert.equal(events.includes('provider'), false);
});
for (const stage of ['claim', 'delivery']) test(`lost ${stage} write acknowledgement never loses durable result or calls provider twice`, async () => {
  const { deps, req, events } = await setup(); const write = deps.write;
  let lost = false;
  deps.write = async (...args) => { await write(...args); if (!lost && (!!(args[2] as any).result === (stage === 'delivery'))) { lost = true; throw new Error('lost ack'); } };
  const result = await runCreativeAction(req, 'key', deps);
  assert.deepEqual(await runCreativeAction(req, 'key', deps), result);
  assert.equal(events.filter(e => e === 'provider').length, 1);
});
test('uid comes from auth; another uid with identical key cannot see the first delivery', async () => {
  const { deps, req, events, deliveries } = await setup();
  req.data.uid = 'victim'; req.data.path = 'users/victim'; req.data.provider = 'other';
  await runCreativeAction(req, 'key', deps);
  req.auth.uid = 'stranger'; await runCreativeAction(req, 'key', deps);
  assert.equal(events.filter(e => e === 'provider').length, 2);
  assert.equal(deliveries.size, 2);
  assert.equal([...deliveries.keys()].some(k => k.startsWith('victim:')), false);
});
for (const problem of ['provider', 'timeout', 'bad-count', 'storage']) test(`BYOK ${problem} failure releases claim without ledger writes`, async () => {
  const { deps, req, events, deliveries } = await setup();
  if (problem === 'storage') deps.store = async () => { throw new Error('synthetic'); };
  else deps.generate = async () => { if (problem === 'bad-count') return response(3); throw { status: problem === 'timeout' ? 504 : 500 }; };
  await assert.rejects(runCreativeAction(req, 'key', deps));
  assert.equal(deliveries.size, 0);
  for (const action of ['reserve', 'hold', 'release', 'unhold', 'commit', 'spend']) assert.equal(events.includes(action), false);
});
test('BYOK shares enabled gate and NB3 Gemini resolution with no ledger or spend writes', async () => {
  const { deps, req, events } = await setup(); req.data.route = 'key';
  const result = await runCreativeAction(req, 'key', deps);
  assert.deepEqual(events, ['enabled', 'provider', 'store']); assert.equal(result.milliCreditsCharged, undefined);
});
for (const provider of ['openai', 'openrouter', 'missing']) test(`BYOK refuses ${provider}-only key without charging`, async () => {
  const { deps, req, events } = await setup(); req.data.route = 'key';
  deps.resolveUserApiKey = async () => undefined;
  await assert.rejects(runCreativeAction(req, 'key', deps), { code: 'failed-precondition' });
  assert.deepEqual(events, ['enabled']);
});
test('BYOK actual enabled helper enforces flags, App Check and rate limits', async t => {
  const flags = require('./featureFlags'); let rate = false;
  t.mock.method(flags, 'namedFlagEnabled', async () => true);
  t.mock.method(flags, 'userKeysMode', async () => true);
  t.mock.method(flags, 'serverSideUserKeysEnabled', async () => false);
  t.mock.method(require('./rateLimit'), 'enforceRateLimit', async () => { rate = true; });
  const { enabled } = require('./userApiKeys');
  const { req } = await setup();
  await assert.rejects(enabled(req, 'userkey-generate'), { code: 'failed-precondition' });
  req.app = { appId: 'synthetic' }; await enabled(req, 'userkey-generate'); assert.ok(rate);
  t.mock.method(flags, 'userKeysMode', async () => false);
  await assert.rejects(enabled(req, 'userkey-generate'), { code: 'failed-precondition' });
});
test('guests and anonymous callers cannot reach provider', async () => {
  const { deps, req, events } = await setup(); req.data.route = 'credits'; req.auth.token.firebase.sign_in_provider = 'anonymous';
  await assert.rejects(runCreativeAction(req, 'credits', deps), { code: 'unauthenticated' });
  delete req.auth; await assert.rejects(runCreativeAction(req, 'credits', deps), { code: 'unauthenticated' }); assert.deepEqual(events, []);
});
for (const [status, code] of [[400, 'invalid-argument'], [401, 'failed-precondition'], [403, 'failed-precondition'], [429, 'resource-exhausted'], [500, 'unavailable'], [503, 'unavailable'], [504, 'deadline-exceeded']] as const) test(`safe ${status} error never echoes provider text`, () => {
  const error = safeCreativeError({ status, message: 'PRIVATE PROMPT AND KEY' }); assert.equal(error.code, code); assert.doesNotMatch(error.message, /PRIVATE|PROMPT|KEY/);
});
test('creative prices derive NB3 table and retain at least 2.7x image margin', () => {
  // $0.14 ceiling / $0.0504 actual >= 2.7, leaving room for thinking overhead.
  const minimumMargin = 2.7;
  for (const imageSize of ['1K', '2K']) for (const layerCount of [3, 4, 5, 6]) {
    const price = creativePrice('split_layers', { layerCount, imageSize });
    assert.equal(price.milliCredits, layerCount * 2000); assert.equal(price.milliCredits % 100, 0);
    assert.ok(price.costCeilingUsd / (layerCount * (imageSize === '1K' ? 0.0336 : 0.0504)) >= minimumMargin);
  }
  for (const layerCount of [2, 7, 4.5]) assert.throws(() => creativePrice('split_layers', { layerCount, imageSize: '1K' }));
});
test('usage cost includes output images and reported input/thinking tokens', () => {
  assert.equal(creativeUsageCost({ usageMetadata: { promptTokenCount: 1000, thoughtsTokenCount: 2000 } }, 4, '2K'), 4 * 0.0504 + 0.0015 + 0.015);
});
test('isolated gemini_image spend leaves geminiUsd and $5 assist cap untouched', async t => {
  const data: any = { geminiUsd: 4.99, gemini_imageUsd: 1 };
  t.mock.method(require('firebase-admin/firestore'), 'getFirestore', () => ({ doc: () => ({}), runTransaction: async (fn: any) => fn({ get: async () => ({ data: () => data }), set: (_ref: any, values: any) => Object.assign(data, values) }) }));
  await reserveSpendCapacity('gemini_image', 0.56); await recordSpend('gemini_image', 0.2, 'split_layers', 0.56);
  assert.equal(data.geminiUsd, 4.99); assert.equal(data.gemini_imageUsd, 1.2); assert.equal(data.geminiReservedUsd, undefined);
  await assert.rejects(reserveSpendCapacity('gemini', 0.1), { code: 'unavailable' });
  data.gemini_imageUsd = 24.9; await assert.rejects(reserveSpendCapacity('gemini_image', 0.2), { code: 'unavailable' });
});
test('callables deliberately configure memory, timeout, secrets and credits App Check', () => {
  const credits = (creativeActionWithCredits as any).__endpoint, key = (creativeActionWithUserKey as any).__endpoint;
  assert.equal(credits.timeoutSeconds, 540); assert.equal(key.timeoutSeconds, 540);
  assert.equal(credits.availableMemoryMb, 2048); assert.equal(key.availableMemoryMb, 2048);
  assert.ok(credits.secretEnvironmentVariables.some((s: any) => s.key === 'OPENROUTER_API_KEY'));
  assert.ok(key.secretEnvironmentVariables.some((s: any) => s.key === 'USER_API_KEYS_ENCRYPTION_KEY'));
});

test('OpenRouter NB3 mock transport sends documented generation fields only', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: any, options: any) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(body, { model: 'google/gemini-nano-banana-3', prompt: 'Synthetic', response_format: 'b64_json', resolution: '2K', aspect_ratio: '16:9' });
    for (const field of ['background', 'task', 'mask', 'size', 'output_format', 'quality', 'thinking']) assert.equal(field in body, false);
    return new Response(JSON.stringify({ data: [{ b64_json: 'A'.repeat(100) }] }), { status: 200 });
  });
  await generateOpenRouterImageCore({ apiKey: 'synthetic', modelSlug: OPENROUTER_NB3_CAPABILITIES.model, prompt: 'Synthetic', aspectRatio: '16:9', imageSize: '2K' });
  assert.equal(OPENROUTER_NB3_CAPABILITIES.maxImages, 1); assert.equal(OPENROUTER_NB3_CAPABILITIES.splitLayers, true);
});
for (const status of [400, 401, 402, 413, 429, 502]) test(`OpenRouter ${status} error discards upstream text`, async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { message: 'PRIVATE CONTENT' } }), { status }));
  await assert.rejects(generateOpenRouterImageCore({ apiKey: 'synthetic', modelSlug: OPENROUTER_NB3_CAPABILITIES.model, prompt: 'Synthetic' }), error => {
    assert.match((error as Error).message, new RegExp(`HTTP ${status}`)); assert.doesNotMatch((error as Error).message, /PRIVATE|synthetic/); return true;
  });
});

test('durable funded checkpoint settles idempotently instead of refunding or regenerating', async () => {
  const { deps, req, events, deliveries } = await orphan(true);
  const path = `caller:${req.data.idempotencyKey}`, claim = deliveries.get(path);
  claim.result = { kind: 'split_layers', outputs: [], providerImageCount: 4, modelId: 'gemini-nano-banana-3' };
  claim.cost = 0.14;
  let charged = false, spent = false, charges = 0, spends = 0;
  deps.commitReservation = async () => { if (!charged) { charged = true; charges++; } };
  deps.recordSpendWithRetry = async () => { if (!spent) { spent = true; spends++; } return true; };
  assert.deepEqual(await runCreativeAction(req, 'key', deps), claim.result);
  assert.deepEqual(await runCreativeAction(req, 'key', deps), claim.result);
  assert.equal(charges, 1); assert.equal(spends, 1);
  for (const event of ['provider', 'release', 'unhold']) assert.equal(events.includes(event), false);
});
test('ambiguous durable write followed by failed read retains result for replay', async () => {
  const { deps, req, events, deliveries } = await setup(); const write = deps.write, read = deps.read;
  let unavailable = false;
  deps.write = async (...args) => { await write(...args); if ((args[2] as any).result) { unavailable = true; throw new Error('lost ack'); } };
  deps.read = async (...args) => { if (unavailable) throw new Error('read unavailable'); return read(...args); };
  await assert.rejects(runCreativeAction(req, 'key', deps));
  assert.ok(deliveries.get(`caller:${req.data.idempotencyKey}`).result);
  unavailable = false; await runCreativeAction(req, 'key', deps);
  assert.equal(events.filter(e => e === 'provider').length, 1);
});

for (const count of [3, 4, 5, 6]) test(`parser accepts ${count} registered alpha PNG layers`, async () => {
  assert.equal((await parseLayerOutputs(await response(count))).length, count);
});
test('Storage claim read is generation-pinned, writes and deletes use conditional generation, sweep retains claims', async t => {
  const calls: any[] = [];
  const claim = { fingerprint: 'synthetic', createdAt: 1, leaseExpiresAt: 600001, attemptId: 'synthetic-attempt' };
  const file = { name: 'billing-creative-deliveries/caller/digest.json',
    getMetadata: async () => [{ generation: '7', metadata: { createdAt: '1', creativeClaim: 'true' } }],
    download: async () => [Buffer.from(JSON.stringify(claim))],
    save: async (_bytes: any, options: any) => { calls.push(options); },
    delete: async (options: any) => { calls.push(options); } };
  const bucket = { file: (path: string, options?: any) => { assert.match(path, /^billing-creative-deliveries\/caller\//); if (options) assert.deepEqual(options, { generation: '7' }); return file; },
    getFiles: async ({ prefix }: any) => [prefix === 'billing-creative-deliveries/' ? [file] : []] };
  t.mock.method(require('firebase-admin/storage'), 'getStorage', () => ({ bucket: () => bucket }));
  assert.deepEqual(await readCreativeDelivery('caller', 'synthetic-key'), { ...claim, storageGeneration: '7' });
  await writeCreativeDelivery('caller', 'synthetic-key', claim, true);
  assert.equal(calls[0].preconditionOpts.ifGenerationMatch, 0);
  await writeCreativeDelivery('caller', 'synthetic-key', claim, '7');
  assert.equal(calls[1].preconditionOpts.ifGenerationMatch, 7);
  await removeCreativeClaim('caller', 'synthetic-key', '7'); assert.equal(calls[2].ifGenerationMatch, 7);
  assert.equal(await deleteExpiredPaidDeliveries(1000000000), 0);
  file.getMetadata = async () => [{ generation: '7', metadata: { createdAt: '1', creativeClaim: 'false' } }];
  assert.equal(await deleteExpiredPaidDeliveries(1000000000), 1);
});

// Contract: https://aistudio.google.com/docs/image-generation#hard-mask-editing
// Contract: https://aistudio.google.com/docs/image-generation#direct-upsampling
async function editSetup(route: 'key' | 'credits' = 'key') {
  const state = await setup(); state.req.data.route = route;
  state.req.data.kind = 'edit_object'; state.req.data.params = { imageSize: '1K', prompt: 'Recolor the cup to #ABCDEF.' };
  state.output.steps[1].content = state.output.steps[1].content.slice(0, 1);
  state.deps.generate = async (_key: string, wire: any) => { state.events.push('provider'); assert.equal(wire.model, 'gemini-nano-banana-3'); return state.output; };
  state.deps.openRouterKey = () => 'synthetic';
  state.deps.generateCredit = async (wire: any) => { state.events.push('provider'); assert.equal(wire.modelSlug, 'google/gemini-nano-banana-3'); assert.equal(wire.inputReferences.length, 1); return { base64Data: state.output.steps[1].content[0].data, mimeType: 'image/png', actualCostUsd: 0.04 } as any; };
  state.deps.reserveCredits = async (opts: any) => { state.events.push('reserve'); assert.equal(opts.milliCredits, 2000); return { reservationId: 'reservation', balanceMilliCredits: 10000 } as any; };
  state.deps.reserveSpendCapacity = async () => { state.events.push('hold'); };
  state.deps.releaseSpendCapacity = async () => { state.events.push('unhold'); };
  state.deps.recordSpendWithRetry = async () => { state.events.push('spend'); return true; };
  return state;
}
test('all new kinds preserve the actual SDK request body and request-level v1beta revision', async t => {
  const base = await input();
  for (const scenario of ['edit_object', 'brush', 'cutout', 'upscale'] as const) {
    const kind = scenario === 'brush' ? 'edit_object' : scenario;
    const req = { ...base, kind, params: { imageSize: '2K' as const, prompt: 'Isolate cup', alignment: 'canvas' as const, ...(scenario === 'brush' ? { mask: base.source } : {}) } };
    const wire = buildNb3Interaction(req, 16, 9);
    t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
      const sent = new Request(url, options); assert.match(sent.url, /v1beta\/interactions/); assert.equal(sent.headers.get('Api-Revision'), '2026-05-20');
      assert.deepEqual(await sent.json(), wire);
      return new Response(JSON.stringify({ id: 'synthetic', steps: [] }), { headers: { 'Content-Type': 'application/json' } });
    });
    await creativeDependencies.generate('synthetic', wire); t.mock.restoreAll();
  }
});
test('brush annotations, cutout placement and direct UPSCALE wires match the documented contract', async () => {
  const req = await input(); req.kind = 'edit_object'; req.params = { imageSize: '2K', prompt: 'Edit cup', mask: req.source };
  const wire = buildNb3Interaction(req, 16, 9);
  assert.equal(wire.input[0].annotations[0].reference_type, 'base_image'); assert.equal(wire.input[1].annotations[0].reference_type, 'mask');
  assert.equal(wire.generation_config.thinking_level, 'medium');
  req.kind = 'cutout'; req.params = { imageSize: '2K', prompt: 'Isolate cup', alignment: 'canvas' };
  assert.equal(buildNb3Interaction(req, 16, 9).response_format.background, 'transparent');
  assert.match(buildNb3Interaction(req, 16, 9).input[1].text, /original canvas/);
  req.params.alignment = 'centered'; assert.match(buildNb3Interaction(req, 16, 9).input[1].text, /Center/);
  req.kind = 'upscale'; req.params = { imageSize: '4K' };
  const up = buildNb3Interaction(req, 16, 9);
  assert.deepEqual(up.generation_config, { image_config: { task: 'upscale' } }); assert.equal(up.input.length, 1);
  assert.equal(up.response_format.image_size, '4K'); assert.equal(up.response_format.aspect_ratio, undefined);
  assert.equal(up.response_format.mime_type, 'image/png');
  assert.equal(creativeUsageCost({ usage: { total_thought_tokens: 1000000 } }, 1, '4K', 'upscale'), 0.113);
});
test('server validates decoded binary masks, matching dimensions, white selection and source limits before provider', async () => {
  const req = await input(); req.kind = 'edit_object'; req.params = { imageSize: '1K', prompt: 'cup' };
  const binary = Buffer.alloc(16 * 9 * 3); binary.fill(255, 0, 12);
  const mask = await sharp(binary, { raw: { width: 16, height: 9, channels: 3 } }).png().toBuffer();
  req.params.mask = { mimeType: 'image/png', base64Data: mask.toString('base64') };
  assert.deepEqual(await validateCreativePixels(req), { width: 16, height: 9 });
  for (const bad of [await png(15, 9), await png(), Buffer.from('broken')]) {
    req.params.mask.base64Data = bad.toString('base64'); await assert.rejects(validateCreativePixels(req), { code: 'invalid-argument' });
  }
  delete req.params.mask; req.source.base64Data = (await png(2049, 1)).toString('base64'); await assert.rejects(validateCreativePixels(req));
});
for (const route of ['key', 'credits'] as const) test(`${route} total inputs count the source and mask at 14 and reject 15`, async () => {
  const req = await input(); req.kind = 'edit_object'; req.route = route; req.params = { imageSize: '1K', prompt: 'cup' };
  req.references = Array(13).fill(req.source); validateCreativeRequest(req, route); assert.equal(buildNb3Interaction(req, 16, 9).input.length, 15);
  req.references.push(req.source); assert.throws(() => validateCreativeRequest(req, route), /14 total input/);
  req.references.pop(); req.params.mask = req.source; assert.throws(() => validateCreativeRequest(req, route), /14 total input/);
});
for (const kind of ['cutout', 'upscale', 'edit_object'] as const) test(`credits rejects specialized ${kind} before claim, hold or provider`, async () => {
  const { req, deps, events } = await editSetup('credits'); req.data.kind = kind;
  req.data.params = kind === 'upscale' ? { imageSize: '2K' } : kind === 'cutout' ? { imageSize: '1K', prompt: 'cup', alignment: 'canvas' } : { imageSize: '1K', prompt: 'cup', mask: req.data.source };
  await assert.rejects(runCreativeAction(req, 'credits', deps), { code: 'failed-precondition' });
  for (const event of ['reserve', 'hold', 'provider', 'store']) assert.equal(events.includes(event), false);
});
test('credit edit reserves, stores under auth uid, commits, and replays without double generation', async () => {
  const { req, deps, events } = await editSetup('credits'); req.data.uid = 'stranger';
  const result = await runCreativeAction(req, 'credits', deps); assert.equal(result.kind, 'edit_object');
  assert.match(result.outputs[0].storagePath, /^users\/caller\/history\/generation-1/);
  assert.equal(JSON.stringify(result).includes('base64'), false);
  await runCreativeAction(req, 'credits', deps);
  assert.equal(events.filter(e => e === 'provider').length, 1); assert.ok(events.includes('commit')); assert.ok(events.includes('spend'));
});
for (const problem of ['storage', '400', '429', 'timeout', 'insufficient']) test(`edit ${problem} failure releases money and allows the same id to retry`, async () => {
  const { req, deps, events } = await editSetup('credits'); const generate = deps.generateCredit, store = deps.store, reserve = deps.reserveCredits;
  if (problem === 'storage') deps.store = async () => { throw new Error('private'); };
  else if (problem === 'insufficient') deps.reserveCredits = async () => { throw new HttpsError('resource-exhausted', 'Insufficient credits.'); };
  else deps.generateCredit = async () => { throw { status: problem === 'timeout' ? 504 : Number(problem) }; };
  await assert.rejects(runCreativeAction(req, 'credits', deps));
  if (problem !== 'insufficient') { assert.ok(events.includes('release')); assert.ok(events.includes(problem === 'storage' ? 'spend' : 'unhold')); }
  deps.generateCredit = generate; deps.store = store; deps.reserveCredits = reserve;
  await runCreativeAction(req, 'credits', deps);
});
test('cutout requires real nonempty alpha and preserves PNG bytes verbatim', async () => {
  const req = await input(); req.kind = 'cutout'; req.params = { imageSize: '1K', prompt: 'cup', alignment: 'canvas' };
  const bytes = await png(1344, 756); const result = await parseCreativeOutputs({ output_image: { mime_type: 'image/png', data: bytes.toString('base64') } }, req, 16, 9);
  assert.deepEqual(result[0].bytes, bytes); assert.equal((result[0] as any).hasAlpha, true);
  for (const alpha of [0, 1]) {
    const opaque = await sharp({ create: { width: 16, height: 9, channels: 4, background: { r: 20, g: 50, b: 80, alpha } } }).png().toBuffer();
    await assert.rejects(parseCreativeOutputs({ output_image: { mime_type: 'image/png', data: opaque.toString('base64') } }, req, 16, 9));
  }
});
test('mocked masked edit preserves outside pixels and output bytes without client compositing', async () => {
  const req = await input(); req.kind = 'edit_object'; req.params = { imageSize: '1K', prompt: 'cup', mask: req.source };
  const base = await sharp(Buffer.from(req.source.base64Data, 'base64')).ensureAlpha().raw().toBuffer();
  const changed = Buffer.from(base); changed[0] = 250;
  const output = await sharp(changed, { raw: { width: 16, height: 9, channels: 4 } }).png().toBuffer();
  const parsed = await parseCreativeOutputs({ output_image: { mime_type: 'image/png', data: output.toString('base64') } }, req, 16, 9);
  assert.deepEqual(parsed[0].bytes, output);
  const pixels = await sharp(parsed[0].bytes).raw().toBuffer(); assert.deepEqual(pixels.subarray(4), base.subarray(4));
});

for (const kind of ['edit_object', 'cutout', 'upscale'] as const) test(`${kind} expired hard-timeout claim recovers using the same id`, async () => {
  const state = await editSetup('key'); const { req, deps, deliveries, events } = state;
  req.data.kind = kind;
  req.data.params = kind === 'upscale' ? { imageSize: '2K' } : { imageSize: '1K', prompt: 'cup', ...(kind === 'cutout' ? { alignment: 'canvas' } : {}) };
  if (kind === 'upscale') state.output.steps[1].content[0].data = (await png(32, 18)).toString('base64');
  const validated = validateCreativeRequest(req.data, 'key');
  deliveries.set(`caller:${req.data.idempotencyKey}`, { fingerprint: createHash('sha256').update(JSON.stringify(validated)).digest('hex'),
    attemptId: 'old-worker', createdAt: deps.now() - 700000, leaseExpiresAt: deps.now() - 100000, storageGeneration: '1' });
  await runCreativeAction(req, 'key', deps); await runCreativeAction(req, 'key', deps);
  assert.equal(events.filter(e => e === 'provider').length, 1);
});
for (const size of ['2K', '4K'] as const) test(`upscale ${size} validates exact documented scaled dimensions, preserves PNG bytes and returns only Storage URLs`, async () => {
  const req = await input(); req.kind = 'upscale'; req.params = { imageSize: size };
  const factor = size === '2K' ? 2 : 4;
  const bytes = await png(16 * factor, 16 * factor);
  const outputs = await parseCreativeOutputs({ output_image: { mime_type: 'image/png', data: bytes.toString('base64') } }, req, 16, 16);
  assert.deepEqual(outputs[0].bytes, bytes);
  await assert.rejects(parseCreativeOutputs({ output_image: { mime_type: 'image/png', data: (await png()).toString('base64') } }, req, 16, 16));
  let options: any;
  const stored = await storeCreativeOutputs('caller', req, outputs, { name: 'offline', file: () => ({ save: async (_bytes: any, value: any) => { options = value; } }) } as any);
  assert.equal(options.metadata.contentDisposition, `attachment; filename="pixtaffy-${size}.png"`);
  assert.equal(stored[0].width, 16 * factor); assert.equal(stored[0].hasAlpha, true); assert.match(stored[0].imageUrl, /^https:/);
  assert.equal(JSON.stringify(stored).includes('base64'), false);
});
test('binary grayscale PNG mask is accepted as well as RGB masks', async () => {
  const req = await input(); req.kind = 'edit_object';
  const data = Buffer.alloc(16 * 9); data[0] = 255;
  const mask = await sharp(data, { raw: { width: 16, height: 9, channels: 1 } }).png().toBuffer();
  req.params = { imageSize: '1K', prompt: 'cup', mask: { mimeType: 'image/png', base64Data: mask.toString('base64') } };
  await validateCreativePixels(req);
});

test('Brand Lock tagged masks allow twelve references; extra images and specialized references fail closed', async () => {
  const base = await input();
  const request = { ...base, kind: 'edit_object' as const, params: { imageSize: '1K' as const, prompt: 'Brand Lock: #ABCDEF', mask: base.source }, references: Array(12).fill(base.source) };
  const valid = validateCreativeRequest(request, 'key');
  const wire = buildNb3Interaction(valid, 1024, 1024);
  assert.equal(wire.input.filter((part: any) => part.type === 'image').length, 14);
  assert.equal(wire.input[0].annotations[0].reference_type, 'base_image');
  assert.equal(wire.input[1].annotations[0].reference_type, 'mask');
  assert.ok(wire.input.slice(2, 14).every((part: any) => part.annotations === undefined));
  request.references.push(base.source);
  assert.throws(() => validateCreativeRequest(request, 'key'), /14 total input/);
  for (const kind of ['upscale', 'split_layers', 'cutout'] as const) {
    const params = kind === 'upscale' ? { imageSize: '2K' } : kind === 'split_layers' ? { imageSize: '1K', layerCount: 4 } : { imageSize: '1K', prompt: 'Isolate subject', alignment: 'canvas' };
    assert.throws(() => validateCreativeRequest({ ...base, kind, params, references: [base.source] }, 'key'), /References are supported for object edits only/);
  }
});

test('lock-off object edit golden contract stays identical for credits and BYOK, with no references key', async () => {
  const base = await input();
  for (const route of ['key', 'credits'] as const) {
    const request = { ...base, route, kind: 'edit_object' as const, params: { imageSize: '1K' as const, prompt: 'Recolor to exactly #ABCDEF', hex: '#ABCDEF' } };
    assert.deepEqual(validateCreativeRequest(request, route), request);
    assert.equal(Object.prototype.hasOwnProperty.call(validateCreativeRequest(request, route), 'references'), false);
    assert.deepEqual(buildNb3Interaction(request, 1600, 900), { model: 'gemini-nano-banana-3', input: [{ type: 'image', mime_type: base.source.mimeType, data: base.source.base64Data }, { type: 'text', text: request.params.prompt }], generation_config: { thinking_level: 'medium' }, response_format: { type: 'image', mime_type: 'image/png', image_size: '1K', aspect_ratio: '16:9' } });
  }
});


test('edit aggregate budget counts source, mask and references before any spend', async () => {
  const req = await input(); req.kind = 'edit_object'; req.params = { imageSize: '1K', prompt: 'Synthetic', mask: { mimeType: 'image/png', base64Data: 'A'.repeat(3_000_000) } };
  req.source = { mimeType: 'image/png', base64Data: 'A'.repeat(3_000_000) };
  req.references = [{ mimeType: 'image/png', base64Data: 'A'.repeat(3_000_000) }];
  assert.doesNotThrow(() => validateCreativeRequest(req, 'key'));
  req.references[0].base64Data += 'A';
  assert.throws(() => validateCreativeRequest(req, 'key'), /Combined input/);
  for (const route of ['credits', 'key'] as const) {
    const { deps, req: call, events } = await editSetup(route);
    call.data = { ...req, route };
    await assert.rejects(runCreativeAction(call, route, deps), /Combined input/);
    for (const event of ['reserve', 'hold', 'provider', 'store']) assert.equal(events.includes(event), false);
  }
});

test('BYOK real request builder carries tagged base and mask plus all twelve references', async () => {
  const { req, deps, output } = await editSetup('key');
  output.steps[1].content[0].data = (await png()).toString('base64');
  req.data.params.mask = { mimeType: 'image/png', base64Data: (await sharp({ create: { width: 16, height: 9, channels: 4, background: '#FFFFFF' } }).png().toBuffer()).toString('base64') };
  req.data.references = Array.from({ length: 12 }, () => ({ ...req.data.source }));
  let captured: any;
  const generate = deps.generate;
  deps.generate = async (key, wire) => { captured = wire; return generate(key, wire); };
  await runCreativeAction(req, 'key', deps);
  assert.equal(captured.model, 'gemini-nano-banana-3');
  const images = captured.input.filter((part: any) => part.type === 'image');
  assert.equal(images.length, 14);
  assert.deepEqual(images[0], { type: 'image', mime_type: req.data.source.mimeType, data: req.data.source.base64Data, annotations: [{ type: 'image_metadata', reference_type: 'base_image' }] });
  assert.deepEqual(images[1], { type: 'image', mime_type: 'image/png', data: req.data.params.mask.base64Data, annotations: [{ type: 'image_metadata', reference_type: 'mask' }] });
  assert.deepEqual(images.slice(2), req.data.references.map((part: any) => ({ type: 'image', mime_type: part.mimeType, data: part.base64Data })));
  req.data.references.push(req.data.source);
  assert.throws(() => validateCreativeRequest(req.data, 'key'), /14 total/);
});


test('installed Gemini SDK serializes all fourteen mask/reference image parts unchanged', async t => {
  const req = await input(); req.kind = 'edit_object'; req.params = { imageSize: '2K', prompt: 'Synthetic exact palette', mask: req.source };
  req.references = Array.from({ length: 12 }, () => ({ ...req.source }));
  const wire = buildNb3Interaction(validateCreativeRequest(req, 'key'), 16, 9);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    calls++;
    const sent = new Request(url, options);
    assert.match(sent.url, /v1beta\/interactions/);
    assert.equal(sent.headers.get('Api-Revision'), '2026-05-20');
    const body: any = await sent.json();
    assert.deepEqual(body, wire);
    assert.equal(body.input.filter((part: any) => part.type === 'image').length, 14);
    assert.equal(body.input[0].annotations[0].reference_type, 'base_image');
    assert.equal(body.input[1].annotations[0].reference_type, 'mask');
    return new Response(JSON.stringify({ id: 'synthetic', steps: [] }), { headers: { 'Content-Type': 'application/json' } });
  });
  await creativeDependencies.generate('synthetic', wire);
  assert.equal(calls, 1);
});

async function nativeLayers(count = 4, background: 'jpeg' | 'png' = 'jpeg', width = 1344, height = 756) {
  const raw = Buffer.alloc(width * height * 4); raw.fill(255, 4, 16);
  const fg = await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
  const bg = await sharp(await png(width, height)).removeAlpha()[background]().toBuffer();
  return [bg, ...Array(count - 1).fill(fg)].map((bytes, i) => `data:image/${i ? 'png' : background};base64,${bytes.toString('base64')}`);
}
async function fundedSetup() {
  const state = await setup(); state.req.data.route = 'credits';
  const images = await nativeLayers();
  const settled = new Map<string, number>();
  const balance = { value: 20000 };
  const reservations = new Map<string, boolean>();
  state.deps.openRouterKey = () => 'synthetic';
  state.deps.reserveCredits = async opts => {
    state.events.push('reserve'); assert.equal(opts.milliCredits, creativePrice('split_layers', state.req.data.params).milliCredits);
    const id = opts.idempotencyKey; reservations.set(id, false); balance.value -= opts.milliCredits;
    return { reservationId: id, balanceMilliCredits: balance.value } as any;
  };
  state.deps.releaseReservation = async ({ reservationId }) => {
    state.events.push('release'); if (!reservations.get(reservationId!)) { balance.value += 8000; reservations.set(reservationId!, true); }
  };
  state.deps.commitReservation = async ({ reservationId }) => { state.events.push('commit'); reservations.set(reservationId!, true); };
  state.deps.reserveSpendCapacity = async provider => { assert.equal(provider, 'openrouter'); state.events.push('hold'); };
  state.deps.releaseSpendCapacity = async provider => { assert.equal(provider, 'openrouter'); state.events.push('unhold'); };
  state.deps.recordSpendWithRetry = async (provider, cost, _model, _ceiling, hold) => {
    assert.equal(provider, 'openrouter'); state.events.push('spend'); settled.set(hold, cost); return true;
  };
  state.deps.generateCreditLayers = async wire => {
    state.events.push('provider'); assert.equal(wire.prompt, buildFundedLayersPrompt(state.req.data));
    return { images, actualCostUsd: 0.1524255, usage: { cost: 0.1524255 }, providerRequestId: 'synthetic' };
  };
  return { ...state, images, settled, balance };
}

test('funded native chat has exact verified transport, high reasoning, timeout and one request', async t => {
  let calls = 0;
  const images = await nativeLayers(3);
  t.mock.method(globalThis, 'fetch', async (url: any, opts: any) => {
    calls++; assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions'); assert.equal(opts.method, 'POST');
    assert.ok(opts.signal instanceof AbortSignal); assert.equal(opts.headers.Authorization, 'Bearer synthetic');
    assert.equal(opts.headers['HTTP-Referer'], 'https://pixtaffy.com'); assert.equal(opts.headers['X-Title'], 'PixTaffy');
    assert.deepEqual(JSON.parse(opts.body), { model: 'google/gemini-nano-banana-3', modalities: ['image', 'text'], reasoning: { effort: 'high' },
      image_config: { image_size: '2K', aspect_ratio: '16:9' }, messages: [{ role: 'user', content: [
        { type: 'text', text: 'Synthetic decomposition' }, { type: 'image_url', image_url: { url: images[0] } }] }] });
    return new Response(JSON.stringify({ id: 'synthetic', choices: [{ message: { images: images.map(url => ({ image_url: { url } })) } }], usage: { cost: 0.1524255 } }));
  });
  const result = await generateOpenRouterLayersCore({ apiKey: 'synthetic', prompt: 'Synthetic decomposition', source: images[0], imageSize: '2K', aspectRatio: '16:9' });
  assert.deepEqual(result.images, images); assert.equal(result.actualCostUsd, 0.1524255); assert.equal(result.providerRequestId, 'synthetic'); assert.equal(calls, 1);
  assert.equal(OPENROUTER_NB3_CAPABILITIES.splitLayers, true);
  for (const field of ['task', 'mask', 'background'] as const) assert.equal(OPENROUTER_NB3_CAPABILITIES[field], false);
});
for (const failure of ['400', '429', '502', 'TimeoutError', 'network']) test(`chat ${failure} is safe and never retries`, async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; if (/^\d/.test(failure)) return new Response('PRIVATE', { status: Number(failure) }); throw Object.assign(new Error('PRIVATE'), { name: failure }); });
  await assert.rejects(generateOpenRouterLayersCore({ apiKey: 'synthetic', prompt: 'Synthetic', source: 'data:image/png;base64,AAAA', imageSize: '1K', aspectRatio: '1:1' }), error => {
    assert.doesNotMatch((error as Error).message, /PRIVATE|synthetic/); return true;
  }); assert.equal(calls, 1);
});
for (const format of ['jpeg', 'png'] as const) test(`opaque ${format} background and genuine alpha foregrounds normalize to full-canvas RGBA PNG`, async () => {
  const images = await nativeLayers(3, format), result = await normalizeOpenRouterLayers(images, 3, 16, 9, '1K');
  for (const layer of result) { const meta = await sharp(layer.bytes).metadata(); assert.equal(meta.format, 'png'); assert.equal(meta.channels, 4); assert.equal(meta.width, 1344); assert.equal(meta.height, 756); }
  const original = await sharp(Buffer.from(images[1].split(',')[1], 'base64')).raw().toBuffer();
  assert.deepEqual(await sharp(result[1].bytes).raw().toBuffer(), original);
});
for (const [width, height, outputWidth, outputHeight, tier] of [
  [2048, 2048, 1024, 1024, '1K'],
  [2048, 1152, 1344, 756, '1K'],
  [1536, 2048, 1752, 2336, '2K'],
  [2048, 1152, 2720, 1530, '2K'],
  [2048, 1152, 1346, 754, '1K'],
] as const) test(`tier-scaled ${width}x${height} source accepts native ${outputWidth}x${outputHeight} ${tier} canvas without resizing`, async () => {
  const images = await nativeLayers(3, 'jpeg', outputWidth, outputHeight);
  const result = await normalizeOpenRouterLayers(images, 3, width, height, tier);
  assert.equal(result.length, 3);
  for (const layer of result) {
    const meta = await sharp(layer.bytes).metadata();
    assert.equal(meta.width, outputWidth); assert.equal(meta.height, outputHeight);
    assert.equal(meta.channels, 4); assert.equal(meta.format, 'png');
  }
  for (let i = 0; i < images.length; i++) {
    const original = await sharp(Buffer.from(images[i].split(',')[1], 'base64')).ensureAlpha().raw().toBuffer();
    assert.deepEqual(await sharp(result[i].bytes).raw().toBuffer(), original);
  }
});
for (const [edge, tier] of [[1100, '1K'], [2200, '2K']] as const) test(`${tier} rejects an oversized ${edge}px native canvas`, async () => {
  await assert.rejects(normalizeOpenRouterLayers(await nativeLayers(3, 'jpeg', edge, edge), 3, 2048, 2048, tier));
});
for (const failure of ['opaque', 'empty', 'missing-alpha', 'wrong-count', 'two', 'seven', 'dimensions', 'source-aspect', 'corrupt', 'truncated', 'url', 'mime', 'oversized', 'bad-base64']) test(`native layer validation rejects ${failure}`, async () => {
  let images = await nativeLayers(3); let count = 3, width = 16;
  if (['opaque', 'empty', 'missing-alpha'].includes(failure)) {
    let image = sharp({ create: { width: 1344, height: 756, channels: 4, background: { r: 1, g: 2, b: 3, alpha: failure === 'empty' ? 0 : 1 } } });
    if (failure === 'missing-alpha') image = image.removeAlpha(); images[1] = `data:image/png;base64,${(await image.png().toBuffer()).toString('base64')}`;
  }
  if (failure === 'wrong-count') count = 4;
  if (failure === 'two') { count = 2; images = images.slice(0, 2); }
  if (failure === 'seven') { count = 7; images = Array(7).fill(images[1]); }
  if (failure === 'dimensions') images[1] = `data:image/png;base64,${(await png(17, 9)).toString('base64')}`;
  if (failure === 'source-aspect') width = 9;
  if (failure === 'corrupt') images[1] = 'data:image/png;base64,AAAA';
  if (failure === 'truncated') images[1] = `data:image/png;base64,${(await png()).subarray(0, 24).toString('base64')}`;
  if (failure === 'url') images[1] = 'https://internal.invalid/image.png';
  if (failure === 'mime') images[1] = images[1].replace('image/png', 'image/svg+xml');
  if (failure === 'oversized') images[1] = 'data:image/png;base64,' + 'A'.repeat(40_000_001);
  if (failure === 'bad-base64') images[1] = 'data:image/png;base64,AA=A';
  await assert.rejects(normalizeOpenRouterLayers(images, count, width, 9, '1K'));
});
test('funded 2048-square source delivers three native 1024-square layers at 1K and replays without a second charge', async () => {
  const { deps, req, events, settled, balance } = await fundedSetup();
  req.data.source.base64Data = (await png(2048, 2048)).toString('base64');
  req.data.params.layerCount = 3;
  const images = await nativeLayers(3, 'jpeg', 1024, 1024);
  deps.generateCreditLayers = async wire => {
    events.push('provider'); assert.equal(wire.imageSize, '1K'); assert.equal(wire.aspectRatio, '1:1');
    return { images, actualCostUsd: 0.1524255, usage: { cost: 0.1524255 }, providerRequestId: 'synthetic' };
  };
  const result = await runCreativeAction(req, 'credits', deps);
  assert.equal(result.milliCreditsCharged, 6000); assert.equal(balance.value, 14000);
  assert.equal(result.outputs.length, 3);
  for (const output of result.outputs) { assert.equal(output.width, 1024); assert.equal(output.height, 1024); }
  assert.deepEqual(await runCreativeAction(req, 'credits', deps), result);
  assert.equal(events.filter(event => event === 'provider').length, 1);
  assert.deepEqual([...settled.values()], [0.1524255]);
});
test('native canvases reject unequal layers even when both canvases match the source aspect', async () => {
  const images = await nativeLayers(3);
  images[1] = (await nativeLayers(3, 'jpeg', 32, 18))[1];
  await assert.rejects(normalizeOpenRouterLayers(images, 3, 2048, 1152, '1K'));
});
test('funded layers reserve fixed price, checkpoint actual cost, store, commit and replay exactly once', async () => {
  const { deps, req, events, deliveries, settled, balance } = await fundedSetup();
  const result = await runCreativeAction(req, 'credits', deps);
  assert.equal(result.milliCreditsCharged, 8000); assert.equal(balance.value, 12000); assert.equal(result.outputs.length, 4);
  assert.equal(deliveries.get(`caller:${req.data.idempotencyKey}`).cost, 0.1524255);
  assert.deepEqual(await runCreativeAction(req, 'credits', deps), result); assert.equal(balance.value, 12000);
  assert.equal(events.filter(e => e === 'provider').length, 1); assert.deepEqual([...settled.values()], [0.1524255]);
  assert.ok(events.indexOf('spend') > events.indexOf('store')); assert.equal(events.includes('unhold'), false);
});
for (const failure of ['count', 'malformed', 'storage', 'durable', 'timeout', 'upstream']) test(`funded ${failure} refunds user and accounts for billed versus unbilled spend`, async () => {
  const { deps, req, settled, events, balance, images } = await fundedSetup();
  const generate = deps.generateCreditLayers, write = deps.write;
  if (failure === 'count') images.pop();
  if (failure === 'malformed') images[1] = 'https://internal.invalid';
  if (failure === 'storage') deps.store = async () => { throw new Error('PRIVATE'); };
  if (failure === 'durable') deps.write = async (...args) => { if ((args[2] as any).result) throw new Error('PRIVATE'); return write(...args); };
  if (failure === 'timeout' || failure === 'upstream') deps.generateCreditLayers = async () => { throw { status: failure === 'timeout' ? 504 : 502 }; };
  await assert.rejects(runCreativeAction(req, 'credits', deps)); assert.equal(balance.value, 20000); assert.equal(events.includes('commit'), false);
  const billed = !['timeout', 'upstream'].includes(failure);
  assert.deepEqual([...settled.values()], billed ? [0.1524255] : []); assert.equal(events.includes('unhold'), !billed);
  deps.generateCreditLayers = generate;
});
for (const cost of [null, 0, 0.99]) test(`funded actual cost ${cost} preserves zero, above-ceiling cost and missing-cost fallback`, async () => {
  const { deps, req, settled, images } = await fundedSetup();
  deps.generateCreditLayers = async () => ({ images, actualCostUsd: cost, usage: { total_input_tokens: 100 }, providerRequestId: null });
  await runCreativeAction(req, 'credits', deps);
  assert.deepEqual([...settled.values()], [cost ?? creativeUsageCost({ usage: { total_input_tokens: 100 } }, 4, '1K')]);
});
for (const stage of ['claim', 'cost', 'delivery', 'commit', 'spend'] as const) test(`funded lost ${stage} acknowledgement recovers without a second charge`, async () => {
  const { deps, req, balance, settled, events } = await fundedSetup();
  let lost = false;
  const write = deps.write, commit = deps.commitReservation, spend = deps.recordSpendWithRetry;
  deps.write = async (...args) => { await write(...args); const value = args[2] as any;
    if (!lost && (stage === 'claim' && !value.reservationId || stage === 'cost' && typeof value.cost === 'number' && !value.result || stage === 'delivery' && value.result)) { lost = true; throw new Error('lost ack'); }
  };
  deps.commitReservation = async opts => { await commit(opts); if (!lost && stage === 'commit') { lost = true; throw new Error('lost ack'); } };
  deps.recordSpendWithRetry = async (...args) => { const done = await spend(...args); if (!lost && stage === 'spend') { lost = true; throw new Error('lost ack'); } return done; };
  if (stage === 'commit' || stage === 'spend') await assert.rejects(runCreativeAction(req, 'credits', deps));
  else await runCreativeAction(req, 'credits', deps);
  await runCreativeAction(req, 'credits', deps); assert.equal(balance.value, 12000); assert.equal(settled.size, 1);
  assert.equal(events.filter(e => e === 'provider').length, 1);
});
test('expired funded hard-timeout cost checkpoint settles prior hold before takeover and never releases it for free', async () => {
  const { deps, req, deliveries, settled, events } = await fundedSetup();
  const fingerprint = createHash('sha256').update(JSON.stringify(validateCreativeRequest(req.data, 'credits'))).digest('hex');
  deliveries.set(`caller:${req.data.idempotencyKey}`, { fingerprint, storageGeneration: '1', attemptId: 'dead', leaseExpiresAt: 1, reservationId: 'old', hold: 'old-hold', provider: 'openrouter', cost: 0.1524255, ceiling: 0.56 });
  await runCreativeAction(req, 'credits', deps); await runCreativeAction(req, 'credits', deps);
  assert.equal(settled.get('old-hold'), 0.1524255); assert.equal(settled.size, 2); assert.equal(events.includes('unhold'), false); assert.equal(events.filter(e => e === 'provider').length, 1);
});
test('deferred billed settlement retains the durable checkpoint through a failed response and expired lease', async () => {
  const { deps, req, deliveries, settled } = await fundedSetup();
  const spend = deps.recordSpendWithRetry; deps.recordSpendWithRetry = async () => false;
  deps.store = async () => { throw new Error('offline storage'); };
  await assert.rejects(runCreativeAction(req, 'credits', deps));
  const claim = deliveries.get(`caller:${req.data.idempotencyKey}`); assert.equal(claim.cost, 0.1524255);
  deps.now = () => claim.leaseExpiresAt + 1; deps.recordSpendWithRetry = spend;
  await assert.rejects(runCreativeAction(req, 'credits', deps)); assert.equal(settled.get(claim.hold), 0.1524255);
});

test('chat missing-cost fallback counts prompt, completion and included reasoning tokens once', () => {
  assert.equal(creativeUsageCost({ usage: { prompt_tokens: 1247, completion_tokens: 9994, completion_tokens_details: { reasoning_tokens: 5216 } } }, 3, '1K'), 3 * 0.0336 + (1247 * 1.5 + 9994 * 7.5) / 1000000);
});
test('funded Storage failure refunds, settles actual spend, then same-id retry stores one charged result', async () => {
  const { deps, req, events, balance, settled } = await fundedSetup(); const store = deps.store;
  deps.store = async () => { throw Error('offline'); };
  await assert.rejects(runCreativeAction(req, 'credits', deps)); assert.equal(balance.value, 20000); assert.equal(settled.size, 1);
  deps.store = store; const result = await runCreativeAction(req, 'credits', deps);
  await runCreativeAction(req, 'credits', deps);
  assert.equal(balance.value, 12000); assert.equal(result.outputs.length, 4); assert.equal(settled.size, 2);
  assert.equal(events.filter(e => e === 'provider').length, 2);
});
test('funded stale billed writer is fenced from overwriting takeover delivery and both real provider costs settle', async () => {
  const { deps, req, deliveries, images, settled } = await fundedSetup();
  let now = 1, finish!: () => void, entered!: () => void, calls = 0;
  deps.now = () => now;
  const waiting = new Promise<void>(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  deps.generateCreditLayers = async () => { if (++calls === 1) { entered(); await waiting; } return { images, actualCostUsd: 0.1524255, usage: null, providerRequestId: null }; };
  const stale = runCreativeAction(req, 'credits', deps), rejected = assert.rejects(stale);
  await started; now += 600001;
  const winner = await runCreativeAction(req, 'credits', deps);
  const saved = structuredClone(deliveries.get(`caller:${req.data.idempotencyKey}`));
  finish(); await rejected;
  assert.deepEqual(deliveries.get(`caller:${req.data.idempotencyKey}`), saved);
  assert.deepEqual(await runCreativeAction(req, 'credits', deps), winner); assert.equal(settled.size, 2);
});
test('native billed malformed image container still returns cost for checkpointing', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ usage: { cost: 0.15 }, choices: [{ message: { images: { invalid: true } } }] })));
  const generated = await generateOpenRouterLayersCore({ apiKey: 'synthetic', prompt: 'Synthetic', source: '', imageSize: '1K', aspectRatio: '1:1' });
  assert.equal(generated.actualCostUsd, 0.15); assert.equal(generated.images, null);
});

test('real OpenRouter spend hold settlement survives lost transaction acknowledgement and remains exactly once on replay', async t => {
  const docs = new Map<string, any>(); let loseAck = false;
  const fakeDb = { doc: (path: string) => ({ path }), runTransaction: async (run: any) => {
    const value = await run({ get: async (ref: any) => ({ exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
      set: (ref: any, data: any, opts?: any) => docs.set(ref.path, { ...(opts?.merge ? docs.get(ref.path) : {}), ...data }),
      update: (ref: any, data: any) => docs.set(ref.path, { ...docs.get(ref.path), ...data }) });
    if (loseAck) { loseAck = false; throw Error('lost ack'); } return value;
  } };
  t.mock.method(require('firebase-admin/firestore'), 'getFirestore', () => fakeDb);
  const hold = '2026-12-08-synthetic-funded';
  await reserveSpendCapacity('openrouter', 0.42, hold); loseAck = true;
  assert.equal(await recordSpendWithRetry('openrouter', 0.1524255, 'gemini-nano-banana-3', 0.42, hold, { sleep: async () => {} }), true);
  await recordSpendWithRetry('openrouter', 0.1524255, 'gemini-nano-banana-3', 0.42, hold);
  assert.equal(docs.get('systemSpend/2026-12-08').openrouterUsd, 0.1524255);
  assert.equal(docs.get('systemSpend/2026-12-08').openrouterReservedUsd, 0);
  assert.equal(docs.get(`systemSpend/2026-12-08/holds/${hold}`).state, 'settled');
});

for (const imageSize of ['1K', '2K'] as const) for (const count of [3, 4, 5, 6]) test(`funded ${count} layers at ${imageSize} honors approved count and exact price`, async () => {
  const { deps, req, balance } = await fundedSetup();
  req.data.params = { layerCount: count, imageSize };
  const images = await nativeLayers(count, 'jpeg', ...(imageSize === '2K' ? [2720, 1530] as const : [1344, 756] as const));
  deps.generateCreditLayers = async wire => { assert.equal(wire.imageSize, imageSize); assert.match(wire.prompt, new RegExp(`exactly ${count}`)); return { images, actualCostUsd: 0.15, usage: null, providerRequestId: null }; };
  const result = await runCreativeAction(req, 'credits', deps);
  assert.equal(result.outputs.length, count); assert.equal(result.milliCreditsCharged, count * 2000);
  assert.equal(balance.value, 20000 - count * 2000);
});

for (const [width, height, outputWidth, outputHeight, tier] of [
  [2048, 1152, 1344, 756, '1K'], [2048, 1152, 2720, 1530, '2K'],
  [256, 2048, 352, 2816, '1K'], [256, 2048, 704, 5632, '2K'],
  [2000, 1130, 1346, 754, '1K'], [256, 2048, 706, 5630, '2K'],
] as const) test(`documented NB3 canvas ${outputWidth}x${outputHeight} ${tier} accepts native aspect and rounding without resizing`, async () => {
  const images = await nativeLayers(3, 'png', outputWidth, outputHeight);
  const layers = await normalizeOpenRouterLayers(images, 3, width, height, tier);
  assert.equal(layers[0].width, outputWidth); assert.equal(layers[0].height, outputHeight);
  assert.deepEqual(await sharp(layers[1].bytes).raw().toBuffer(), await sharp(Buffer.from(images[1].split(',')[1], 'base64')).raw().toBuffer());
});
for (const [width, height, tier] of [[2720, 1530, '1K'], [4096, 4096, '2K'], [8192, 1024, '1K']] as const) test(`rejects over-budget ${width}x${height} ${tier}`, async () => {
  const { nb3NativeDimensionsMatch, nearestGeminiAspectRatio } = await import('./geminiImageCapabilities');
  assert.equal(nb3NativeDimensionsMatch(width, height, nearestGeminiAspectRatio(`${width}:${height}`), tier), false);
});

test('translate validates allowlist, glossary sanitizing, length and total input capacity', async () => {
  const request = { ...await input(), route: 'credits', kind: 'translate', params: { imageSize: '1K', language: 'es', glossary: ['Pix\u0000Taffy', 'Brand Name'] }, references: Array(13).fill((await input()).source) };
  const valid = validateCreativeRequest(request, 'credits');
  assert.deepEqual(valid.params.glossary, ['PixTaffy', 'Brand Name']);
  for (const phrase of ['es', 'layout', 'fonts', 'colors', '"PixTaffy"', '"Brand Name"']) assert.ok(valid.params.prompt!.includes(phrase));
  assert.equal(creativePrice('translate', valid.params).milliCredits, 2000);
  request.references.push(request.references[0]); assert.throws(() => validateCreativeRequest(request, 'credits'), /14 total/);
  request.references = [];
  for (const language of ['xx', 'ES', '', undefined]) assert.throws(() => validateCreativeRequest({ ...request, params: { ...request.params, language } }, 'credits'));
  for (const glossary of [Array(31).fill('term'), ['x'.repeat(501)], [42], 'term']) assert.throws(() => validateCreativeRequest({ ...request, params: { ...request.params, glossary } }, 'credits'));
});

async function translateSetup(route: 'key' | 'credits') {
  const state = await editSetup(route);
  const native = (await png(1344, 756)).toString('base64');
  state.deps.generateCredit = async () => { state.events.push('provider'); return { base64Data: native, mimeType: 'image/png', actualCostUsd: 0.04 } as any; };
  state.deps.generate = async () => { state.events.push('provider'); return { output_image: { mime_type: 'image/png', data: native } }; };
  state.req.data.kind = 'translate'; state.req.data.params = { imageSize: '1K', language: 'es', glossary: ['PixTaffy'] };
  return state;
}
for (const route of ['credits', 'key'] as const) test(`translate ${route} one image uses existing settlement, URL storage and idempotent replay`, async () => {
  const state = await translateSetup(route);
  const result = await runCreativeAction(state.req, route, state.deps);
  assert.equal(result.kind, 'translate'); assert.equal(result.outputs.length, 1);
  assert.match(result.outputs[0].imageUrl, /^https:/); assert.equal('base64Data' in result.outputs[0], false);
  assert.deepEqual(await runCreativeAction(state.req, route, state.deps), result);
  assert.equal(state.events.filter(event => event === 'provider').length, 1);
  assert.equal(state.events.filter(event => event === 'reserve').length, route === 'credits' ? 1 : 0);
});

test('translate credits capture actual typed source first plus brand references through shared core', async t => {
  const state = await translateSetup('credits'); state.req.data.references = [state.req.data.source, state.req.data.source];
  state.req.data.params.constraints = 'Brand Lock: exact #ABCDEF palette and Mona Sans font.';
  const image = (await png(1344, 756)).toString('base64'); let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    calls++; const body = JSON.parse(options.body);
    assert.equal(body.model, 'google/gemini-nano-banana-3');
    assert.deepEqual(body.messages[0].content.slice(1), [state.req.data.source, ...state.req.data.references].map((part: any) => ({ type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.base64Data}` } })));
    for (const phrase of ['es', 'layout', 'fonts', 'colors', '"PixTaffy"', '#ABCDEF', 'Mona Sans']) assert.ok(body.messages[0].content[0].text.includes(phrase));
    for (const field of ['mask', 'task', 'thinking', 'background']) assert.equal(field in body, false);
    return new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${image}` } }] } }], usage: { cost: 0.04 } }), { headers: { 'Content-Type': 'application/json' } });
  });
  state.deps.generateCredit = generateOpenRouterImageCore;
  await runCreativeAction(state.req, 'credits', state.deps); assert.equal(calls, 1);
});

test('translate BYOK actual SDK uses image and text, medium thinking, v1beta and Api-Revision', async t => {
  const state = await translateSetup('key'); let calls = 0;
  const data = (await png(1344, 756)).toString('base64');
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    const request = new Request(url, options); const body: any = await request.json(); calls++;
    assert.match(request.url, /v1beta\/interactions/); assert.equal(request.headers.get('Api-Revision'), '2026-05-20');
    assert.equal(body.model, 'gemini-nano-banana-3'); assert.equal(body.input[0].type, 'image'); assert.equal(body.input[1].type, 'text');
    assert.equal(body.generation_config.thinking_level, 'medium'); assert.equal(body.generation_config.image_config, undefined);
    return new Response(JSON.stringify({ id: 'synthetic', steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data }] }] }), { headers: { 'Content-Type': 'application/json' } });
  });
  state.deps.generate = creativeDependencies.generate;
  await runCreativeAction(state.req, 'key', state.deps); assert.equal(calls, 1);
});
for (const reason of ['validation', 'timeout', 'provider'] as const) test(`translate ${reason} safely refunds while retaining billed provider spend`, async () => {
  const state = await translateSetup('credits');
  state.deps.generateCredit = async () => {
    if (reason === 'timeout') throw { name: 'TimeoutError', message: 'secret provider body' };
    if (reason === 'provider') throw Error('secret provider body');
    return { base64Data: (await png(400, 400)).toString('base64'), mimeType: 'image/png', actualCostUsd: 0.04 } as any;
  };
  await assert.rejects(runCreativeAction(state.req, 'credits', state.deps), error => !String(error).includes('secret'));
  assert.ok(state.events.includes('release'));
  assert.equal(state.events.includes('spend'), true);
  assert.equal(state.events.includes('unhold'), false);
});

test('F2 funded ordinary edit captures typed source and references at actual shared chat fetch', async t => {
  const state = await editSetup('credits'); state.req.data.references = [state.req.data.source];
  state.deps.generateCredit = generateOpenRouterImageCore; let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    calls++; const body = JSON.parse(options.body);
    assert.deepEqual(body.messages[0].content.slice(1), [state.req.data.source, ...state.req.data.references].map((part: any) => ({ type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.base64Data}` } })));
    assert.equal(body.messages[0].content[0].text, state.req.data.params.prompt);
    return new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${(await png(1344, 756)).toString('base64')}` } }] } }], usage: { cost: 0.04 } }), { headers: { 'Content-Type': 'application/json' } });
  });
  await runCreativeAction(state.req, 'credits', state.deps); assert.equal(calls, 1);
});

for (const format of ['jpeg', 'webp', 'png'] as const) test(`NB3 chat ${format} becomes PNG without geometry or alpha changes`, async t => {
  const source = sharp({ create: { width: 1344, height: 756, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 0.5 } } });
  const bytes = await source[format]().toBuffer();
  t.mock.method(globalThis, 'fetch', async (url: any, options: any) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.deepEqual(body.modalities, ['image', 'text']); assert.deepEqual(body.reasoning, { effort: 'medium' });
    assert.deepEqual(body.image_config, { image_size: '1K', aspect_ratio: '16:9' });
    for (const field of ['task', 'mask', 'background']) assert.equal(JSON.stringify(body).includes(`"${field}"`), false);
    return new Response(JSON.stringify({ id: 'synthetic-chat-id', usage: { cost: 0.0674925 }, choices: [{ message: { images: [{ image_url: { url: `data:image/${format};base64,${bytes.toString('base64')}` } }] } }] }));
  });
  const result = await generateOpenRouterImageCore({ apiKey: 'synthetic', modelSlug: 'google/gemini-nano-banana-3', prompt: 'synthetic', aspectRatio: '16:9', inputReferences: ['data:image/png;base64,YQ=='] });
  assert.equal(result.outputError, undefined); assert.equal(result.mimeType, 'image/png');
  assert.equal(result.actualCostUsd, 0.0674925); assert.equal(result.providerRequestId, 'synthetic-chat-id');
  const meta = await sharp(Buffer.from(result.base64Data, 'base64')).metadata();
  assert.equal(meta.width, 1344); assert.equal(meta.height, 756); assert.equal(meta.format, 'png');
  if (format !== 'jpeg') { assert.ok(meta.hasAlpha); const stats = await sharp(Buffer.from(result.base64Data, 'base64')).stats(); assert.ok(stats.channels[3].min > 0 && stats.channels[3].max < 255); }
});

for (const images of [[], [{ image_url: { url: 'https://example.invalid/image.png' } }], [{ image_url: { url: 'data:image/png;base64,YQ==' } }], [{ image_url: { url: 'data:image/png;base64,YQ==' } }, { image_url: { url: 'data:image/png;base64,Yg==' } }]]) test(`billed invalid chat output ${JSON.stringify(images).length} refunds credits and retains actual spend`, async t => {
  const state = await translateSetup('credits'); state.deps.generateCredit = generateOpenRouterImageCore;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(JSON.stringify({ id: 'synthetic-billed', usage: { cost: 0.0488925 }, choices: [{ message: { images } }] })); });
  const originalSpend = state.deps.recordSpendWithRetry;
  state.deps.recordSpendWithRetry = async (...args: any[]) => { assert.equal(args[1], 0.0488925); return (originalSpend as any)(...args); };
  await assert.rejects(runCreativeAction(state.req, 'credits', state.deps));
  assert.equal(calls, 1); assert.ok(state.events.includes('spend')); assert.ok(state.events.includes('release')); assert.equal(state.events.includes('unhold'), false);
});

for (const name of ['TimeoutError', 'Error']) test(`NB3 reference chat ${name} stays generic and never retries`, async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw Object.assign(new Error('private provider payload'), { name }); });
  await assert.rejects(generateOpenRouterImageCore({ apiKey: 'synthetic', modelSlug: 'google/gemini-nano-banana-3', prompt: 'synthetic', inputReferences: ['data:image/png;base64,YQ=='] }), error => !String(error).includes('private') && (error as Error).name === name);
  assert.equal(calls, 1);
});

for (const kind of ['edit_object', 'translate'] as const) {
  for (const cost of [undefined, null, 'invalid', -1, 0, 0.0674925]) {
    for (const malformed of [false, true]) test(`${kind} shared reference chat cost ${String(cost)} ${malformed ? 'refund' : 'delivery'} settles spend and preserves replay`, async t => {
      const state = kind === 'translate' ? await translateSetup('credits') : await editSetup('credits');
      const usage = { cost, prompt_tokens: 100, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 50 } };
      const expected = typeof cost === 'number' && cost >= 0 ? cost : creativeUsageCost({ usage }, 1, '1K', kind);
      const bytes = (await png(1344, 756)).toString('base64'); let calls = 0;
      t.mock.method(globalThis, 'fetch', async (url: any) => {
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions'); calls++;
        return new Response(JSON.stringify({ id: 'synthetic-cost', usage, choices: [{ message: { images: malformed ? [] : [{ image_url: { url: `data:image/png;base64,${bytes}` } }] } }] }));
      });
      state.deps.generateCredit = async wire => {
        const result = await generateOpenRouterImageCore(wire);
        assert.equal(result.actualCostUsd, typeof cost === 'number' && cost >= 0 ? cost : null);
        return result;
      };
      const settled: number[] = [];
      state.deps.recordSpendWithRetry = async (_provider, amount) => { settled.push(amount); return true; };
      if (malformed) await assert.rejects(runCreativeAction(state.req, 'credits', state.deps));
      else {
        const result = await runCreativeAction(state.req, 'credits', state.deps);
        assert.deepEqual(await runCreativeAction(state.req, 'credits', state.deps), result);
        assert.equal(state.events.filter(event => event === 'commit').length, 2);
      }
      assert.ok(settled.length >= 1); assert.ok(settled.every(amount => amount === expected));
      assert.equal(calls, 1); assert.equal(state.events.includes('unhold'), false);
      assert.equal(state.events.includes('release'), malformed);
      assert.equal(state.events.filter(event => event === 'reserve').length, 1);
    });
  }
}

for (const started of [false, true, undefined]) test(`expired cost:null claim provider marker ${started} reconciles once through duplicate takeover`, async () => {
  const { deps, req, deliveries, events, settled } = await fundedSetup();
  const fingerprint = createHash('sha256').update(JSON.stringify(validateCreativeRequest(req.data, 'credits'))).digest('hex');
  deliveries.set(`caller:${req.data.idempotencyKey}`, { fingerprint, storageGeneration: '1', attemptId: 'dead', leaseExpiresAt: 1,
    reservationId: 'old', hold: 'old-hold', provider: 'openrouter', cost: null, ceiling: 0.56, ...(started !== undefined ? { providerStarted: started } : {}) });
  const results = await Promise.allSettled([runCreativeAction(req, 'credits', deps), runCreativeAction(req, 'credits', deps)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  await runCreativeAction(req, 'credits', deps);
  assert.equal(events.filter(e => e === 'provider').length, 1);
  assert.equal(events.filter(e => e === 'release').length, 1);
  assert.equal(settled.get('old-hold'), started === false ? undefined : 0.56);
  assert.equal(events.filter(e => e === 'unhold').length, started === false ? 1 : 0);
});
for (const failure of ['timeout', 'network', 'reserve', 'marker', 'marker-ack', '400']) test(`funded ${failure} accounts unknown spend and refunds exactly once`, async () => {
  const { deps, req, events, settled, balance, deliveries } = await fundedSetup();
  const write = deps.write;
  if (failure === 'reserve') deps.reserveSpendCapacity = async () => { throw Error('pre-provider'); };
  if (failure === 'marker' || failure === 'marker-ack') deps.write = async (...args) => {
    if (args[2].providerStarted && args[2].cost === null) {
      if (failure === 'marker-ack') await write(...args);
      throw Error('marker write');
    }
    return write(...args);
  };
  if (['timeout', 'network', '400'].includes(failure)) deps.generateCreditLayers = async () => {
    assert.equal(deliveries.get(`caller:${req.data.idempotencyKey}`).providerStarted, true);
    events.push('provider'); throw failure === '400' ? { status: 400 } : { name: failure === 'timeout' ? 'TimeoutError' : 'Error' };
  };
  if (failure === 'marker-ack') {
    await runCreativeAction(req, 'credits', deps); await runCreativeAction(req, 'credits', deps);
    assert.equal(events.filter(e => e === 'provider').length, 1); assert.equal(settled.size, 1); assert.equal(balance.value, 12000); return;
  }
  await assert.rejects(runCreativeAction(req, 'credits', deps));
  assert.equal(balance.value, 20000); assert.equal(events.filter(e => e === 'release').length, 1);
  const possible = ['timeout', 'network'].includes(failure);
  assert.equal(events.includes('unhold'), !possible);
  assert.deepEqual([...settled.values()], possible ? [creativePrice('split_layers', req.data.params).costCeilingUsd] : []);
  if (['reserve', 'marker'].includes(failure)) assert.equal(events.includes('provider'), false);
});
test('funded valid lease prevents duplicate provider submission', async () => {
  const { deps, req, events } = await fundedSetup();
  let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; }); const generate = deps.generateCreditLayers;
  deps.generateCreditLayers = async wire => { events.push('waiting'); await gate; return generate(wire); };
  const first = runCreativeAction(req, 'credits', deps);
  while (!events.includes('waiting')) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(runCreativeAction(req, 'credits', deps), /still running/);
  assert.equal(events.includes('provider'), false); finish(); await first;
  assert.equal(events.filter(e => e === 'provider').length, 1);
});
test('server translation builds base glossary and constraints once, with a specific pre-spend bound', async () => {
  const { deps, req, events } = await translateSetup('credits');
  req.data.params.glossary = ['x'.repeat(500)]; req.data.params.constraints = 'Brand Lock: ' + 'y'.repeat(1988);
  const valid = validateCreativeRequest(req.data, 'credits');
  for (const term of ['Translate all visible', 'x'.repeat(500), 'Brand Lock:']) assert.equal(valid.params.prompt!.split(term).length, 2);
  req.data.params.constraints = 'x'.repeat(2001);
  await assert.rejects(runCreativeAction(req, 'credits', deps), /Brand Lock constraints are too long for translation/);
  assert.deepEqual(events, []);
  delete req.data.params.constraints; req.data.params.prompt = 'duplicate';
  assert.throws(() => validateCreativeRequest(req.data, 'credits'), /not a client base prompt/);
});
test('native tier lower and upper bounds accept all 14 ratios at both tiers', async () => {
  const { NB3_NATIVE_DIMENSIONS, nb3NativeDimensionsMatch, isSupportedSourceAspect } = await import('./geminiImageCapabilities');
  assert.equal(Object.keys(NB3_NATIVE_DIMENSIONS).length, 14);
  for (const [ratio, tiers] of Object.entries(NB3_NATIVE_DIMENSIONS)) for (const tier of ['1K', '2K'] as const) {
    const [w, h] = tiers[tier]; assert.ok(nb3NativeDimensionsMatch(w, h, ratio, tier)); assert.ok(isSupportedSourceAspect(w, h));
    assert.equal(nb3NativeDimensionsMatch(16, 16, ratio, tier), false);
    assert.equal(nb3NativeDimensionsMatch(w * 2, h * 2, ratio, tier), false);
    if (tier === '2K') assert.equal(nb3NativeDimensionsMatch(...tiers['1K'], ratio, tier), false);
  }
  assert.equal(nb3NativeDimensionsMatch(1, 1024, '1:1', '1K'), false);
  assert.equal(isSupportedSourceAspect(2048, 1024), false);
});
for (const kind of ['split_layers', 'translate'] as const) for (const edge of [16, 1024]) test(`funded ${kind} 2K rejects ${edge}px output, refunds and retains billed spend`, async () => {
  const state = kind === 'split_layers' ? await fundedSetup() : await translateSetup('credits');
  state.req.data.params.imageSize = '2K';
  state.req.data.source.base64Data = (await png(1024, 1024)).toString('base64');
  const costs: number[] = [];
  state.deps.recordSpendWithRetry = async (_provider, cost) => { costs.push(cost); return true; };
  state.deps.generateCreditLayers = async () => ({ images: await nativeLayers(4, 'png', edge, edge), actualCostUsd: 0.15 } as any);
  state.deps.generateCredit = async () => ({ base64Data: (await png(edge, edge)).toString('base64'), mimeType: 'image/png', actualCostUsd: 0.15 } as any);
  await assert.rejects(runCreativeAction(state.req, 'credits', state.deps));
  assert.ok(state.events.includes('release')); assert.equal(state.events.includes('unhold'), false); assert.deepEqual(costs, [0.15]);
});
for (const kind of ['split_layers', 'edit_object', 'translate', 'cutout'] as const) test(`${kind} unsupported 2:1 source is refused before claim reservation hold or provider`, async () => {
  const state = kind === 'translate' ? await translateSetup('key') : await editSetup('key');
  state.req.data.kind = kind;
  state.req.data.params = kind === 'split_layers' ? { layerCount: 4, imageSize: '1K' } : kind === 'translate' ? { imageSize: '1K', language: 'es' } : { imageSize: '1K', prompt: 'cup', alignment: 'canvas' };
  state.req.data.source.base64Data = (await png(2048, 1024)).toString('base64');
  state.deps.write = async () => { throw Error('must never claim'); };
  await assert.rejects(runCreativeAction(state.req, 'key', state.deps), /Resize this image/);
  for (const event of ['reserve', 'hold', 'provider', 'store']) assert.equal(state.events.includes(event), false);
});
for (const kind of ['upscale', 'cutout'] as const) test(`${kind} original aspect and centered cutout permit unsupported 2:1 source`, async () => {
  const state = await editSetup('key'); state.req.data.kind = kind;
  state.req.data.params = kind === 'upscale' ? { imageSize: '2K' } : { imageSize: '1K', prompt: 'cup', alignment: 'centered' };
  state.req.data.source.base64Data = (await png(1024, 512)).toString('base64');
  state.deps.generate = async () => { state.events.push('provider'); return { output_image: { mime_type: 'image/png', data: (await png(kind === 'upscale' ? 2048 : 1344, kind === 'upscale' ? 1024 : 756)).toString('base64') } }; };
  await runCreativeAction(state.req, 'key', state.deps); assert.ok(state.events.includes('provider'));
});
test('ambiguous provider-marker acknowledgement conservatively settles and refunds through lost settlement acknowledgement and takeover', async () => {
  const { deps, req, events, deliveries, settled, balance } = await fundedSetup();
  const write = deps.write, read = deps.read, record = deps.recordSpendWithRetry;
  let loseRead = false, lost = false, loseSettlement = true;
  deps.write = async (...args) => {
    await write(...args);
    if (!lost && args[2].providerStarted && args[2].cost === null) { lost = true; loseRead = true; throw Error('ambiguous marker ack'); }
  };
  deps.read = async (...args) => { if (loseRead) { loseRead = false; throw Error('read unavailable'); } return read(...args); };
  deps.recordSpendWithRetry = async (...args) => { await record(...args); if (loseSettlement) { loseSettlement = false; throw Error('lost settlement ack'); } return true; };
  await assert.rejects(runCreativeAction(req, 'credits', deps));
  assert.equal(balance.value, 20000); assert.equal(events.includes('provider'), false); assert.equal(events.includes('unhold'), false);
  const old = deliveries.get(`caller:${req.data.idempotencyKey}`);
  assert.equal(old.providerStarted, true); assert.equal(settled.get(old.hold), old.ceiling);
  deps.now = () => old.leaseExpiresAt + 1;
  await Promise.allSettled([runCreativeAction(req, 'credits', deps), runCreativeAction(req, 'credits', deps)]);
  await runCreativeAction(req, 'credits', deps);
  assert.equal(balance.value, 12000); assert.equal(settled.size, 2); assert.equal(settled.get(old.hold), old.ceiling);
  assert.equal(events.filter(e => e === 'provider').length, 1); assert.equal(events.includes('unhold'), false);
});

test('native parser accepts all 14 ratios at both tiers for unmasked edit, cutout and credit/Gemini BYOK split', async () => {
  const { NB3_NATIVE_DIMENSIONS } = await import('./geminiImageCapabilities');
  for (const tiers of Object.values(NB3_NATIVE_DIMENSIONS)) for (const tier of ['1K', '2K'] as const) {
    const [width, height] = tiers[tier];
    const data = (await png(width, height)).toString('base64');
    const creditLayers = await normalizeOpenRouterLayers(await nativeLayers(3, 'png', width, height), 3, width, height, tier);
    assert.equal(creditLayers[0].width, width); assert.equal(creditLayers[0].height, height);
    for (const kind of ['edit_object', 'cutout', 'split_layers'] as const) {
      const request = await input(); request.kind = kind; request.params.imageSize = tier;
      const content = Array.from({ length: kind === 'split_layers' ? 3 : 1 }, () => ({ type: 'image', mime_type: 'image/png', data }));
      const outputs = await parseCreativeOutputs({ steps: [{ type: 'model_output', content }] }, request, width, height);
      assert.equal(outputs[0].width, width); assert.equal(outputs[0].height, height);
    }
  }
});
for (const kind of ['edit_object', 'cutout', 'split_layers'] as const) test(`${kind} parser rejects tiny, lower-tier and over-tier native output`, async () => {
  const request = await input(); request.kind = kind;
  for (const [tier, edge] of [['2K', 16], ['2K', 1024], ['1K', 16], ['1K', 2048]] as const) {
    request.params.imageSize = tier;
    const data = (await png(edge, edge)).toString('base64');
    await assert.rejects(parseCreativeOutputs({ steps: [{ type: 'model_output', content: Array.from({ length: kind === 'split_layers' ? 3 : 1 }, () => ({ type: 'image', mime_type: 'image/png', data })) }] }, request, 1024, 1024));
  }
});
test('binary-mask parser rejects every output that differs from the prepared base', async () => {
  const request = await input(); request.kind = 'edit_object'; request.params.mask = request.source;
  for (const [width, height] of [[16, 10], [1344, 756]]) await assert.rejects(parseCreativeOutputs({ output_image: { mime_type: 'image/png', data: (await png(width, height)).toString('base64') } }, request, 16, 9));
});
