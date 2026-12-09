import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { defineSecret } from 'firebase-functions/params';
import { getStorage } from 'firebase-admin/storage';
import { GoogleGenAI } from '@google/genai';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { enabled, resolveUserApiKey, USER_API_KEYS_ENCRYPTION_KEY } from './userApiKeys';
import { assertInputPayloadBudget, baseOptions, requireAuth, assertModelEnabled, reserveSpendCapacity, releaseSpendCapacity, recordSpendWithRetry } from './paidAi';
import { enforceRateLimit } from './rateLimit';
import { ensureStarterGrant, reserveCredits, commitReservation, releaseReservation } from './billing';
import { creativePrice } from './pricing';
import { removeCreativeClaim, readCreativeDelivery, writeCreativeDelivery } from './paidDelivery';
import { generateOpenRouterImageCore, generateOpenRouterLayersCore } from './openRouterProvider';
import { assertNb3InputImageCount, NANO_BANANA_3_MODEL, interactionInputFromParts, nearestGeminiAspectRatio, nb3NativeDimensionsMatch, isSupportedSourceAspect, SUPPORTED_SOURCE_ASPECT_MESSAGE } from './geminiImageCapabilities';

export type CreativeActionKind = 'split_layers' | 'edit_object' | 'cutout' | 'upscale' | 'translate';
export type CreativeActionRoute = 'credits' | 'key';
export interface CreativeActionRequest {
  kind: CreativeActionKind; route: CreativeActionRoute; idempotencyKey: string; generationId: string; versionId: string;
  source: { base64Data: string; mimeType: string };
  params: { layerCount?: number; imageSize: '1K' | '2K' | '4K'; prompt?: string; constraints?: string; mask?: { base64Data: string; mimeType: string }; alignment?: 'centered' | 'canvas'; action?: string; target?: string; hex?: string; font?: string; language?: string; glossary?: string[] };
  references?: { base64Data: string; mimeType: string }[];
}
export interface CreativeActionOutput {
  index: number; imageUrl: string; storagePath: string; width: number; height: number; mimeType: 'image/png'; hasAlpha?: boolean;
}
export interface CreativeActionResult {
  kind: CreativeActionKind; modelId: 'gemini-nano-banana-3'; outputs: CreativeActionOutput[];
  milliCreditsCharged?: number; balanceMilliCredits?: number; providerImageCount: number;
}
export const CREATIVE_CLAIM_LEASE_MS = 600_000;
export const CREATIVE_HTTP_OPTIONS = { apiVersion: 'v1beta', timeout: 480000, headers: { 'Api-Revision': '2026-05-20' } };
const OPENROUTER_API_KEY = defineSecret('OPENROUTER_API_KEY');
export const TRANSLATE_LANGUAGES = ['es', 'fr', 'de', 'pt', 'ja', 'zh-Hans', 'en', 'ar', 'bn', 'cs', 'da', 'nl', 'fi', 'el', 'he', 'hi', 'hu', 'id', 'it', 'ko', 'ms', 'no', 'pl', 'ro', 'ru', 'sv', 'th', 'tr', 'uk', 'vi', 'zh-Hant'];
export function buildTranslatePrompt(language: string, glossary: string[]): string {
  return `Translate all visible slide text into ${language}. Preserve the layout, positions, fonts, font sizes, colors, imagery and canvas composition. Fit the translated text into the original text areas. Keep these glossary terms verbatim and untranslated: ${glossary.map(term => JSON.stringify(term)).join(', ') || '(none)'}. Return exactly one full-canvas image.`;
}
const retryError = () => new HttpsError('unavailable', 'The provider did not return valid registered PNG layers. Your credits were returned. Try again.');

