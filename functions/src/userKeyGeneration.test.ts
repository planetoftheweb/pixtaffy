import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { HttpsError } from 'firebase-functions/v2/https';
import { encryptKey, generateWithUserKey } from './userApiKeys';

const privateKey = 'sk-test-private-provider-key';
const privatePrompt = 'private illustration instructions';
function setup(t: TestContext, response: () => Promise<Response>, options: {
  aspectRatio?: string; inspect?: (form: FormData) => void;
} = {}) {
  const secret = 'unit-test-encryption-secret';
  const previousSecret = process.env.USER_API_KEYS_ENCRYPTION_KEY;
  process.env.USER_API_KEYS_ENCRYPTION_KEY = secret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.USER_API_KEYS_ENCRYPTION_KEY;
    else process.env.USER_API_KEYS_ENCRYPTION_KEY = previousSecret;
  });
  const record = encryptKey(privateKey, secret, 'owner:openai');
  const flags = require('./featureFlags');
  t.mock.method(flags, 'userKeysMode', async () => true);
  t.mock.method(flags, 'serverSideUserKeysEnabled', async () => false);
  t.mock.method(flags, 'namedFlagEnabled', async () => false);
  t.mock.method(require('firebase-admin/firestore'), 'getFirestore', () => ({
    doc: (path: string) => {
      assert.equal(path, 'userApiKeys/owner');
      return { get: async () => ({ data: () => ({ keys: { openai: record } }) }) };
    },
  }));
  const logs: unknown[] = [];
  t.mock.method(require('firebase-functions/logger'), 'warn', (...args: unknown[]) => logs.push(args));
  t.mock.method(globalThis, 'fetch', async (url: unknown, request: any) => {
    assert.equal(url, 'https://api.openai.com/v1/images/edits');
    assert.ok(request.headers.Authorization === `Bearer ${privateKey}`, 'Provider authorization matches dummy key');
    assert.ok(request.body instanceof FormData);
    assert.equal(request.body.get('model'), 'gpt-image-2.6-sunburst');
    assert.equal(request.body.get('quality'), 'high');
    assert.equal(request.body.get('background'), 'opaque');
    assert.equal(request.body.get('size'), options.aspectRatio === '16:9' ? '2048x1152' : '2048x2048');
    options.inspect?.(request.body);
    return response();
  });
  const run = (payload: Record<string, unknown> = {}) => generateWithUserKey.run({
    auth: { uid: 'owner', token: { firebase: { sign_in_provider: 'password' } } },
    data: { model: 'openai-2.6', action: 'refine', prompt: privatePrompt, quality: 'high', background: 'opaque',
      config: { aspectRatio: options.aspectRatio || '1:1', prompt: 'private original generation brief' },
      context: { visualStyles: [{ id: 'unrelated', description: 'private unrelated style catalog' }] },
      image: { base64Data: 'aW1hZ2U=', mimeType: 'image/png' }, ...payload },
  } as any);
  return { run, logs };
}

const fixedMessages: Record<string, string> = {
  "401": "OpenAI rejected your saved API key. Check the OpenAI key in Settings.",
  "403": "OpenAI denied access to this image request. Check your project permissions and model access.",
  "404": "The selected OpenAI image model is unavailable for your project. Check model access or select another model.",
  "insufficient_quota": "Your OpenAI account has no remaining quota. Check your OpenAI billing balance and project budget.",
  "billing_hard_limit_reached": "Your OpenAI billing limit has been reached. Check the limits in your OpenAI dashboard.",
  "rate_limit_exceeded": "OpenAI hit a rate limit. Wait a moment and try again.",
  "content_policy_violation": "OpenAI blocked this image request under its content policy. Adjust the prompt and try again.",
  "invalid_value": "OpenAI rejected the image size setting. Try a different setting or model.",
  "413": "The source image is too large for OpenAI. Try a smaller image.",
  "500": "OpenAI image generation is temporarily unavailable. Wait a moment and try again.",
  "503": "OpenAI image generation is temporarily unavailable. Wait a moment and try again.",
  "504": "OpenAI timed out while processing this image. Try again in a moment."
};

