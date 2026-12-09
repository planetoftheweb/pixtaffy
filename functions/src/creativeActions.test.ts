import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { HttpsError } from 'firebase-functions/v2/https';
import {
  buildNb3Interaction, parseLayerOutputs, validateCreativeRequest, storeCreativeOutputs,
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
  assert.equal((credits.secretEnvironmentVariables || []).length, 0);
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