export function validateCreativeRequest(data: any, route: CreativeActionRoute): CreativeActionRequest {
  if (!data || !['split_layers', 'edit_object', 'cutout', 'upscale', 'translate'].includes(data.kind) || data.route !== route) throw new HttpsError('invalid-argument', 'Unsupported creative action.');
  for (const id of [data.generationId, data.versionId]) {
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id)) throw new HttpsError('invalid-argument', 'Invalid image identity.');
  }
  if (typeof data.idempotencyKey !== 'string' || !/^[a-z0-9_-]{8,160}$/i.test(data.idempotencyKey)) throw new HttpsError('invalid-argument', 'Invalid request id.');
  if (!data.source || !['image/png', 'image/jpeg', 'image/webp'].includes(data.source.mimeType)
    || typeof data.source.base64Data !== 'string' || !data.source.base64Data.length || data.source.base64Data.length > 7_500_000
    || !/^[a-z0-9+/]*={0,2}$/i.test(data.source.base64Data)) throw new HttpsError('invalid-argument', 'The source image is invalid or too large.');
  try { creativePrice(data.kind, data.params); } catch { throw new HttpsError('invalid-argument', 'Choose 3 to 6 layers at 1K or 2K.'); }
  const clean = (value: unknown, max: number) => {
    if (typeof value !== 'string') throw new HttpsError('invalid-argument', 'Enter an edit description.');
    const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
    if (!text || text.length > max) throw new HttpsError('invalid-argument', 'Invalid edit description length.');
    return text;
  };
  const params: CreativeActionRequest['params'] = { imageSize: data.params.imageSize };
  if (data.kind === 'translate') {
    if (!TRANSLATE_LANGUAGES.includes(data.params.language)) throw new HttpsError('invalid-argument', 'Choose a supported target language.');
    params.language = data.params.language;
    if (data.params.glossary !== undefined && (!Array.isArray(data.params.glossary) || data.params.glossary.length > 30
      || data.params.glossary.some((term: unknown) => typeof term !== 'string') || data.params.glossary.join(',').length > 500)) throw new HttpsError('invalid-argument', 'Use at most 30 glossary terms and 500 characters.');
    params.glossary = (data.params.glossary || []).map((term: string) => term.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()).filter(Boolean);
    params.prompt = buildTranslatePrompt(params.language!, params.glossary!);
    if (data.params.prompt !== undefined) throw new HttpsError('invalid-argument', 'Translation accepts Brand Lock constraints, not a client base prompt.');
    if (data.params.constraints !== undefined) {
      if (typeof data.params.constraints !== 'string' || data.params.constraints.length > 2000) throw new HttpsError('invalid-argument', 'Brand Lock constraints are too long for translation. Use at most 2000 characters.');
      params.constraints = data.params.constraints.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
      if (params.constraints) params.prompt += ' ' + params.constraints;
    }
  }
  if (data.kind === 'split_layers') params.layerCount = data.params.layerCount;
  if (data.kind === 'edit_object' || data.kind === 'cutout') params.prompt = clean(data.params.prompt, 2000);
  if (data.params.hex !== undefined) {
    if (!/^#[0-9A-F]{6}$/.test(data.params.hex)) throw new HttpsError('invalid-argument', 'Choose an uppercase six-digit hex color.');
    params.hex = data.params.hex;
  }
  if (data.params.font !== undefined) params.font = clean(data.params.font, 100);
  if (data.params.target !== undefined) params.target = clean(data.params.target, 300);
  if (data.kind === 'cutout') {
    if (!['centered', 'canvas'].includes(data.params.alignment)) throw new HttpsError('invalid-argument', 'Choose cutout alignment.');
    params.alignment = data.params.alignment;
  }
  const imagePart = (part: any) => {
    if (!part || !['image/png', 'image/jpeg', 'image/webp'].includes(part.mimeType) || typeof part.base64Data !== 'string'
      || !part.base64Data.length || part.base64Data.length > 7_500_000 || !/^[a-z0-9+/]*={0,2}$/i.test(part.base64Data)) throw new HttpsError('invalid-argument', 'Invalid input image.');
    return { base64Data: part.base64Data, mimeType: part.mimeType };
  };
  if (data.params.mask) {
    if (data.kind !== 'edit_object' || data.params.mask.mimeType !== 'image/png') throw new HttpsError('invalid-argument', 'Brush masks must be PNG.');
    params.mask = imagePart(data.params.mask);
  }
  if (data.references !== undefined && !Array.isArray(data.references)) throw new HttpsError('invalid-argument', 'Invalid references.');
  const references = (data.references || []).map(imagePart);
  try { assertNb3InputImageCount(1 + (params.mask ? 1 : 0) + references.length); }
  catch { throw new HttpsError('invalid-argument', 'Nano Banana 3 allows 14 total input images, including the source and mask.'); }
  assertInputPayloadBudget(data, [data.source, ...(params.mask ? [params.mask] : []), ...references]);
  if (references.length && !['edit_object', 'translate'].includes(data.kind)) throw new HttpsError('invalid-argument', 'References are supported for object edits only.');
  // Copy only the contract. Client uid, path and provider fields are never trusted.
  return { kind: data.kind, route, idempotencyKey: data.idempotencyKey, generationId: data.generationId,
    versionId: data.versionId, source: { base64Data: data.source.base64Data, mimeType: data.source.mimeType },
    params, ...(references.length ? { references } : {}) };
}