const cases = [
  { status: 401, providerCode: 'invalid_api_key', code: 'failed-precondition', message: /OpenAI.*key/i },
  { status: 403, providerCode: 'permission_denied', code: 'permission-denied', message: /OpenAI.*access/i },
  { status: 404, providerCode: 'model_not_found', code: 'failed-precondition', message: /OpenAI.*model/i },
  { status: 429, providerCode: 'insufficient_quota', code: 'resource-exhausted', message: /OpenAI.*quota/i },
  { status: 400, providerCode: 'billing_hard_limit_reached', code: 'resource-exhausted', message: /OpenAI.*billing/i },
  { status: 429, providerCode: 'rate_limit_exceeded', code: 'resource-exhausted', message: /OpenAI.*rate limit/i },
  { status: 400, providerCode: 'content_policy_violation', code: 'failed-precondition', message: /OpenAI.*blocked/i },
  { status: 400, providerCode: 'invalid_value', param: 'size', code: 'invalid-argument', message: /OpenAI.*size/i },
  { status: 413, code: 'invalid-argument', message: /image.*large/i },
  { status: 500, code: 'unavailable', message: /OpenAI.*temporarily unavailable/i },
  { status: 503, code: 'unavailable', message: /OpenAI.*temporarily unavailable/i },
  { status: 504, code: 'deadline-exceeded', message: /OpenAI.*timed out/i },
] as const;
for (const scenario of cases) {
  test(`saved-key square recompose reports OpenAI ${scenario.status}/${'providerCode' in scenario ? scenario.providerCode : 'server'} safely`, async t => {
    const mocks = setup(t, async () => new Response(JSON.stringify({ error: {
      code: 'providerCode' in scenario ? scenario.providerCode : privateKey,
      param: 'param' in scenario ? scenario.param : privateKey,
      message: `${privateKey} ${privatePrompt}`, headers: { Authorization: privateKey },
    } }), { status: scenario.status, headers: { 'x-request-id': 'req_0123456789abcdef0123456789abcdef' } }));
    await assert.rejects(mocks.run, (error: unknown) => {
      assert.ok(error instanceof HttpsError);
      assert.equal(error.code, scenario.code);
      const messageKey = 'providerCode' in scenario && fixedMessages[scenario.providerCode] ? scenario.providerCode : String(scenario.status);
      assert.ok(error.message === fixedMessages[messageKey], 'Client message is fixed for the provider category');
      assert.ok(!/sk-test-private|private illustration/.test(JSON.stringify(error)), 'Client error excludes private fixtures');
      return true;
    });
    assert.equal(mocks.logs.length, 1);
    const logged = JSON.stringify(mocks.logs);
    assert.ok(logged.includes(`"providerStatus":${scenario.status}`), 'Warning records numeric provider status');
    assert.ok(logged.includes('req_0123456789abcdef0123456789abcdef'), 'Validated request id is retained');
    assert.ok(!/sk-test-private|private illustration|Authorization/.test(logged), 'Warning excludes private fixtures and headers');
  });
}

test('non-JSON provider errors retain their status without exposing the response body', async t => {
  const mocks = setup(t, async () => new Response(privateKey, { status: 502, headers: { 'x-request-id': privateKey } }));
  await assert.rejects(mocks.run, (error: unknown) => {
    assert.ok(error instanceof HttpsError);
    assert.equal(error.code, 'unavailable');
    assert.ok(error.message === 'OpenAI image generation is temporarily unavailable. Wait a moment and try again.', 'Non-JSON response uses a fixed message');
    assert.ok(!JSON.stringify(error).includes(privateKey), 'Client error excludes response body and header');
    return true;
  });
  assert.equal(mocks.logs.length, 1);
  assert.ok(!/sk-test-private/.test(JSON.stringify(mocks.logs)), 'Warning excludes dummy key');
});

test('unknown transport failures do not blame the API key or expose exception contents', async t => {
  const mocks = setup(t, async () => { throw new Error(`${privateKey} ${privatePrompt}`); });
  await assert.rejects(mocks.run, (error: unknown) => {
    assert.ok(error instanceof HttpsError);
    assert.equal(error.code, 'internal');
    assert.ok(error.message === 'PixTaffy could not complete this generation. Try again.', 'Transport message is fixed');
    return true;
  });
  assert.equal(mocks.logs.length, 1);
  assert.ok(!/sk-test-private|private illustration/.test(JSON.stringify(mocks.logs)), 'Warning excludes private fixtures');
});

test('successful saved-key square recompose still returns the provider image', async t => {
  const mocks = setup(t, async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] }), { status: 200 }));
  assert.deepEqual(await mocks.run(), { base64Data: 'aW1hZ2U=', mimeType: 'image/png' });
  assert.equal(mocks.logs.length, 0);
});

