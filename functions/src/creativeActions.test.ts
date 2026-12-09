import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { HttpsError } from 'firebase-functions/v2/https';
import {
  buildNb3Interaction, parseLayerOutputs, parseCreativeOutputs, validateCreativePixels, validateCreativeRequest, storeCreativeOutputs,
  runCreativeAction, creativeDependencies, safeCreativeError, creativeUsageCost, CREATIVE_HTTP_OPTIONS,
  creativeActionWithCredits, creativeActionWithUserKey, type CreativeActionRequest,
} from './creativeActions';
import { creativePrice } from './pricing';
import { readCreativeDelivery, writeCreativeDelivery, removeCreativeClaim, deleteExpiredPaidDeliveries } from './paidDelivery';
import { createHash } from 'node:crypto';
import { generateOpenRouterImageCore, OPENROUTER_NB3_CAPABILITIES } from './openRouterProvider';
import { recordSpend, reserveSpendCapacity } from './paidAi';

const png = async (width = 16, height = 9) => sharp({ create: { width, height, channels: 4, background: { r: 10, g: 30, b: 80, alpha: 0.5 } } }).png().toBuffer();
async function input(): Promise<CreativeActionRequest> {
  return { kind: 'split_layers', route: 'key', idempotencyKey: 'synthetic-job-1234', generationId: 'generation-1', versionId: 'version-1',
    source: { base64Data: (await png()).toString('base64'), mimeType: 'image/png' }, params: { layerCount: 4, imageSize: '1K' } };
}
async function response(count = 4, width = 16, height = 9) {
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
  const data = await response(3); const other = await png(16, 9);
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

test('credit splitting fails before claims, reservation, spend hold or provider calls', async () => {
  const { deps, req, events, deliveries } = await setup(); req.data.route = 'credits';
  deps.read = async () => { throw new Error('Must not read a claim'); };
  await assert.rejects(runCreativeAction(req, 'credits', deps), { code: 'failed-precondition', message: 'Splitting into layers needs your own Gemini key in Settings' });
  assert.deepEqual(events, ['rate', 'model']); assert.equal(deliveries.size, 0);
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
  assert.equal(OPENROUTER_NB3_CAPABILITIES.maxImages, 1); assert.equal(OPENROUTER_NB3_CAPABILITIES.splitLayers, false);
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
  if (problem !== 'insufficient') { assert.ok(events.includes('release')); assert.ok(events.includes('unhold')); }
  deps.generateCredit = generate; deps.store = store; deps.reserveCredits = reserve;
  await runCreativeAction(req, 'credits', deps);
});
test('cutout requires real nonempty alpha and preserves PNG bytes verbatim', async () => {
  const req = await input(); req.kind = 'cutout'; req.params = { imageSize: '1K', prompt: 'cup', alignment: 'canvas' };
  const bytes = await png(); const result = await parseCreativeOutputs({ output_image: { mime_type: 'image/png', data: bytes.toString('base64') } }, req, 16, 9);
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
  const { req, deps } = await editSetup('key');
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
