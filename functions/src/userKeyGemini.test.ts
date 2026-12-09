import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { encryptKey, generateWithUserKey, resolveUserApiKey } from './userApiKeys';
import { generateNanoBanana3Image, generateTransparentGeminiImage, CREATIVE_HTTP_OPTIONS, nearestGeminiAspectRatio, GEMINI_EXTENDED_ASPECT_RATIOS } from './geminiImageCapabilities';

const dummyKey = 'synthetic-provider-credential';
const dummyPrompt = 'synthetic confidential illustration';
const image = 'aW1hZ2U=';
const auth = { uid: 'synthetic-owner', token: { firebase: { sign_in_provider: 'password' } } };
function setup(t: TestContext, slot = 'gemini', present = true) {
  const secret = 'synthetic-encryption-value';
  const previous = process.env.USER_API_KEYS_ENCRYPTION_KEY;
  process.env.USER_API_KEYS_ENCRYPTION_KEY = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.USER_API_KEYS_ENCRYPTION_KEY;
    else process.env.USER_API_KEYS_ENCRYPTION_KEY = previous;
  });
  const record = encryptKey(dummyKey, secret, `${auth.uid}:${slot}`);
  const flags = require('./featureFlags');
  t.mock.method(flags, 'userKeysMode', async () => true);
  t.mock.method(flags, 'serverSideUserKeysEnabled', async () => false);
  t.mock.method(flags, 'namedFlagEnabled', async () => false);
  t.mock.method(require('firebase-admin/firestore'), 'getFirestore', () => ({
    doc: (path: string) => {
      assert.ok([`userApiKeys/${auth.uid}`, `users/${auth.uid}`].includes(path));
      return { get: async () => ({ data: () => path.startsWith('userApiKeys/') ? { keys: present ? { [slot]: record } : {} } : {} }) };
    },
  }));
  const logs: unknown[] = [];
  t.mock.method(require('firebase-functions/logger'), 'warn', (...args: unknown[]) => logs.push(args));
  t.mock.method(console, 'warn', () => {});
  const calls: { url: string; headers: Headers; body: any }[] = [];
  const mockFetch = (handler: (call: typeof calls[number]) => Response) => {
    t.mock.method(globalThis, 'fetch', async (url: any, init: any) => {
      const request = url instanceof Request ? url : new Request(url, init);
      const call = { url: request.url, headers: request.headers, body: request.method === 'GET' ? undefined : JSON.parse(await request.text()) };
      calls.push(call);
      return handler(call);
    });
  };
  const run = (payload: Record<string, unknown> = {}) => generateWithUserKey.run({ auth,
    data: { model: 'gemini-nano-banana-3', background: 'transparent', prompt: dummyPrompt, config: { aspectRatio: '7:5' }, ...payload },
  } as any);
  return { logs, calls, mockFetch, run };
}
function failure(status: number, providerCode: string) {
  return new Response(JSON.stringify({ error: { status: providerCode, message: `Request rejected. ${dummyKey} ${dummyPrompt}`,
    details: [{ reason: providerCode }] } }), { status, headers: { 'Content-Type': 'application/json' } });
}
function assertSafe(error: any, logs: unknown[], status: number | undefined, code: string, providerCode?: string, provider = 'gemini') {
  assert.equal(error.code, code);
  assert.deepEqual(error.details, { provider, ...(status === undefined ? {} : { providerStatus: status }), ...(providerCode ? { providerCode } : {}) });
  for (const value of [error.message, JSON.stringify(error.details), JSON.stringify(logs)]) {
    assert.ok(!value.includes(dummyKey), 'No synthetic credential leak');
    assert.ok(!value.includes(dummyPrompt), 'No synthetic prompt leak');
    assert.ok(!value.includes('Authorization'), 'No header leak');
  }
  assert.equal(logs.length, 1);
  assert.equal((logs[0] as any)[1].providerStatus, status);
  return true;
}