export function buildNb3Interaction(request: CreativeActionRequest, width: number, height: number): any {
  if (request.kind !== 'split_layers') {
    // https://aistudio.google.com/docs/image-generation#hard-mask-editing
    // https://aistudio.google.com/docs/image-generation#direct-upsampling
    const image = (part: CreativeActionRequest['source'], reference?: string) => ({ type: 'image', mime_type: part.mimeType, data: part.base64Data,
      ...(reference ? { annotations: [{ type: 'image_metadata', reference_type: reference }] } : {}) });
    assertNb3InputImageCount(1 + (request.params.mask ? 1 : 0) + (request.references?.length || 0));
    const input: any[] = [image(request.source, request.params.mask ? 'base_image' : undefined)];
    if (request.params.mask) input.push(image(request.params.mask, 'mask'));
    for (const reference of request.references || []) input.push(image(reference));
    if (request.kind !== 'upscale') input.push({ type: 'text', text: request.params.prompt + (request.kind === 'cutout'
      ? (request.params.alignment === 'canvas' ? ' Keep the subject at its original canvas coordinates and scale.' : ' Center the isolated subject as a standalone cutout.') : '') });
    return { model: NANO_BANANA_3_MODEL, input,
      generation_config: request.kind === 'upscale' ? { image_config: { task: 'upscale' } } : { thinking_level: 'medium' },
      response_format: { type: 'image', mime_type: 'image/png', image_size: request.params.imageSize,
        ...(request.kind === 'upscale' ? {} : { aspect_ratio: nearestGeminiAspectRatio(`${width}:${height}`) }),
        ...(request.kind === 'cutout' ? { background: 'transparent' } : {}) } };
  }
  return {
    model: NANO_BANANA_3_MODEL,
    input: interactionInputFromParts([
      { inlineData: { data: request.source.base64Data, mimeType: request.source.mimeType } },
      { text: `Decompose this image into exactly ${request.params.layerCount} separate full-canvas registered RGBA PNG layers. Keep every element at its EXACT original coordinates and scale. Do not re-center, enlarge or crop. Layer 0, named Background: clean fully inpainted background with all foreground and text removed. Name and separate the main subjects or graphic blocks into the middle layers, and put title lettering and text in the last layer. Each foreground layer must be transparent outside its elements. Stack in bottom-to-top order to reconstruct the original image.` },
    ]),
    generation_config: { thinking_level: 'high' },
    response_format: { type: 'image', mime_type: 'image/png', aspect_ratio: nearestGeminiAspectRatio(`${width}:${height}`), image_size: request.params.imageSize, background: 'auto' },
  };
}

export async function parseLayerOutputs(response: any): Promise<Array<{ bytes: Buffer; width: number; height: number }>> {
  const blocks = (response.steps || []).filter((s: any) => s.type === 'model_output')
    .flatMap((s: any) => s.content || []).filter((b: any) => b.type === 'image');
  if (blocks.length < 3 || blocks.length > 6) throw retryError();
  const layers = [];
  for (const block of blocks) {
    if (block.mime_type !== 'image/png' || typeof block.data !== 'string' || block.data.length > 40_000_000) throw retryError();
    const bytes = Buffer.from(block.data, 'base64');
    try {
      const meta = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
      if (meta.format !== 'png' || !meta.width || !meta.height || !meta.hasAlpha) throw retryError();
      if (layers.length && (meta.width !== layers[0].width || meta.height !== layers[0].height)) throw retryError();
      // Decode too: a truncated PNG header is not a valid layer.
      await sharp(bytes).stats();
      layers.push({ bytes, width: meta.width, height: meta.height });
    } catch { throw retryError(); }
  }
  return layers;
}

