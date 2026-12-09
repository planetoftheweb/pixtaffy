import { storeReferenceGeneration } from './generationStorage';
import { assertInputPayloadBudget, validateGenerationReferences } from './paidAi';
import { NANO_BANANA_3_MODEL, normalizeGeminiImageSize, supportsGeminiImageSize, generateNanoBanana3Image } from './geminiImageCapabilities';
import { normalizeLegacyModelId } from './legacyModelNormalizer';
import { enforceRateLimit } from './rateLimit';
import { namedFlagEnabled, serverSideUserKeysEnabled, userKeysMode } from './featureFlags';
import { generateOpenRouterImageCore } from './openRouterProvider';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { defineSecret } from 'firebase-functions/params';
import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { GoogleGenAI } from '@google/genai';
import { warn } from 'firebase-functions/logger';

export const USER_API_KEYS_ENCRYPTION_KEY = defineSecret('USER_API_KEYS_ENCRYPTION_KEY');
export interface EncryptedKey { iv: string; authTag: string; ciphertext: string; keyVersion: number; last4: string }
export function encryptKey(value: string, secret: string, context: string): EncryptedKey {
  if (!secret) throw new Error('USER_API_KEYS_ENCRYPTION_KEY is required');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'), keyVersion: 1, last4: value.slice(-4) };
}
export function decryptKey(record: EncryptedKey, secret: string, context: string): string {
  if (!secret || record.keyVersion !== 1) throw new Error('Invalid encryption configuration');
  const cipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), Buffer.from(record.iv, 'base64'));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(Buffer.from(record.authTag, 'base64'));
  return Buffer.concat([cipher.update(Buffer.from(record.ciphertext, 'base64')), cipher.final()]).toString('utf8');
}
export function legacyKeys(data: Record<string, any>): Record<string, string> {
  const prefs = data.preferences || {};
  const keys: Record<string, string> = {};
  for (const values of [{ gemini: data.geminiApiKey }, data.apiKeys, { gemini: prefs.geminiApiKey }, prefs.apiKeys]) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
    for (const [slot, value] of Object.entries(values)) {
      if (/^[a-z0-9:._/-]{1,160}$/i.test(slot) && !['__proto__', 'constructor', 'prototype'].includes(slot) && typeof value === 'string' && value.trim()) keys[slot] = value.trim();
    }
  }
  return keys;
}
export function keyStatus(keys: Record<string, EncryptedKey>) {
  const slots = ['gemini', 'openai', 'openrouter', 'gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image-preview', 'gemini-3.1-flash-lite-image', 'gemini-svg', ...Object.keys(keys)];
  return Object.fromEntries(slots.map(slot => [slot, { hasKey: !!keys[slot], last4: keys[slot]?.last4 || null }]));
}
export async function ensureUserApiKeysMigrated(uid: string): Promise<Record<string, EncryptedKey>> {
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const userRef = db.doc(`users/${uid}`), keyRef = db.doc(`userApiKeys/${uid}`);
    const [user, store] = await Promise.all([tx.get(userRef), tx.get(keyRef)]);
    const data = user.data() || {};
    const keys: Record<string, EncryptedKey> = store.data()?.keys || {};
    const legacy = legacyKeys(data);
    for (const [slot, value] of Object.entries(legacy)) {
      if (!keys[slot]) keys[slot] = encryptKey(value, USER_API_KEYS_ENCRYPTION_KEY.value(), `${uid}:${slot}`);
    }
    if (Object.keys(legacy).length) tx.set(keyRef, { keys });
    if (user.exists && ('apiKeys' in data || 'geminiApiKey' in data || 'apiKeys' in (data.preferences || {}) || 'geminiApiKey' in (data.preferences || {}))) {
      tx.update(userRef, { apiKeys: FieldValue.delete(), geminiApiKey: FieldValue.delete(), 'preferences.apiKeys': FieldValue.delete(), 'preferences.geminiApiKey': FieldValue.delete(), 'preferences.apiKeyStatus': keyStatus(keys) });
    }
    return keys;
  });
}
export async function resolveUserApiKey(uid: string, model: string): Promise<string | undefined> {
  model = normalizeLegacyModelId(model);
  const keys: Record<string, EncryptedKey> = (await getFirestore().doc(`userApiKeys/${uid}`).get()).data()?.keys || {};
  const provider = model.startsWith('openrouter') ? 'openrouter' : model.startsWith('openai') ? 'openai' : 'gemini';
  const slot = [model, provider, ...(provider === 'gemini' ? ['gemini-nano-banana-2.1', 'gemini-3.1-flash-image-preview', 'gemini-svg', 'gemini-nano-banana-3'] : [])].find(k => keys[k]);
  if (slot) return decryptKey(keys[slot], USER_API_KEYS_ENCRYPTION_KEY.value(), `${uid}:${slot}`);
  const legacy = legacyKeys((await getFirestore().doc(`users/${uid}`).get()).data() || {});
  return [model, provider, ...(provider === 'gemini' ? ['gemini-nano-banana-2.1', 'gemini-3.1-flash-image-preview', 'gemini-svg', 'gemini-nano-banana-3'] : [])].map(k => legacy[k]).find(Boolean);
}
const options = { secrets: [USER_API_KEYS_ENCRYPTION_KEY], timeoutSeconds: 540, memory: '1GiB' as const };
function authenticated(request: CallableRequest): string {
  if (!request.auth || request.auth.token.firebase?.sign_in_provider === 'anonymous') throw new HttpsError('unauthenticated', 'Sign in required.');
  return request.auth.uid;
}
function slotOf(value: unknown): string {
  if (typeof value !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(value) || !/^[a-z0-9:_-][a-z0-9:._/-]{0,159}$/i.test(value)) throw new HttpsError('invalid-argument', 'Invalid key slot.');
  return value;
}
export function requireAppCheck(enforce: boolean, app: unknown): void {
  if (enforce && app === undefined) throw new HttpsError('failed-precondition', 'App Check required.');
}
export async function guard(request: CallableRequest, bucket?: 'userkey-manage' | 'userkey-generate'): Promise<void> {
  const uid = authenticated(request);
  requireAppCheck(await namedFlagEnabled('enforceAppCheckUserKeys', request.auth), request.app);
  if (bucket && await namedFlagEnabled('rateLimitUserKeys', request.auth)) {
    await enforceRateLimit(uid, bucket, bucket === 'userkey-generate' ? { perHour: 20, perDay: 100 } : { perMinute: 30, perDay: 300 });
  }
}
export async function enabled(request: CallableRequest, bucket: 'userkey-manage' | 'userkey-generate' = 'userkey-manage', guarded = false): Promise<string> {
  const uid = authenticated(request);
  if (!guarded) await guard(request, bucket);
  if (!await userKeysMode(request.auth)) throw new HttpsError('failed-precondition', 'server-side keys are not enabled for this account');
  if (await serverSideUserKeysEnabled(request.auth)) await ensureUserApiKeysMigrated(uid);
  return uid;
}
export const getUserApiKeyStatus = onCall(options, async request => {
  const uid = await enabled(request);
  return keyStatus((await getFirestore().doc(`userApiKeys/${uid}`).get()).data()?.keys || {});
});
async function mutate(uid: string, slot?: string, value?: string, clearLegacy = false) {
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const ref = db.doc(`userApiKeys/${uid}`);
    const snap = await tx.get(ref);
    const keys = (snap.data()?.keys || {}) as Record<string, EncryptedKey>;
    if (!slot) Object.keys(keys).forEach(k => delete keys[k]);
    else if (value) keys[slot] = encryptKey(value, USER_API_KEYS_ENCRYPTION_KEY.value(), `${uid}:${slot}`);
    else delete keys[slot];
    tx.set(ref, { keys });
    if (clearLegacy) tx.set(db.doc(`users/${uid}`), { apiKeys: FieldValue.delete(), geminiApiKey: FieldValue.delete(), preferences: { apiKeys: FieldValue.delete(), geminiApiKey: FieldValue.delete() } }, { merge: true });
    tx.set(db.doc(`users/${uid}`), { preferences: { apiKeyStatus: keyStatus(keys) } }, { mergeFields: ['preferences.apiKeyStatus'] });
    return keyStatus(keys);
  });
}
export const setUserApiKey = onCall(options, async request => {
  const uid = await enabled(request), slot = slotOf(request.data?.slot), value = request.data?.key;
  if (typeof value !== 'string' || value.trim().length < 8 || value.length > 512) throw new HttpsError('invalid-argument', 'Invalid API key.');
  return mutate(uid, slot, value.trim());
});
export const deleteUserApiKey = onCall(options, async request => mutate(await enabled(request), slotOf(request.data?.slot)));
export const clearUserApiKeys = onCall(options, async request => {
  const uid = authenticated(request);
  const target = request.data?.uid ?? uid;
  if (typeof target !== 'string' || !target || target.includes('/')) throw new HttpsError('invalid-argument', 'Invalid user.');
  if (target !== uid && request.auth?.token.admin !== true) throw new HttpsError('permission-denied', 'Admin required.');
  await guard(request, 'userkey-manage');
  if (target === uid) await enabled(request, 'userkey-manage', true);
  return mutate(target, undefined, undefined, target !== uid);
});