test('focused text edits preserve the landscape canvas without replaying the original brief or style catalog', async t => {
  let inspected = false;
  const mocks = setup(t, async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] })), {
    aspectRatio: '16:9',
    inspect: form => {
      const prompt = String(form.get('prompt'));
      assert.match(prompt, /minimal, localized changes/i);
      assert.match(prompt, /preserve.*composition.*framing.*layout/i);
      assert.match(prompt, /Preserve all existing text verbatim/);
      assert.match(prompt, /16:9/);
      assert.match(prompt, /remove the chatgpt reference/);
      assert.doesNotMatch(prompt, /private original generation brief|private unrelated style catalog|Design settings:|Design context:/);
      inspected = true;
    },
  });
  await mocks.run({ prompt: 'remove the chatgpt reference' });
  assert.equal(inspected, true);
});

test('empty refinements are rejected instead of rerunning the original generation brief', async t => {
  let calls = 0;
  const mocks = setup(t, async () => { calls++; return new Response('{}'); });
  for (const prompt of ['', '   ', null, 42]) {
    await assert.rejects(() => mocks.run({ prompt }), { code: 'invalid-argument', message: 'Enter the change you want to make before refining.' });
  }
  assert.equal(calls, 0);
});

test('explicit recomposition keeps its requested target ratio and instructions', async t => {
  let inspected = false;
  const mocks = setup(t, async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] })), {
    inspect: form => {
      const prompt = String(form.get('prompt'));
      assert.match(prompt, /recompose/i);
      assert.match(prompt, /16:9/);
      assert.match(prompt, /1:1/);
      assert.match(prompt, /Preserve the illustration and wording; recompose without padding/);
      inspected = true;
    },
  });
  await mocks.run({ previousAspectRatio: '16:9', prompt: 'Adapt the composition to the square canvas.', options: { forceAspectOnlyEdit: true } });
  assert.equal(inspected, true);
});

test('legacy OpenAI refine normalizes to the current image model', async t => {
  const mocks = setup(t, async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] })));
  await mocks.run({ model: 'openai-2' });
});

test('forceFillCanvas adds guidance without replaying design settings', async t => {
  let inspected = false;
  const mocks = setup(t, async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] })), {
    inspect: form => {
      const prompt = String(form.get('prompt'));
      assert.match(prompt, /Fill the canvas without blank margins, border frames, or padded sidebars/);
      assert.doesNotMatch(prompt, /Design settings:|Design context:/);
      inspected = true;
    },
  });
  await mocks.run({ options: { forceFillCanvas: true } });
  assert.equal(inspected, true);
});

test('raw provider messages, headers, prompts, keys and envelopes cannot reach clients or warnings', async t => {
  const dummyEnvelope = JSON.stringify({ iv: 'dummy-iv', authTag: 'dummy-tag', ciphertext: 'dummy-ciphertext', keyVersion: 1 });
  const tainted = [privateKey, privatePrompt, dummyEnvelope].join(' ');
  const mocks = setup(t, async () => new Response(JSON.stringify({ error: {
    message: tainted, param: tainted, code: tainted, type: tainted,
    headers: { Authorization: `Bearer ${tainted}` },
  } }), { status: 400, headers: { 'x-request-id': tainted } }));
  await assert.rejects(mocks.run, (error: unknown) => {
    assert.ok(error instanceof HttpsError);
    assert.equal(error.code, 'invalid-argument');
    assert.ok(error.message === 'OpenAI rejected this image request. Try a different image, prompt, or generation setting.', 'Unknown provider input uses a fixed message');
    for (const output of [JSON.stringify(error), JSON.stringify(error.details), error.message, JSON.stringify(mocks.logs)]) {
      for (const forbidden of [privateKey, privatePrompt, dummyEnvelope, 'Authorization', 'Bearer']) {
        assert.ok(!output.includes(forbidden), 'Private provider input must never escape the mapper');
      }
    }
    assert.ok(JSON.stringify(error.details) === JSON.stringify({ provider: 'openai', providerStatus: 400 }), 'Client details contain only safe metadata');
    return true;
  });
  assert.equal(mocks.logs.length, 1);
  assert.ok(JSON.stringify(mocks.logs[0]) === JSON.stringify(['User-key generation failed', {
    provider: 'openai', action: 'refine', code: 'invalid-argument', providerStatus: 400,
  }]), 'Warning contains only safe metadata');
});