test('direct legacy helper leaves request transport unset while server explicitly supplies bounded no-retry transport', async t => {
  const create = t.mock.fn(async (_wire: any, options: any) => {
    return { outputs: [{ type: 'image', data: image, mime_type: 'image/png' }] };
  });
  const ai = { interactions: { create } };
  const input = { model: 'gemini-nano-banana-3', parts: [{ text: dummyPrompt }], aspectRatio: '1:1', background: 'transparent' as const };
  await generateTransparentGeminiImage(ai, input);
  assert.equal(create.mock.calls[0].arguments[1], undefined);
  await generateNanoBanana3Image(ai, input);
  assert.deepEqual(create.mock.calls[1].arguments[1], {
    headers: CREATIVE_HTTP_OPTIONS.headers, timeout: 480000, maxRetries: 0,
  });
});

test('direct legacy helper real SDK retains two default retries while server Interactions does not retry 503', async t => {
  const mock = setup(t);
  mock.mockFetch(() => mock.calls.length < 3 ? failure(503, 'UNAVAILABLE')
    : Response.json({ outputs: [{ type: 'image', data: image, mime_type: 'image/png' }] }));
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey: dummyKey, httpOptions: { apiVersion: 'v1beta' } });
  const response = await generateTransparentGeminiImage(ai, {
    model: 'gemini-nano-banana-3', parts: [{ text: dummyPrompt }], aspectRatio: '1:1',
  });
  assert.equal(response.candidates[0].content.parts[0].inlineData.data, image);
  assert.equal(mock.calls.length, 3, 'Legacy helper retains both SDK retries');
  mock.calls.length = 0;
  await assert.rejects(() => mock.run(), error => assertSafe(error, mock.logs, 503, 'unavailable', 'UNAVAILABLE'));
  assert.equal(mock.calls.length, 1, 'Server helper never retries the Interactions request');
});

test('direct legacy helper real SDK retains its default 60-second request timeout', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const request = url instanceof Request ? url : new Request(url, init);
    t.mock.timers.tick(59999);
    assert.equal(request.signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(request.signal.aborted, true, 'SDK default timeout is preserved');
    return Response.json({ outputs: [{ type: 'image', data: image, mime_type: 'image/png' }] });
  });
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey: dummyKey, httpOptions: { apiVersion: 'v1beta' } });
  await generateTransparentGeminiImage(ai, { model: 'gemini-nano-banana-3', parts: [{ text: dummyPrompt }], aspectRatio: '1:1' });
});

test('user-key SDK Interactions uses v1beta, revision, explicit background and nearest supported ratio', async t => {
  const mock = setup(t);
  mock.mockFetch(call => {
    assert.match(call.url, /\/v1beta\/interactions$/);
    assert.equal(call.headers.get('api-revision'), '2026-05-20');
    assert.ok(call.headers.get('x-goog-api-key') === dummyKey, 'Uses saved synthetic Gemini key');
    assert.equal(call.body.response_format.background, 'transparent');
    assert.equal(call.body.response_format.aspect_ratio, nearestGeminiAspectRatio('7:5'));
    assert.ok(GEMINI_EXTENDED_ASPECT_RATIOS.includes(call.body.response_format.aspect_ratio));
    return Response.json({ outputs: [{ type: 'image', data: image, mime_type: 'image/png' }] });
  });
  assert.equal((await mock.run()).base64Data, image);
  assert.equal(mock.calls.length, 1);
});

for (const background of ['auto', 'opaque', 'transparent']) {
  test(`callable rejects non-string and malformed aspect ratios before ${background} provider requests`, async t => {
    const mock = setup(t);
    t.mock.method(require('firebase-admin/firestore'), 'getFirestore', () => { throw new Error('Invalid ratio must not reach key lookup'); });
    mock.mockFetch(() => { throw new Error('Invalid ratio must not reach a provider'); });
    for (const aspectRatio of [16, {}, ['16:9'], false, 0, ' ', 'wide', '1:2:3', '16xx9', '16//9', '0:1', '1:0', '-1:2', '1:Infinity', `${'9'.repeat(400)}:1`]) {
      await assert.rejects(() => mock.run({ background, config: { aspectRatio } }), (error: any) => {
        assert.equal(error.code, 'invalid-argument');
        assert.equal(error.message, 'Use a valid positive width:height aspect ratio.');
        assert.equal(error.details, undefined);
        return true;
      });
    }
    assert.equal(mock.calls.length, 0);
    assert.equal(mock.logs.length, 0, 'Local validation never logs untrusted ratio values');
  });
  for (const aspectRatio of ['7:5', '3:1', '1.5:1', undefined, null, '']) {
    test(`callable preserves nearest mapping for ${JSON.stringify(aspectRatio) ?? 'undefined'} ratio with ${background} background`, async t => {
      const mock = setup(t);
      mock.mockFetch(call => {
        const expected = nearestGeminiAspectRatio(aspectRatio || '1:1');
        if (background === 'auto') {
          assert.equal(call.body.generationConfig.imageConfig.aspectRatio, expected);
          return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
        }
        assert.equal(call.body.response_format.aspect_ratio, expected);
        return Response.json({ outputs: [{ type: 'image', data: image, mime_type: 'image/png' }] });
      });
      assert.equal((await mock.run({ background, config: { aspectRatio } })).base64Data, image);
      assert.equal(mock.calls.length, 1);
    });
  }
}