// Only errors constructed here may carry provider metadata to the client or logs.
// Never copy provider messages: they can echo keys, headers, or private prompts.
class UserKeyProviderError extends HttpsError {}
const GEMINI_PROVIDER_CODES = new Set([
  'API_KEY_INVALID', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'INVALID_ARGUMENT',
  'NOT_FOUND', 'FAILED_PRECONDITION', 'UNAVAILABLE', 'DEADLINE_EXCEEDED',
]);
function providerStatusError(provider: 'gemini' | 'openrouter', error: unknown): UserKeyProviderError | undefined {
  const value = error as { status?: unknown; message?: unknown; error?: any } | null;
  const status = value?.status;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) return undefined;
  // SDK errors may encode Google's error envelope as JSON in message.
  // Extract only whitelisted codes, never provider text or arbitrary fields.
  let body = value?.error?.error || value?.error;
  if (provider === 'gemini' && typeof value?.message === 'string') {
    try { body = JSON.parse(value.message)?.error || body; } catch { /* Non-JSON text is ignored. */ }
  }
  const providerCode = provider === 'gemini'
    ? [(Array.isArray(body?.details) ? body.details.find((detail: any) => GEMINI_PROVIDER_CODES.has(detail?.reason))?.reason : undefined), body?.status]
      .find(code => typeof code === 'string' && GEMINI_PROVIDER_CODES.has(code)) : undefined;
  const name = provider === 'gemini' ? 'Google' : 'OpenRouter';
  let code: HttpsError['code'] = 'invalid-argument';
  let message = `${name} rejected this image request. Try a different image, prompt, or generation setting.`;
  if (status === 401 || (status === 400 && providerCode === 'API_KEY_INVALID')) {
    code = 'failed-precondition';
    message = provider === 'gemini' ? 'Google rejected your saved Gemini key. Check the Gemini key in Settings.'
      : 'OpenRouter rejected your saved API key. Check the OpenRouter key in Settings.';
  } else if (status === 400 && providerCode === 'FAILED_PRECONDITION') {
    code = 'failed-precondition';
    message = 'Google cannot use this Gemini key or project for image generation. Check your project billing, location eligibility and model access.';
  } else if (status === 403 || (status === 400 && providerCode === 'PERMISSION_DENIED')) {
    code = 'permission-denied';
    message = provider === 'openrouter'
      ? 'OpenRouter blocked this image request due to access or content moderation restrictions. Check model access or try a different prompt or image.'
      : `${name} denied access to this image request. Check your project permissions and model access.`;
  } else if (status === 404 || (status === 400 && providerCode === 'NOT_FOUND')) {
    code = 'failed-precondition';
    message = provider === 'gemini'
      ? 'Google could not access the requested model or image endpoint. Check model access and Interactions API revision availability for your Gemini project.'
      : `${name} could not find the selected model. Check model access or select another model.`;
  } else if (provider === 'openrouter' && status === 402) {
    code = 'resource-exhausted';
    message = 'Your OpenRouter account has insufficient credits. Check your OpenRouter balance and billing.';
  } else if (status === 429 || (status === 400 && providerCode === 'RESOURCE_EXHAUSTED')) {
    code = 'resource-exhausted';
    message = `${name} hit a quota or rate limit. Check your provider balance or try again later.`;
  } else if (status === 408 || status === 504 || (status === 400 && providerCode === 'DEADLINE_EXCEEDED')) {
    code = 'deadline-exceeded';
    message = `${name} timed out while processing this image. Try again in a moment.`;
  } else if (status >= 500 || (status === 400 && providerCode === 'UNAVAILABLE')) {
    code = 'unavailable';
    message = `${name} image generation is temporarily unavailable. Wait a moment and try again.`;
  }
  return new UserKeyProviderError(code, message, { provider, providerStatus: status, ...(providerCode ? { providerCode } : {}) });
}
function geminiProviderError(error: unknown): UserKeyProviderError | undefined {
  // SDK transport timeouts have no HTTP response. Normalize only known timeout types.
  const value = error as { status?: unknown; name?: string; constructor?: { name?: string } } | null;
  if (value?.status === undefined && (value?.name === 'AbortError' || value?.name === 'TimeoutError'
    || value?.name === 'APIConnectionTimeoutError' || value?.constructor?.name === 'APIConnectionTimeoutError')) {
    return new UserKeyProviderError('deadline-exceeded', 'Google timed out while processing this image. Try again in a moment.',
      { provider: 'gemini', providerCode: 'DEADLINE_EXCEEDED' });
  }
  return providerStatusError('gemini', error);
}
function openRouterProviderError(error: unknown, action = 'generate'): UserKeyProviderError | undefined {
  const mapped = providerStatusError('openrouter', error);
  if (!mapped || action !== 'models') return mapped;
  const messages: Partial<Record<HttpsError['code'], string>> = {
    'invalid-argument': 'OpenRouter rejected the model-list request. Try loading the model list again.',
    'failed-precondition': 'OpenRouter could not load the model list. Check your saved OpenRouter key and API access in Settings.',
    'permission-denied': 'OpenRouter denied access to the model list. Check your OpenRouter account permissions and API access.',
    'resource-exhausted': 'OpenRouter could not load the model list due to an account or rate limit. Check your OpenRouter balance and billing, or try again later.',
    'deadline-exceeded': 'OpenRouter timed out while loading the model list. Try again in a moment.',
    'unavailable': 'The OpenRouter model list is temporarily unavailable. Wait a moment and try again.',
  };
  return new UserKeyProviderError(mapped.code, messages[mapped.code]!, mapped.details);
}
async function openAIProviderError(response: Response): Promise<UserKeyProviderError> {
  const body = await response.json().catch(() => null) as any;
  const knownCodes = new Set([
    'invalid_api_key', 'permission_denied', 'model_not_found', 'insufficient_quota',
    'billing_hard_limit_reached', 'billing_limit_user_error', 'rate_limit_exceeded',
    'content_policy_violation', 'moderation_blocked', 'invalid_value', 'invalid_request_error',
  ]);
  const providerCode = [body?.error?.code, body?.error?.type]
    .find(value => typeof value === 'string' && knownCodes.has(value));
  const status = response.status;
  let code: HttpsError['code'] = 'internal';
  let message = 'OpenAI could not complete this image request. Try again.';
  if (providerCode === 'insufficient_quota') {
    code = 'resource-exhausted';
    message = 'Your OpenAI account has no remaining quota. Check your OpenAI billing balance and project budget.';
  } else if (providerCode === 'billing_hard_limit_reached' || providerCode === 'billing_limit_user_error') {
    code = 'resource-exhausted';
    message = 'Your OpenAI billing limit has been reached. Check the limits in your OpenAI dashboard.';
  } else if (providerCode === 'content_policy_violation' || providerCode === 'moderation_blocked') {
    code = 'failed-precondition';
    message = 'OpenAI blocked this image request under its content policy. Adjust the prompt and try again.';
  } else if (status === 401 || providerCode === 'invalid_api_key') {
    code = 'failed-precondition';
    message = 'OpenAI rejected your saved API key. Check the OpenAI key in Settings.';
  } else if (status === 403) {
    code = 'permission-denied';
    message = 'OpenAI denied access to this image request. Check your project permissions and model access.';
  } else if (status === 404 || providerCode === 'model_not_found') {
    code = 'failed-precondition';
    message = 'The selected OpenAI image model is unavailable for your project. Check model access or select another model.';
  } else if (status === 429 || providerCode === 'rate_limit_exceeded') {
    code = 'resource-exhausted';
    message = 'OpenAI hit a rate limit. Wait a moment and try again.';
  } else if (status === 408 || status === 504) {
    code = 'deadline-exceeded';
    message = 'OpenAI timed out while processing this image. Try again in a moment.';
  } else if (status >= 500) {
    code = 'unavailable';
    message = 'OpenAI image generation is temporarily unavailable. Wait a moment and try again.';
  } else if (status === 413) {
    code = 'invalid-argument';
    message = 'The source image is too large for OpenAI. Try a smaller image.';
  } else if (status === 400 || status === 422) {
    code = 'invalid-argument';
    const param = body?.error?.param;
    const settings = new Map([
      ['size', 'image size'], ['quality', 'image quality'], ['background', 'background'],
      ['model', 'model'], ['image', 'source image'], ['image[]', 'source image'],
    ]);
    const setting = typeof param === 'string' ? settings.get(param) : undefined;
    message = setting
      ? `OpenAI rejected the ${setting} setting. Try a different setting or model.`
      : 'OpenAI rejected this image request. Try a different image, prompt, or generation setting.';
  }
  const requestId = response.headers.get('x-request-id');
  return new UserKeyProviderError(code, message, {
    provider: 'openai', providerStatus: status,
    ...(providerCode ? { providerCode } : {}),
    ...(requestId && /^req_[a-f0-9]{16,64}$/i.test(requestId) ? { providerRequestId: requestId } : {}),
  });
}