export function buildFundedLayersPrompt(request: CreativeActionRequest): string {
  return `Decompose this image into exactly ${request.params.layerCount} separate full-canvas registered layers. Return each layer as its own PNG image in this one response, not a contact sheet. Keep every element at its EXACT original coordinates and scale. Do not re-center, enlarge or crop. Layer 0, named Background: clean fully inpainted background with all foreground and text removed. Separate the main subjects or graphic blocks into the middle layers, and put title lettering and text in the last layer. Each foreground layer must be transparent outside its elements. Stack in bottom-to-top order to reconstruct the original image. Maintain the source full-canvas aspect ratio and proportional registration at the requested output resolution.`;
}

export async function normalizeOpenRouterLayers(images: unknown, count: number, width: number, height: number, imageSize: '1K' | '2K') {
  const aspect = nearestGeminiAspectRatio(`${width}:${height}`);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw retryError();
  if (!Array.isArray(images) || count < 3 || count > 6 || images.length !== count) throw retryError();
  const layers = [];
  let total = 0;
  for (const [index, url] of images.entries()) {
    if (typeof url !== 'string' || url.length > 40_000_000) throw retryError();
    const match = /^data:image\/(png|jpeg|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(url);
    if (!match || match[2].length % 4 !== 0) throw retryError();
    const bytes = Buffer.from(match[2], 'base64');
    total += bytes.length;
    if (total > 90_000_000 || bytes.toString('base64') !== match[2]) throw retryError();
    try {
      const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'warning' });
      const meta = await image.metadata();
      if (meta.format !== match[1].toLowerCase() || meta.pages && meta.pages !== 1
        || !meta.width || !meta.height || !nb3NativeDimensionsMatch(meta.width, meta.height, aspect, imageSize)) throw retryError();
      // Allow pixel rounding across resolution tiers while preserving full-canvas registration.
      if (layers.length && (meta.width !== layers[0].width || meta.height !== layers[0].height)) throw retryError();
      // Inspect native alpha before adding an opaque alpha channel to the background.
      const { data, info } = await image.clone().toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (index > 0) {
        if (!meta.hasAlpha) throw retryError();
        let min = 255, max = 0;
        for (let i = 3; i < data.length; i += 4) { min = Math.min(min, data[i]); max = Math.max(max, data[i]); }
        if (min !== 0 || max === 0) throw retryError();
      }
      layers.push({ bytes: await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer(),
        width: info.width, height: info.height, hasAlpha: true });
    } catch { throw retryError(); }
  }
  return layers;
}

export async function validateCreativePixels(input: CreativeActionRequest) {
  try {
    const source = sharp(Buffer.from(input.source.base64Data, 'base64'), { limitInputPixels: 40_000_000 }).rotate();
    const { info } = await source.clone().raw().toBuffer({ resolveWithObject: true });
    if (Math.max(info.width, info.height) > 2048) throw new Error();
    if (input.kind === 'upscale' && Math.max(info.width, info.height) >= (input.params.imageSize === '2K' ? 2048 : 4096)) throw new Error();
    if (input.params.mask) {
      const mask = sharp(Buffer.from(input.params.mask.base64Data, 'base64'));
      const meta = await mask.metadata();
      const { data, info: mi } = await mask.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (meta.format !== 'png' || mi.width !== info.width || mi.height !== info.height) throw new Error();
      let selected = false;
      for (let i = 0; i < data.length; i += 4) {
        if ((data[i] !== 0 && data[i] !== 255) || data[i] !== data[i + 1] || data[i] !== data[i + 2] || data[i + 3] !== 255) throw new Error();
        selected ||= data[i] === 255;
      }
      if (!selected) throw new Error();
    }
    return { width: info.width, height: info.height };
  } catch { throw new HttpsError('invalid-argument', 'Use a source at most 2048 pixels, below the upscale target, and a matching binary PNG mask with a white selection.'); }
}
export async function parseCreativeOutputs(response: any, request: CreativeActionRequest, width: number, height: number) {
  if (request.kind === 'split_layers') {
    const layers = await parseLayerOutputs(response);
    if (layers.some(layer => !nb3NativeDimensionsMatch(layer.width, layer.height, nearestGeminiAspectRatio(`${width}:${height}`), request.params.imageSize))) throw retryError();
    return layers;
  }
  const blocks = (response.steps || []).filter((s: any) => s.type === 'model_output').flatMap((s: any) => s.content || []).filter((b: any) => b.type === 'image');
  if (!blocks.length && response.output_image) blocks.push(response.output_image);
  if (blocks.length !== 1 || blocks[0].mime_type !== 'image/png' || typeof blocks[0].data !== 'string' || blocks[0].data.length > 100_000_000) throw retryError();
  try {
    const bytes = Buffer.from(blocks[0].data, 'base64');
    const meta = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
    const { data, info } = await sharp(bytes).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (meta.format !== 'png') throw retryError();
    let transparent = false, visible = false;
    for (let i = 3; i < data.length; i += 4) { transparent ||= data[i] < 255; visible ||= data[i] > 0; }
    if (request.kind === 'cutout' && (!meta.hasAlpha || !transparent || !visible)) throw retryError();
    if (request.kind === 'upscale') {
      // Direct upsampling scales small inputs rather than forcing a fixed edge.
      const patches = Math.ceil(width / 32) * Math.ceil(height / 32);
      const scale = request.params.imageSize === '4K' ? (patches <= 2048 ? 4 : 2) : (patches <= 2048 ? 2 : 1);
      if (info.width !== width * scale || info.height !== height * scale) throw retryError();
    } else if (request.params.mask) {
      if (info.width !== width || info.height !== height) throw retryError();
    } else if (!nb3NativeDimensionsMatch(info.width, info.height, nearestGeminiAspectRatio(`${width}:${height}`), request.params.imageSize)) throw retryError();
    return [{ bytes, width: info.width, height: info.height, hasAlpha: !!meta.hasAlpha && transparent }];
  } catch { throw retryError(); }
}
export const creativeActions = Object.fromEntries(['split_layers', 'edit_object', 'cutout', 'upscale', 'translate'].map(kind => [kind,
  { validate: validateCreativeRequest, price: creativePrice, buildInteraction: buildNb3Interaction, parseOutputs: kind === 'split_layers' ? parseLayerOutputs : parseCreativeOutputs }]));