for (const aspectRatio of ['16x9', '16/9', '16_9', '16X9', '16×9', ' 16 : 9 ', '16:9\n', ' 16 x 9 ', '16 \t/\t 9', '16 _ 9', '16 × 9']) {
  for (const [model, slot, background] of [
    ['gemini-nano-banana-3', 'gemini', 'auto'],
    ['gemini-nano-banana-3', 'gemini', 'opaque'],
    ['gemini-nano-banana-3', 'gemini', 'transparent'],
  ]) {
    test(`callable normalizes legacy ratio ${JSON.stringify(aspectRatio)} for ${model} ${background}`, async t => {
      const mock = setup(t, slot);
      mock.mockFetch(call => {
        if (background === 'auto') {
          assert.equal(call.body.generationConfig.imageConfig.aspectRatio, '16:9');
          return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
        }
        assert.equal(call.body.response_format.aspect_ratio, '16:9');
        assert.ok(GEMINI_EXTENDED_ASPECT_RATIOS.includes(call.body.response_format.aspect_ratio));
        assert.equal(call.body.response_format.background, background);
        return Response.json({ outputs: [{ type: 'image', data: image, mime_type: 'image/png' }] });
      });
      const result = await mock.run({ model, background, config: { aspectRatio } });
      assert.equal(result.base64Data, image);
      assert.equal(mock.calls.length, 1);
    });
  }
}

for (const model of ['gemini-nano-banana-3']) {
  test(`callable rejects invalid ratio types and malformed dimensions before key lookup for ${model}`, async t => {
    const mock = setup(t);
    t.mock.method(require('firebase-admin/firestore'), 'getFirestore', () => { throw new Error('Invalid ratio must not reach key lookup'); });
    mock.mockFetch(() => { throw new Error('Invalid ratio must not reach a provider'); });
    for (const aspectRatio of [16, {}, ['16:9'], false, ' ', '4:3 2', '1 6:9', '1\t6x9', '16/9\n2', '1 .5:1', '1. 5:1', '1_6:9', '16xx9', '0:1']) {
      await assert.rejects(() => mock.run({ model, background: 'auto', config: { aspectRatio } }), (error: any) => {
        assert.equal(error.code, 'invalid-argument');
        assert.equal(error.message, 'Use a valid positive width:height aspect ratio.');
        assert.equal(error.details, undefined);
        return true;
      });
    }
    assert.equal(mock.calls.length, 0);
    assert.equal(mock.logs.length, 0);
  });
}

for (const model of ['openai', 'openai-2.5', 'openai-2.6', 'openai-mini', 'gemini-svg']) {
  for (const aspectRatio of ['A4', 'Letter', 'Extra Wide', 'poster_custom', 'custom:poster', 'Poster (print)!', 16, {}, ['16:9'], false, ' ', '16xx9', '0:1']) {
    test(`callable preserves legacy ratio input ${JSON.stringify(aspectRatio)} for ${model}`, async t => {
      const isSvg = model === 'gemini-svg';
      const mock = setup(t, isSvg ? 'gemini' : 'openai');
      const svgCode = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
      mock.mockFetch(call => {
        if (isSvg) {
          assert.match(call.url, /gemini-flash-latest:generateContent$/);
          assert.equal(call.body.generationConfig?.imageConfig, undefined);
          return Response.json({ candidates: [{ content: { parts: [{ text: svgCode }] } }] });
        }
        assert.equal(call.body.size, Array.isArray(aspectRatio) ? (model.startsWith('openai-2.') ? '2048x1152' : '1536x1024')
          : aspectRatio === '0:1' ? '1024x1536' : '1024x1024');
        return Response.json({ data: [{ b64_json: image }] });
      });
      const result = await mock.run({ model, background: 'auto', config: { aspectRatio } });
      assert.equal(result.base64Data, isSvg ? Buffer.from(svgCode).toString('base64') : image);
      assert.equal(mock.calls.length, 1);
    });
  }
}