export const generateWithUserKey = onCall(options, async request => {
  const uid = await enabled(request, 'userkey-generate');
  const { model: rawModel = 'gemini', action = 'generate', prompt = '', config = {}, context = {}, image, svg, systemPrompt = '', quality = 'auto', imageSize: rawImageSize, background = 'auto', complexity } = request.data || {};
  const imageSize = normalizeGeminiImageSize(rawImageSize);
  const model = typeof rawModel === 'string' ? normalizeLegacyModelId(rawModel) : rawModel;
  if (typeof model !== 'string' || !(['gemini', 'gemini-svg', 'gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image-preview', 'gemini-3.1-flash-lite-image', 'openai', 'openai-2.6', 'openai-2.6-flare', 'openai-2.5', 'openai-flare', 'openai-mini', 'openrouter'].includes(model) || /^openrouter:[a-z0-9._/-]+$/i.test(model))) {
    throw new HttpsError('invalid-argument', 'Unsupported model.');
  }
  if (!['generate', 'refine', 'style', 'models'].includes(action)) throw new HttpsError('invalid-argument', 'Unsupported operation.');
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new HttpsError('invalid-argument', 'Invalid generation settings.');
  }
  if (config.aspectRatio !== undefined && config.aspectRatio !== null && config.aspectRatio !== '') {
    const ratio = typeof config.aspectRatio === 'string'
      ? config.aspectRatio.trim().replace(/[_xX×/]/g, ':').replace(/\s*:\s*/g, ':')
      : config.aspectRatio;
    const dimensions = typeof ratio === 'string' && /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(ratio)
      ? ratio.split(':').map(Number) : [];
    // Named presets historically use OpenAI's square default and are ignored by SVG.
    const namedPreset = (model.startsWith('openai') || model === 'gemini-svg')
      && typeof config.aspectRatio === 'string' && /^[a-z][a-z0-9 -]*$/i.test(config.aspectRatio.trim());
    if (!namedPreset && (dimensions.length !== 2 || !dimensions.every(value => Number.isFinite(value) && value > 0)
      || !Number.isFinite(dimensions[0] / dimensions[1]) || dimensions[0] / dimensions[1] <= 0)) {
      throw new HttpsError('invalid-argument', 'Use a valid positive width:height aspect ratio.');
    }
    if (!namedPreset) config.aspectRatio = ratio;
  }
  if (action === 'refine' && (typeof prompt !== 'string' || !prompt.trim())) {
    throw new HttpsError('invalid-argument', 'Enter the change you want to make before refining.');
  }
  if (model === `openrouter:google/${NANO_BANANA_3_MODEL}` && action !== 'models' && (background === 'opaque' || background === 'transparent')) {
    throw new HttpsError('failed-precondition', 'Explicit Nano Banana 3 backgrounds need your own Gemini key.');
  }
  const optIn = request.data?.references !== undefined;
  const references = validateGenerationReferences(request.data?.references, model, image ? 1 : 0);
  if (optIn) assertInputPayloadBudget(request.data, [...(image ? [image] : []), ...references]);
  const key = await resolveUserApiKey(uid, model);
  if (!key) throw new HttpsError('failed-precondition', 'Configure a provider key in Settings.');
  try {
    const recompose = request.data?.options?.forceAspectOnlyEdit === true;
    const fullPrompt = action === 'refine' ? [
      systemPrompt ? `General guidance for changed pixels only: ${systemPrompt}` : '',
      'Edit the input image with minimal, localized changes. The supplied image is the source of truth.',
      'Preserve composition, framing, subjects, poses, facial identity, layout, logos, lighting, typography, and illustration style unless the user explicitly asks to change them.',
      'Preserve all existing text verbatim except the specific text the user asks to remove or replace.',
      recompose
        ? `Recompose only the canvas aspect ratio from ${request.data?.previousAspectRatio || 'the source ratio'} to ${config.aspectRatio}. Preserve the illustration and wording; recompose without padding.`
        : `Keep the canvas at ${config.aspectRatio || 'the source aspect ratio'}. Do not resize, recompose, redraw, or restyle unrelated areas. Apply only the requested change.`,
      request.data?.options?.forceFillCanvas ? 'Fill the canvas without blank margins, border frames, or padded sidebars.' : '',
      `User request: ${prompt.trim()}`,
    ].filter(Boolean).join('\n\n')
      : `\n${request.data?.options?.forceAspectOnlyEdit ? 'Change only the canvas aspect ratio. Preserve the illustration and recompose without padding.' : ''}\n${systemPrompt}\n${prompt || config.prompt || ''}\nDesign settings: ${JSON.stringify(config)}\nDesign context: ${JSON.stringify(context)}${action === 'style' ? '\nUse the attached image as a style reference for a new composition.' : ''}`;
    let actualModelId = model;
    let base64Data: string | undefined, mimeType = 'image/png';
    if (model.startsWith('openrouter')) {
      if (action === 'models') {
        const response = await fetch('https://openrouter.ai/api/v1/models', { headers: { Authorization: `Bearer ${key}` } });
        if (!response.ok) throw openRouterProviderError({ status: response.status }, 'models');
        const body = await response.json() as any;
        return (body.data || []).map((m: any) => ({ slug: m.id, name: m.name }));
      }
      const result = await generateOpenRouterImageCore({ apiKey: key, modelSlug: model.replace(/^openrouter:/, ''), prompt: fullPrompt, ...(optIn && (image || references.length) ? { inputReferences: [...(image ? [`data:${image.mimeType};base64,${image.base64Data}`] : []), ...references.map(ref => `data:${ref.mimeType};base64,${ref.base64Data}`)] } : {}), aspectRatio: config.aspectRatio, ...(model === `openrouter:google/${NANO_BANANA_3_MODEL}` ? { imageSize, background } : {}), title: 'PixTaffy' });
      if (result.outputError) throw new Error('Image provider returned an unusable image.');
      base64Data = result.base64Data; mimeType = result.mimeType;
    } else if (model.startsWith('openai')) {
      const apiModel = ({ 'openai-2.6': 'gpt-image-2.6-sunburst', 'openai-2.6-flare': 'gpt-image-2.6-flare', 'openai-2.5': 'gpt-image-2.5-sunburst', 'openai-flare': 'gpt-image-2.5-flare', 'openai-mini': 'gpt-image-1-mini' } as Record<string, string>)[model] || 'gpt-image-1.5';
      const ratio = String(config.aspectRatio || '1:1').split(':').map(Number);
      const wideSizes: Record<string, string> = { '1:1': '2048x2048', '16:9': '2048x1152', '9:16': '1152x2048', '3:1': '2304x768', '1:3': '768x2304' };
      const safeQuality = !apiModel.startsWith('gpt-image-2.6-') && ['xhigh', 'max'].includes(quality) ? 'high' : quality;
      const validComplexity = apiModel.startsWith('gpt-image-2.6-') && ['low', 'medium', 'high'].includes(complexity);
      const size = (apiModel.startsWith('gpt-image-2.') && wideSizes[config.aspectRatio]) || (ratio[0] > ratio[1] ? '1536x1024' : ratio[0] < ratio[1] ? '1024x1536' : '1024x1024');
      let body: BodyInit, headers: Record<string, string> = { Authorization: `Bearer ${key}` };
      if (image) {
        const form = new FormData();
        form.set('model', apiModel); form.set('prompt', fullPrompt); form.set('size', size); form.set('quality', safeQuality); form.set('background', background);
        if (validComplexity) form.set('complexity', complexity);
        form.set('image', new Blob([new Uint8Array(Buffer.from(image.base64Data, 'base64'))], { type: image.mimeType }), 'source.png');
        body = form;
      } else {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({ model: apiModel, prompt: fullPrompt, size, quality: safeQuality, background, ...(validComplexity ? { complexity } : {}) });
      }
      const response = await fetch(`https://api.openai.com/v1/images/${image ? 'edits' : 'generations'}`, { method: 'POST', headers, body });
      if (!response.ok) throw await openAIProviderError(response);
      base64Data = ((await response.json()) as any).data?.[0]?.b64_json;
    } else {
      const isSvg = model === 'gemini-svg';
      const parts: any[] = [{ text: isSvg ? `${fullPrompt}\n${svg || ''}\nReturn only a complete SVG document, without scripts or external resources.` : fullPrompt }];
      if (image?.base64Data) parts.push({ inlineData: { data: image.base64Data, mimeType: image.mimeType } });
      for (const reference of references) parts.push({ inlineData: { data: reference.base64Data, mimeType: reference.mimeType } });
      const ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
      const nb3Result = model === 'gemini-nano-banana-3'
        ? optIn && background === 'auto'
          ? { modelId: NANO_BANANA_3_MODEL, response: await ai.models.generateContent({ model: NANO_BANANA_3_MODEL, contents: [{ role: 'user', parts }], config: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: config.aspectRatio || '1:1', imageSize } } }) }
          : await generateNanoBanana3Image(ai, { parts, aspectRatio: config.aspectRatio || '1:1', imageSize, background }) : undefined;
      if (nb3Result) actualModelId = nb3Result.modelId;
      const response = nb3Result
        ? nb3Result.response
        : await ai.models.generateContent({ model: isSvg ? 'gemini-flash-latest' : model === 'gemini' ? 'gemini-3-pro-image' : model === 'gemini-3.1-flash-image-preview' ? 'gemini-3.1-flash-image' : model, contents: [{ role: 'user', parts }], config: isSvg ? {} : { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: config.aspectRatio || '1:1', ...(supportsGeminiImageSize(model) ? { imageSize } : {}) } } });
      if (isSvg) {
        const svgCode = response.text?.match(/<svg[\s\S]*<\/svg>/)?.[0];
        if (!svgCode) throw new Error('Missing SVG');
        return { svgCode, base64Data: Buffer.from(svgCode).toString('base64'), mimeType: 'image/svg+xml' };
      }
      const result = response.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData)?.inlineData;
      base64Data = result?.data; mimeType = result?.mimeType || mimeType;
    }
    if (!base64Data) throw new Error('Missing image');
    if (optIn && [NANO_BANANA_3_MODEL, `openrouter:google/${NANO_BANANA_3_MODEL}`].includes(model)) {
      return { ...await storeReferenceGeneration(uid, base64Data, mimeType), modelId: actualModelId };
    }
    return { base64Data, mimeType, ...(model === 'gemini-nano-banana-3' ? { modelId: actualModelId } : {}) };
  } catch (error) {
    const mappedError = error instanceof UserKeyProviderError ? error
      : model.startsWith('openrouter') ? openRouterProviderError(error)
        : !model.startsWith('openai') ? geminiProviderError(error) : undefined;
    const safeError = mappedError
      || new HttpsError('internal', 'PixTaffy could not complete this generation. Try again.');
    warn('User-key generation failed', {
      provider: model.startsWith('openai') ? 'openai' : model.startsWith('openrouter') ? 'openrouter' : 'gemini',
      action, code: safeError.code,
      ...(mappedError ? mappedError.details as Record<string, unknown> : {}),
    });
    throw safeError;
  }
});