export async function storeCreativeOutputs(uid: string, request: CreativeActionRequest, layers: Awaited<ReturnType<typeof parseLayerOutputs>>, bucket = getStorage().bucket()): Promise<CreativeActionOutput[]> {
  const job = createHash('sha256').update(request.idempotencyKey).digest('hex');
  const outputs: CreativeActionOutput[] = [];
  for (const [index, layer] of layers.entries()) {
    const storagePath = `users/${uid}/history/${request.generationId}/${request.versionId}-layer-${job}-${index}.png`;
    const token = randomUUID();
    await bucket.file(storagePath).save(layer.bytes, { resumable: false, contentType: 'image/png',
      metadata: { ...(request.kind === 'upscale' ? { contentDisposition: `attachment; filename="pixtaffy-${request.params.imageSize}.png"` } : {}),
        metadata: { firebaseStorageDownloadTokens: token } } });
    outputs.push({ index, storagePath, width: layer.width, height: layer.height, mimeType: 'image/png', ...('hasAlpha' in layer ? { hasAlpha: !!layer.hasAlpha } : {}),
      imageUrl: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(storagePath)}?alt=media&token=${token}` });
  }
  return outputs;
}

export function safeCreativeError(error: unknown): HttpsError {
  if (error instanceof HttpsError) return error;
  const status = Number((error as any)?.status || (error as any)?.code);
  if ([408, 504].includes(status) || (error as any)?.name === 'AbortError' || (error as any)?.name === 'TimeoutError') return new HttpsError('deadline-exceeded', 'Google took too long. Retry with the same request id.');
  if (status === 429) return new HttpsError('resource-exhausted', 'Google is busy. Try again in a moment.');
  if ([401, 403].includes(status)) return new HttpsError('failed-precondition', 'Google denied access. Check your Gemini key and model access.');
  if (status === 400) return new HttpsError('invalid-argument', 'Google rejected this image request. Try a different source.');
  return new HttpsError('unavailable', 'The layer request could not complete. Retry with the same request id.');
}

// Usage field names follow Interactions usage and GenerateContent usageMetadata.
export function creativeUsageCost(response: any, imageCount: number, size: '1K' | '2K' | '4K', kind: CreativeActionKind = 'split_layers'): number {
  const usage = response.usageMetadata || response.usage || {};
  const input = Number(usage.promptTokenCount ?? usage.total_input_tokens ?? usage.prompt_tokens ?? 0);
  const thinking = kind === 'upscale' ? 0 : Number(usage.thoughtsTokenCount ?? usage.total_thought_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? 0);
  const text = Number(usage.candidatesTokenCount ?? usage.total_output_tokens ?? Math.max(0, Number(usage.completion_tokens || 0) - thinking));
  return imageCount * (size === '1K' ? 0.0336 : size === '2K' ? 0.0504 : 0.113) + (input * 1.5 + (thinking + text) * 7.5) / 1_000_000;
}

// Dependency injection keeps billing, storage and provider tests entirely offline.
export const creativeDependencies = {
  openRouterKey: () => OPENROUTER_API_KEY.value(),
  generateCredit: generateOpenRouterImageCore,
  generateCreditLayers: generateOpenRouterLayersCore,
  enabled, resolveUserApiKey, requireAuth, enforceRateLimit, assertModelEnabled, ensureStarterGrant,
  reserveCredits, commitReservation, releaseReservation, reserveSpendCapacity, releaseSpendCapacity, recordSpendWithRetry,
  read: readCreativeDelivery, write: writeCreativeDelivery,
  remove: removeCreativeClaim,
  now: () => Date.now(),
  store: storeCreativeOutputs,
  generate: async (key: string, wire: ReturnType<typeof buildNb3Interaction>): Promise<any> => {
    const ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: CREATIVE_HTTP_OPTIONS.apiVersion, timeout: CREATIVE_HTTP_OPTIONS.timeout } });
    return ai.interactions.create(wire as any, { headers: CREATIVE_HTTP_OPTIONS.headers, timeout: 480000, maxRetries: 0 });
  },
};
type Dependencies = typeof creativeDependencies;

export async function runCreativeAction(request: CallableRequest, route: CreativeActionRoute, deps: Dependencies = creativeDependencies): Promise<CreativeActionResult> {
  const input = validateCreativeRequest(request.data, route);
  const { uid } = deps.requireAuth(request);
  if (request.auth?.token.firebase?.sign_in_provider === 'anonymous') throw new HttpsError('unauthenticated', 'Sign in to split layers.');
  if (route === 'key') await deps.enabled(request, 'userkey-generate');
  else {
    await deps.enforceRateLimit(uid, 'images', { perHour: 20, perDay: 100 });
    await deps.assertModelEnabled(NANO_BANANA_3_MODEL);
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const settle = async (delivery: any) => {
    if (delivery.fingerprint !== fingerprint) throw new HttpsError('already-exists', 'This request id was used for different settings.');
    if (!delivery.result) throw new HttpsError('unavailable', 'This layer request is still running. Retry with the same request id.');
    if (delivery.reservationId || delivery.hold) {
      if (!await deps.recordSpendWithRetry(delivery.provider || 'gemini_image', delivery.cost, NANO_BANANA_3_MODEL, delivery.ceiling, delivery.hold)) throw safeCreativeError(null);
      await deps.commitReservation({ uid, reservationId: delivery.reservationId, provider: delivery.provider || 'gemini_image', actualCostUsd: delivery.cost });
    }
    return delivery.result as CreativeActionResult;
  };
  // Unverified native operations remain gated before claims or billing.
  if (route === 'credits' && (!['edit_object', 'split_layers', 'translate'].includes(input.kind) || input.params.mask)) throw new HttpsError('failed-precondition',
    input.params.mask ? 'Brush masks need your own Gemini key in Settings.' : 'Cutouts and upscales need your own Gemini key in Settings.');
  const source = await validateCreativePixels(input);
  if ((['split_layers', 'edit_object', 'translate'].includes(input.kind) || input.kind === 'cutout' && input.params.alignment === 'canvas')
    && !isSupportedSourceAspect(source.width, source.height)) throw new HttpsError('invalid-argument', SUPPORTED_SOURCE_ASPECT_MESSAGE);
  let cached = await deps.read(uid, input.idempotencyKey);
  if (cached?.result) return settle(cached);
  if (cached && cached.fingerprint !== fingerprint) return settle(cached);
  if (cached && cached.leaseExpiresAt > deps.now()) return settle(cached);
  const key = route === 'credits' ? deps.openRouterKey() : await deps.resolveUserApiKey(uid, NANO_BANANA_3_MODEL);
  if (!key) throw new HttpsError('failed-precondition', 'Add your Gemini key in Settings.');
  const attemptId = randomUUID();
  const claim = { ...cached, fingerprint, attemptId, createdAt: deps.now(), leaseExpiresAt: deps.now() + CREATIVE_CLAIM_LEASE_MS };
  try { await deps.write(uid, input.idempotencyKey, claim, cached?.storageGeneration || true); }
  catch {
    const winner = await deps.read(uid, input.idempotencyKey);
    // A lost acknowledgement of our own conditional write still owns the lease.
    if (winner?.attemptId !== attemptId) {
      if (winner) return settle(winner);
      throw safeCreativeError(null);
    }
  }
  cached = await deps.read(uid, input.idempotencyKey);
  if (cached?.attemptId !== attemptId) return settle(cached || {});
  let durable = false, reconciled = false, checkpointed = false;
  let billedCost: number | undefined;
  let providerStarted = false;
  const provider = route === 'credits' ? 'openrouter' : 'gemini_image';
  const price = creativePrice(input.kind, input.params);
  let reservationId: string | null = null, hold: string | undefined, balanceMilliCredits: number | undefined;
  try {
    // Reconcile any checkpoint from an expired funded attempt before proceeding.
    // Ledger refunds and spend settlement or release are idempotent by their ids.
    if (cached.reservationId) await deps.releaseReservation({ uid, reservationId: cached.reservationId, reason: 'creative_claim_expired' });
    if (cached.hold) {
      if (typeof cached.cost === 'number' || cached.providerStarted || cached.cost === null && cached.providerStarted !== false) {
        if (!await deps.recordSpendWithRetry(cached.provider || 'openrouter', cached.cost ?? cached.ceiling, NANO_BANANA_3_MODEL, cached.ceiling, cached.hold)) throw safeCreativeError(null);
      }
      else await deps.releaseSpendCapacity(cached.provider || 'gemini_image', cached.ceiling, cached.hold);
    }
    reconciled = true;
    if (route === 'credits') {
      await deps.ensureStarterGrant(uid, request.auth?.token.email_verified === true);
      const reservation = await deps.reserveCredits({ uid, milliCredits: price.milliCredits, idempotencyKey: `${input.idempotencyKey}-${attemptId}`, action: 'image_generation', modelId: NANO_BANANA_3_MODEL, isAdmin: request.auth?.token.admin === true });
      reservationId = reservation.reservationId;
      balanceMilliCredits = reservation.balanceMilliCredits;
      hold = `${new Date(deps.now()).toISOString().slice(0, 10)}-${attemptId}`;
      await deps.write(uid, input.idempotencyKey, { ...claim, providerStarted: false, cost: null, reservationId, hold, ceiling: price.costCeilingUsd, provider }, cached.storageGeneration);
      cached = await deps.read(uid, input.idempotencyKey);
      await deps.reserveSpendCapacity(provider, price.costCeilingUsd, hold);
    }
    if (route === 'credits') {
      // Persist before submission. An unreadable acknowledgement is conservatively possibly billed.
      providerStarted = true;
      try { await deps.write(uid, input.idempotencyKey, { ...cached, providerStarted: true }, cached.storageGeneration); }
      catch (error) {
        const saved = await deps.read(uid, input.idempotencyKey);
        providerStarted = saved?.attemptId === attemptId && saved.providerStarted === true;
        if (!providerStarted) throw error;
      }
      cached = await deps.read(uid, input.idempotencyKey);
      if (cached?.attemptId !== attemptId) throw safeCreativeError(null);
    }
    let response: any;
    if (route === 'credits') {
      if (input.kind === 'split_layers') {
        response = await deps.generateCreditLayers({ apiKey: key, prompt: buildFundedLayersPrompt(input),
          source: `data:${input.source.mimeType};base64,${input.source.base64Data}`,
          imageSize: input.params.imageSize, aspectRatio: nearestGeminiAspectRatio(`${source.width}:${source.height}`) });
      } else {
        const generated = await deps.generateCredit({ apiKey: key, modelSlug: 'google/gemini-nano-banana-3', prompt: input.params.prompt!,
          imageSize: input.params.imageSize, aspectRatio: nearestGeminiAspectRatio(`${source.width}:${source.height}`),
          inputReferences: [input.source, ...(input.references || [])].map(part => `data:${part.mimeType};base64,${part.base64Data}`) });
        response = { output_image: { mime_type: generated.mimeType, data: generated.base64Data }, usage: generated.usage, actualCostUsd: generated.actualCostUsd, outputError: generated.outputError, providerRequestId: generated.providerRequestId };
      }
      billedCost = typeof response.actualCostUsd === 'number' && Number.isFinite(response.actualCostUsd) && response.actualCostUsd >= 0
        ? response.actualCostUsd : creativeUsageCost(response, input.params.layerCount || 1, input.params.imageSize, input.kind);
      // Checkpoint before parsing or storing. A lost acknowledgement must recover this exact hold and cost.
      try {
        await deps.write(uid, input.idempotencyKey, { ...cached, cost: billedCost, providerRequestId: response.providerRequestId ?? null }, cached.storageGeneration);
        checkpointed = true;
      } catch {
        const saved = await deps.read(uid, input.idempotencyKey);
        if (saved?.attemptId !== attemptId || saved.cost !== billedCost) throw safeCreativeError(null);
        checkpointed = true;
      }
      const checkpoint = await deps.read(uid, input.idempotencyKey);
      if (checkpoint?.attemptId !== attemptId) throw safeCreativeError(null);
      cached = checkpoint;
    } else response = await deps.generate(key, buildNb3Interaction(input, source.width, source.height));
    if (response.outputError) throw retryError();
    const layers = route === 'credits' && input.kind === 'split_layers'
      ? await normalizeOpenRouterLayers(response.images, input.params.layerCount!, source.width, source.height, input.params.imageSize as '1K' | '2K')
      : await parseCreativeOutputs(response, input, source.width, source.height);
    if (input.kind === 'split_layers' && layers.length !== input.params.layerCount) throw retryError();
    const outputs = await deps.store(uid, { ...input, idempotencyKey: `${input.idempotencyKey}-${attemptId}` }, layers);
    const cost = billedCost ?? 0;
    const result: CreativeActionResult = { kind: input.kind, modelId: NANO_BANANA_3_MODEL, outputs, providerImageCount: layers.length,
      ...(route === 'credits' ? { milliCreditsCharged: price.milliCredits, balanceMilliCredits } : {}) };
    const delivery = { fingerprint, result, attemptId, createdAt: claim.createdAt, reservationId, hold, cost, provider, providerRequestId: response.providerRequestId ?? null, ceiling: price.costCeilingUsd };
    try { await deps.write(uid, input.idempotencyKey, delivery, cached.storageGeneration); durable = true; }
    catch {
      // If a read also fails, retain the claim: never delete a possibly durable result.
      durable = true;
      const saved = await deps.read(uid, input.idempotencyKey);
      if (saved?.fingerprint === fingerprint && saved.result) return await settle(saved);
      durable = false;
      throw safeCreativeError(null);
    }
    return await settle(delivery);
  } catch (error) {
    // A takeover can fence this delete. Keep the winning delivery and the safe error.
    // Other delete failures leave a recoverable claim rather than exposing Storage errors.
    if (!durable && route === 'credits') {
      // Retain a checkpoint when reconciliation is unavailable so lease takeover can retry it.
      if (reservationId) await deps.releaseReservation({ uid, reservationId, reason: 'creative_failed' }).catch(() => { reconciled = false; });
      if (hold) {
        if (billedCost !== undefined || providerStarted && !(Number.isInteger((error as any)?.status) && (error as any).status >= 300 && (error as any).status <= 599)) {
          try { if (!await deps.recordSpendWithRetry(provider, billedCost ?? price.costCeilingUsd, NANO_BANANA_3_MODEL, price.costCeilingUsd, hold)) reconciled = false; }
          catch { reconciled = false; }
          if (billedCost !== undefined && !checkpointed) reconciled = false;
        } else await deps.releaseSpendCapacity(provider, price.costCeilingUsd, hold).catch(() => { reconciled = false; });
      }
    }
    if (!durable && reconciled) await deps.remove(uid, input.idempotencyKey, cached.storageGeneration).catch(() => {});
    throw safeCreativeError(error);
  }
}

const options = { ...baseOptions, timeoutSeconds: 540, memory: '2GiB' as const };
export const creativeActionWithCredits = onCall({ ...options, secrets: [OPENROUTER_API_KEY] }, request => runCreativeAction(request, 'credits'));
export const creativeActionWithUserKey = onCall({ ...options, enforceAppCheck: false, secrets: [USER_API_KEYS_ENCRYPTION_KEY] }, request => runCreativeAction(request, 'key'));