for (const [model, slot] of [
  ['gemini', 'gemini'], ['gemini-nano-banana-2.1', 'gemini'],
  ['openai-2.5', 'openai'], ['openrouter:google/gemini-nano-banana-3', 'openrouter'],
]) {
  for (const aspectRatio of ['16x9', '16/9', '16_9', '16X9', '16×9', ' 16 : 9 ', '7:5', 'custom:poster']) {
    test(`unrelated provider ${model} preserves prior ratio handling for ${JSON.stringify(aspectRatio)}`, async t => {
      const mock = setup(t, slot);
      mock.mockFetch(call => {
        if (slot === 'openai') {
          assert.equal(call.body.size, aspectRatio === ' 16 : 9 ' || aspectRatio === '7:5' ? '1536x1024' : '1024x1024');
          return Response.json({ data: [{ b64_json: image }] });
        }
        if (slot === 'openrouter') {
          assert.equal(call.body.aspect_ratio, aspectRatio.replace(/_/g, ':').replace(/\s+/g, ''));
          return Response.json({ data: [{ b64_json: 'a'.repeat(100) }] });
        }
        assert.equal(call.body.generationConfig.imageConfig.aspectRatio, aspectRatio);
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
      });
      assert.equal((await mock.run({ model, background: 'auto', config: { aspectRatio } })).base64Data,
        slot === 'openrouter' ? 'a'.repeat(100) : image);
      assert.equal(mock.calls.length, 1);
    });
  }
  for (const config of [[], '16:9', 16]) {
    test(`unrelated provider ${model} retains default ratio for legacy config ${JSON.stringify(config)}`, async t => {
      const mock = setup(t, slot);
      mock.mockFetch(call => {
        if (slot === 'openai') {
          assert.equal(call.body.size, '1024x1024');
          return Response.json({ data: [{ b64_json: image }] });
        }
        if (slot === 'openrouter') {
          assert.equal(call.body.aspect_ratio, '1:1');
          return Response.json({ data: [{ b64_json: 'a'.repeat(100) }] });
        }
        assert.equal(call.body.generationConfig.imageConfig.aspectRatio, '1:1');
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
      });
      assert.ok((await mock.run({ model, background: 'auto', config })).base64Data);
      assert.equal(mock.calls.length, 1);
    });
  }
}

test('NB3 callable rejects malformed settings containers before ratio normalization', async t => {
  const mock = setup(t);
  mock.mockFetch(() => { throw new Error('Invalid settings must not reach a provider'); });
  for (const config of [null, [], '16:9', 16]) {
    await assert.rejects(() => mock.run({ config }), { code: 'invalid-argument', message: 'Invalid generation settings.' });
  }
  assert.equal(mock.calls.length, 0);
});

test('opaque Interactions 400 falls back to NB3 generateContent on the same saved key', async t => {
  const mock = setup(t);
  mock.mockFetch(call => {
    assert.ok(call.headers.get('x-goog-api-key') === dummyKey, 'Same synthetic key on both transports');
    if (call.url.endsWith('/interactions')) {
      assert.equal(call.body.response_format.background, 'opaque');
      return failure(400, 'INVALID_ARGUMENT');
    }
    assert.match(call.url, /\/v1beta\/models\/gemini-nano-banana-3:generateContent$/);
    assert.equal(call.body.generationConfig.imageConfig.aspectRatio, nearestGeminiAspectRatio('7:5'));
    assert.equal(call.body.generationConfig.imageConfig.imageSize, '2K');
    assert.ok(call.body.contents[0].parts[0].text.includes(dummyPrompt));
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
  });
  assert.equal((await mock.run({ background: 'opaque', imageSize: '2K' })).base64Data, image);
  assert.equal(mock.calls.length, 2);
});