// Admin tables cannot use client collection queries while legacy profiles exist.
export const listUserKeyProfiles = onCall(options, async request => {
  authenticated(request);
  if (request.auth?.token.admin !== true) throw new HttpsError('permission-denied', 'Admin required.');
  const uid = request.data?.uid;
  if (uid !== undefined && (typeof uid !== 'string' || !uid || uid.includes('/'))) throw new HttpsError('invalid-argument', 'Invalid user.');
  const cursor = request.data?.cursor;
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.includes('/'))) throw new HttpsError('invalid-argument', 'Invalid cursor.');
  await guard(request);
  const db = getFirestore();
  if (request.data?.countOnly) return { count: (await db.collection('users').count().get()).data().count };
  let query = db.collection('users').orderBy('__name__').limit(100);
  if (cursor) query = query.startAfter(cursor);
  const docs = uid ? [await db.doc(`users/${uid}`).get()] : (await query.get()).docs;
  const rows = await Promise.all(docs.filter(doc => doc.exists).map(async doc => {
    const stored = (await db.doc(`userApiKeys/${doc.id}`).get()).data()?.keys || {};
    const status = keyStatus(stored);
    for (const [slot, value] of Object.entries(legacyKeys(doc.data() || {}))) {
      if (!status[slot]?.hasKey) status[slot] = { hasKey: true, last4: value.slice(-4) };
    }
    const data = doc.data() || {};
    const { apiKeys: _keys, geminiApiKey: _legacy, ...preferences } = data.preferences || {};
    return {
      id: doc.id, name: data.name || '', username: data.username || '', email: data.email || '',
      photoURL: data.photoURL || null, isDisabled: data.isDisabled === true,
      createdAt: data.createdAt?.toMillis?.() ?? data.createdAt ?? null,
      lastSignInAt: data.lastSignInAt?.toMillis?.() ?? data.lastSignInAt ?? null,
      preferences: { ...preferences, apiKeyStatus: status },
    };
  }));
  return { rows, cursor: !uid && docs.length === 100 ? docs[docs.length - 1].id : null };
});