for (const details of [[{ reason: 'FIELD_NOT_SUPPORTED' }], [{ reason: 'FIELD_NOT_SUPPORTED' }, { reason: 'INVALID_ARGUMENT' }]]) {
  test(`opaque INVALID_ARGUMENT with ${details.length} detail reasons still falls back on the same key`, async t => {
    const mock = setup(t);
    mock.mockFetch(call => {
      assert.ok(call.headers.get('x-goog-api-key') === dummyKey, 'Same synthetic key');
      if (call.url.endsWith('/interactions')) {
        return Response.json({ error: { status: 'INVALID_ARGUMENT', message: 'Unsupported response_format background', details } }, { status: 400 });
      }
      assert.match(call.url, /gemini-nano-banana-3:generateContent$/);
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
    });
    assert.equal((await mock.run({ background: 'opaque' })).base64Data, image);
    assert.equal(mock.calls.length, 2);
  });
}
test('opaque recognized key rejection after an unknown detail prevents fallback', async t => {
  const mock = setup(t);
  mock.mockFetch(() => Response.json({ error: { status: 'INVALID_ARGUMENT',
    details: [{ reason: 'FIELD_NOT_SUPPORTED' }, { reason: 'API_KEY_INVALID' }] } }, { status: 400 }));
  await assert.rejects(() => mock.run({ background: 'opaque' }),
    error => assertSafe(error, mock.logs, 400, 'failed-precondition', 'API_KEY_INVALID'));
  assert.equal(mock.calls.length, 1);
});

for (const message of ['Invalid inlineData image', 'Unsupported background reference image', 'Prompt is too long', undefined]) {
  test(`opaque generic INVALID_ARGUMENT falls back on the same key (${message || 'no message'})`, async t => {
    const mock = setup(t);
    mock.mockFetch(call => {
      assert.ok(call.headers.get('x-goog-api-key') === dummyKey, 'Same synthetic key on both transports');
      if (call.url.endsWith('/interactions')) {
        return Response.json({ error: { status: 'INVALID_ARGUMENT', message } }, { status: 400 });
      }
      assert.match(call.url, /\/models\/gemini-nano-banana-3:generateContent$/);
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
    });
    assert.equal((await mock.run({ background: 'opaque' })).base64Data, image);
    assert.equal(mock.calls.length, 2);
  });
}

test('transparent endpoint 404 explains model and Interactions revision availability without a missing-model diagnosis', async t => {
  const mock = setup(t);
  mock.mockFetch(() => failure(404, 'NOT_FOUND'));
  await assert.rejects(mock.run, (error: any) => {
    assert.match(error.message, /model or image endpoint/);
    assert.match(error.message, /Interactions API revision availability/);
    assert.doesNotMatch(error.message, /could not find the selected model/);
    return assertSafe(error, mock.logs, 404, 'failed-precondition', 'NOT_FOUND');
  });
  assert.equal(mock.calls.length, 1);
});

test('opaque rejection near 479s bounds fallback SDK options by the remaining total budget', async t => {
  let now = 12000;
  t.mock.method(Date, 'now', () => now);
  const rejection = Object.assign(new Error('Schema rejected'), { status: 400,
    error: { status: 'INVALID_ARGUMENT', message: 'Unsupported response_format background' } });
  const generateContent = t.mock.fn(async (request: any) => {
    assert.equal(request.config.httpOptions.timeout, 31000);
    assert.deepEqual(request.config.httpOptions.retryOptions, { attempts: 1 });
    assert.ok(479000 + request.config.httpOptions.timeout < 540000);
    return { candidates: [] };
  });
  const ai = { interactions: { create: async (_wire: any, options: any) => {
    assert.equal(options.timeout, 480000);
    assert.equal(options.maxRetries, 0);
    now += 479000;
    throw rejection;
  } }, models: { generateContent } };
  await generateNanoBanana3Image(ai, { parts: [{ text: dummyPrompt }], aspectRatio: '1:1', background: 'opaque' });
  assert.equal(generateContent.mock.callCount(), 1);
});

for (const elapsed of [510000, 540000, 509500]) {
  test(`opaque exhausted or insufficient budget at ${elapsed}ms preserves mapped error without another provider fetch`, async t => {
    const mock = setup(t);
    let now = 12000;
    t.mock.method(Date, 'now', () => now);
    mock.mockFetch(call => {
      assert.match(call.url, /\/interactions$/);
      now += elapsed;
      return failure(400, 'INVALID_ARGUMENT');
    });
    await assert.rejects(() => mock.run({ background: 'opaque' }),
      error => assertSafe(error, mock.logs, 400, 'invalid-argument', 'INVALID_ARGUMENT'));
    assert.equal(mock.calls.length, 1);
  });
}

test('late opaque fallback real SDK propagates remaining timeout to fetch abort and does not retry 503', async t => {
  const mock = setup(t);
  let now = 12000;
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mock.mockFetch(call => {
    if (call.url.endsWith('/interactions')) {
      now += 479000;
      return failure(400, 'INVALID_ARGUMENT');
    }
    assert.match(call.url, /\/models\/gemini-nano-banana-3:generateContent$/);
    return failure(503, 'UNAVAILABLE');
  });
  const sdkFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const request = url instanceof Request ? url : new Request(url, init);
    if (request.url.includes(':generateContent')) {
      assert.equal(request.signal.aborted, false);
      t.mock.timers.tick(30999);
      assert.equal(request.signal.aborted, false);
      t.mock.timers.tick(1);
      assert.equal(request.signal.aborted, true, 'SDK aborts fallback at the remaining 31-second budget');
    }
    return sdkFetch(url, init);
  });
  await assert.rejects(() => mock.run({ background: 'opaque' }),
    error => assertSafe(error, mock.logs, 503, 'unavailable', 'UNAVAILABLE'));
  assert.equal(mock.calls.length, 2, 'No fallback retry on a retryable provider status');
});

for (const stage of ['opaque Interactions', 'transparent Interactions', 'opaque fallback']) {
  test(`${stage} real SDK timeout without HTTP status maps safely to deadline-exceeded`, async t => {
    const mock = setup(t);
    let now = 12000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fallback = stage === 'opaque fallback';
    mock.mockFetch(() => {
      now += 479000;
      return failure(400, 'INVALID_ARGUMENT');
    });
    const sdkFetch = globalThis.fetch;
    let fetches = 0;
    t.mock.method(globalThis, 'fetch', async (url: any, init: any) => {
      fetches++;
      const request = url instanceof Request ? url : new Request(url, init);
      if (fallback && request.url.endsWith('/interactions')) return sdkFetch(url, init);
      const timeout = fallback ? 31000 : 480000;
      const aborted = new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new DOMException(`${dummyKey} ${dummyPrompt}`, 'AbortError')), { once: true });
      });
      t.mock.timers.tick(timeout - 1);
      assert.equal(request.signal.aborted, false);
      t.mock.timers.tick(1);
      assert.equal(request.signal.aborted, true);
      return aborted;
    });
    await assert.rejects(() => mock.run({ background: stage.startsWith('transparent') ? 'transparent' : 'opaque' }),
      error => assertSafe(error, mock.logs, undefined, 'deadline-exceeded', 'DEADLINE_EXCEEDED'));
    assert.equal(fetches, fallback ? 2 : 1, 'Timeout never starts another generation or retry');
  });
}

test('opaque double 400 reports invalid-argument instead of the previous generic internal', async t => {
  const mock = setup(t);
  mock.mockFetch(() => failure(400, 'INVALID_ARGUMENT'));
  await assert.rejects(() => mock.run({ background: 'opaque', config: { aspectRatio: '16:9' } }),
    error => assertSafe(error, mock.logs, 400, 'invalid-argument', 'INVALID_ARGUMENT'));
  assert.equal(mock.calls.length, 2);
});

test('offline callable replay returns a synthetic 1K PNG after opaque fallback without hosted provider access', async t => {
  const mock = setup(t);
  const sharp = require('sharp');
  const png = await sharp({ create: { width: 1024, height: 1024, channels: 4,
    background: { r: 32, g: 96, b: 128, alpha: 1 } } }).png().toBuffer();
  mock.mockFetch(call => {
    assert.ok(call.headers.get('x-goog-api-key') === dummyKey, 'Same synthetic key');
    if (call.url.endsWith('/interactions')) return failure(400, 'INVALID_ARGUMENT');
    assert.match(call.url, /\/models\/gemini-nano-banana-3:generateContent$/);
    assert.equal(call.body.generationConfig.imageConfig.imageSize, '1K');
    assert.equal(call.body.generationConfig.imageConfig.aspectRatio, '1:1');
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: {
      data: png.toString('base64'), mimeType: 'image/png',
    } }] } }] });
  });
  const result = await mock.run({ background: 'opaque', imageSize: '1K', config: { aspectRatio: '1:1' } });
  assert.equal(result.mimeType, 'image/png');
  const metadata = await sharp(Buffer.from(result.base64Data, 'base64')).metadata();
  assert.equal(metadata.width, 1024);
  assert.equal(metadata.height, 1024);
  assert.equal(mock.calls.length, 2);
});

for (const [status, reason, code] of [
  [400, 'INVALID_ARGUMENT', 'invalid-argument'],
  [400, 'FAILED_PRECONDITION', 'failed-precondition'], [400, 'RESOURCE_EXHAUSTED', 'resource-exhausted'],
  [400, 'PERMISSION_DENIED', 'permission-denied'], [400, 'NOT_FOUND', 'failed-precondition'],
  [400, 'DEADLINE_EXCEEDED', 'deadline-exceeded'], [400, 'UNAVAILABLE', 'unavailable'], [400, 'API_KEY_INVALID', 'failed-precondition'],
  [401, 'API_KEY_INVALID', 'failed-precondition'], [403, 'PERMISSION_DENIED', 'permission-denied'],
  [404, 'NOT_FOUND', 'failed-precondition'], [429, 'RESOURCE_EXHAUSTED', 'resource-exhausted'],
  [408, 'DEADLINE_EXCEEDED', 'deadline-exceeded'], [504, 'DEADLINE_EXCEEDED', 'deadline-exceeded'],
  [500, 'UNAVAILABLE', 'unavailable'], [503, 'UNAVAILABLE', 'unavailable'],
  [400, dummyKey, 'invalid-argument'],
] as const) {
  test(`transparent Gemini ${status} maps safely to ${code} without opaque fallback (${reason === dummyKey ? 'unknown reason' : reason})`, async t => {
    const mock = setup(t);
    mock.mockFetch(() => failure(status, reason));
    await assert.rejects(mock.run, error => assertSafe(error, mock.logs, status, code, reason === dummyKey ? undefined : reason));
    assert.equal(mock.calls.length, 1, 'Transparent never retries as opaque and Interactions retries are disabled');
    if (reason === 'FAILED_PRECONDITION') {
      await assert.rejects(mock.run, (error: any) => {
        assert.match(error.message, /project billing, location eligibility and model access/);
        assert.doesNotMatch(error.message, /different image|prompt/);
        return true;
      });
    }
  });
}
for (const action of ['models', 'generate']) {
  for (const [status, code] of [[400, 'invalid-argument'], [401, 'failed-precondition'], [402, 'resource-exhausted'], [403, 'permission-denied'], [404, 'failed-precondition'], [408, 'deadline-exceeded'], [429, 'resource-exhausted'], [503, 'unavailable']] as const) {
    test(`OpenRouter ${action} HTTP ${status} maps safely to ${code}`, async t => {
      const mock = setup(t, 'openrouter');
      mock.mockFetch(() => failure(status, dummyKey));
      await assert.rejects(() => mock.run({ model: 'openrouter:synthetic/image', action, background: 'auto' }),
        (error: any) => {
          if (status === 402) assert.match(error.message, /OpenRouter balance and billing/);
          if (action === 'models') {
            assert.match(error.message, /model.list/);
            assert.doesNotMatch(error.message, /image|prompt|selected model/);
          }
          if (status === 403 && action === 'generate') {
            assert.match(error.message, /access or content moderation restrictions/);
            assert.match(error.message, /different prompt or image/);
          }
          return assertSafe(error, mock.logs, status, code, undefined, 'openrouter');
        });
    });
  }
}
for (const [model, slot] of [['gemini', 'gemini'], ['gemini-nano-banana-3', 'gemini'], ['gemini-nano-banana-3', 'gemini-nano-banana-3'], ['openai-2.5', 'openai'], ['openrouter:synthetic/image', 'openrouter']]) {
  test(`server resolves ${model} through its ${slot} slot only`, async t => {
    setup(t, slot);
    assert.ok(await resolveUserApiKey(auth.uid, model) === dummyKey, 'Returns matching synthetic key');
    const other = slot.startsWith('gemini') ? 'openai-2.5' : 'gemini';
    assert.equal(await resolveUserApiKey(auth.uid, other), undefined);
  });
  test(`missing ${slot} slot for ${model} fails before provider fetch`, async t => {
    const mock = setup(t, slot, false);
    mock.mockFetch(() => { throw new Error('No network allowed'); });
    assert.equal(await resolveUserApiKey(auth.uid, model), undefined);
    await assert.rejects(() => mock.run({ model, background: 'auto' }), { code: 'failed-precondition' });
    assert.equal(mock.calls.length, 0);
  });
}
test('guest user-key callable rejects unauthenticated before accessing keys or network', async () => {
  await assert.rejects(() => generateWithUserKey.run({ data: {} } as any), { code: 'unauthenticated' });
});

for (const [status, reason, code] of [
  [400, 'API_KEY_INVALID', 'failed-precondition'], [400, 'FAILED_PRECONDITION', 'failed-precondition'],
  [400, 'PERMISSION_DENIED', 'permission-denied'], [400, 'RESOURCE_EXHAUSTED', 'resource-exhausted'],
  [401, 'API_KEY_INVALID', 'failed-precondition'], [403, 'PERMISSION_DENIED', 'permission-denied'],
  [429, 'RESOURCE_EXHAUSTED', 'resource-exhausted'], [500, 'UNAVAILABLE', 'unavailable'],
  [408, 'DEADLINE_EXCEEDED', 'deadline-exceeded'], [504, 'DEADLINE_EXCEEDED', 'deadline-exceeded'],
] as const) {
  test(`opaque Gemini ${status} ${reason} surfaces ${code} without a second generation`, async t => {
    const mock = setup(t);
    mock.mockFetch(() => failure(status, reason));
    await assert.rejects(() => mock.run({ background: 'opaque' }), error => assertSafe(error, mock.logs, status, code, reason));
    assert.equal(mock.calls.length, 1);
  });
}
test('opaque 404 model rejection permits one same-key generateContent fallback', async t => {
  const mock = setup(t);
  mock.mockFetch(call => {
    assert.ok(call.headers.get('x-goog-api-key') === dummyKey, 'Same synthetic key');
    if (call.url.endsWith('/interactions')) return failure(404, 'NOT_FOUND');
    assert.match(call.url, /gemini-nano-banana-3:generateContent$/);
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image, mimeType: 'image/png' } }] } }] });
  });
  assert.equal((await mock.run({ background: 'opaque' })).base64Data, image);
  assert.equal(mock.calls.length, 2);
});
test('opaque does not retry local image limits, missing PNG, or a transport timeout', async t => {
  const parts = [{ text: dummyPrompt }];
  const generateContent = t.mock.fn(async () => { throw new Error('Unexpected second generation'); });
  const create = t.mock.fn(async (_wire: any, options: any) => {
    assert.equal(options.timeout, CREATIVE_HTTP_OPTIONS.timeout);
    assert.equal(options.maxRetries, 0);
    return { outputs: [{ type: 'image', data: image, mime_type: 'image/jpeg' }] };
  });
  const ai = { interactions: { create }, models: { generateContent } };
  const run = (inputParts = parts) => generateNanoBanana3Image(ai, { parts: inputParts, aspectRatio: '1:1', background: 'opaque' });
  await assert.rejects(run(), /Missing PNG/);
  const timeout = new Error('Request timed out');
  create.mock.mockImplementation(async () => { throw timeout; });
  await assert.rejects(run(), error => error === timeout);
  await assert.rejects(run(Array.from({ length: 15 }, () => ({ inlineData: { data: image, mimeType: 'image/png' } }) as any)), /At most 14/);
  assert.equal(create.mock.callCount(), 2, 'Local guard never reaches Interactions');
  assert.equal(generateContent.mock.callCount(), 0);
});
