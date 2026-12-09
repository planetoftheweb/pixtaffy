import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { getStorage } from 'firebase-admin/storage';
import { GoogleGenAI } from '@google/genai';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { enabled, resolveUserApiKey, USER_API_KEYS_ENCRYPTION_KEY } from './userApiKeys';
import { baseOptions, requireAuth, assertModelEnabled, reserveSpendCapacity, releaseSpendCapacity, recordSpendWithRetry } from './paidAi';
import { enforceRateLimit } from './rateLimit';
import { ensureStarterGrant, reserveCredits, commitReservation, releaseReservation } from './billing';
import { creativePrice } from './pricing';
import { removeCreativeClaim, readCreativeDelivery, writeCreativeDelivery } from './paidDelivery';
import { OPENROUTER_NB3_CAPABILITIES } from './openRouterProvider';
import { NANO_BANANA_3_MODEL, interactionInputFromParts, nearestGeminiAspectRatio } from './geminiImageCapabilities';

export type CreativeActionKind = 'split_layers';
export type CreativeActionRoute = 'credits' | 'key';
export interface CreativeActionRequest {
  kind: CreativeActionKind; route: CreativeActionRoute; idempotencyKey: string; generationId: string; versionId: string;
  source: { base64Data: string; mimeType: string };
  params: { layerCount: number; imageSize: '1K' | '2K' };
}
export interface CreativeActionOutput {
  index: number; imageUrl: string; storagePath: string; width: number; height: number; mimeType: 'image/png';
}
export interface CreativeActionResult {
  kind: CreativeActionKind; modelId: 'gemini-nano-banana-3'; outputs: CreativeActionOutput[];
  milliCreditsCharged?: number; balanceMilliCredits?: number; providerImageCount: number;
}
export const CREATIVE_CLAIM_LEASE_MS = 600_000;
export const CREDIT_LAYERS_LIMITATION = 'Splitting into layers needs your own Gemini key in Settings';
export const CREATIVE_HTTP_OPTIONS = { apiVersion: 'v1beta', timeout: 480000, headers: { 'Api-Revision': '2026-05-20' } };
const retryError = () => new HttpsError('unavailable', 'Google did not return valid registered PNG layers. Your credits were returned. Try again.');

export function validateCreativeRequest(data: any, route: CreativeActionRoute): CreativeActionRequest {
  if (!data || data.kind !== 'split_layers' || data.route !== route) throw new HttpsError('invalid-argument', 'Unsupported creative action.');
  for (const id of [data.generationId, data.versionId]) {
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id)) throw new HttpsError('invalid-argument', 'Invalid image identity.');
  }
  if (typeof data.idempotencyKey !== 'string' || !/^[a-z0-9_-]{8,160}$/i.test(data.idempotencyKey)) throw new HttpsError('invalid-argument', 'Invalid request id.');
  if (!data.source || !['image/png', 'image/jpeg', 'image/webp'].includes(data.source.mimeType)
    || typeof data.source.base64Data !== 'string' || !data.source.base64Data.length || data.source.base64Data.length > 7_500_000
    || !/^[a-z0-9+/]*={0,2}$/i.test(data.source.base64Data)) throw new HttpsError('invalid-argument', 'The source image is invalid or too large.');
  try { creativePrice(data.kind, data.params); } catch { throw new HttpsError('invalid-argument', 'Choose 3 to 6 layers at 1K or 2K.'); }
  // Copy only the contract. Client uid, path and provider fields are never trusted.
  return { kind: data.kind, route, idempotencyKey: data.idempotencyKey, generationId: data.generationId,
    versionId: data.versionId, source: { base64Data: data.source.base64Data, mimeType: data.source.mimeType },
    params: { layerCount: data.params.layerCount, imageSize: data.params.imageSize } };
}

export function buildNb3Interaction(request: CreativeActionRequest, width: number, height: number) {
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

export const creativeActions = { split_layers: { validate: validateCreativeRequest, price: creativePrice, buildInteraction: buildNb3Interaction, parseOutputs: parseLayerOutputs } };

export async function storeCreativeOutputs(uid: string, request: CreativeActionRequest, layers: Awaited<ReturnType<typeof parseLayerOutputs>>, bucket = getStorage().bucket()): Promise<CreativeActionOutput[]> {
  const job = createHash('sha256').update(request.idempotencyKey).digest('hex');
  const outputs: CreativeActionOutput[] = [];
  for (const [index, layer] of layers.entries()) {
    const storagePath = `users/${uid}/history/${request.generationId}/${request.versionId}-layer-${job}-${index}.png`;
    const token = randomUUID();
    await bucket.file(storagePath).save(layer.bytes, { resumable: false, contentType: 'image/png',
      metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
    outputs.push({ index, storagePath, width: layer.width, height: layer.height, mimeType: 'image/png',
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
export function creativeUsageCost(response: any, imageCount: number, size: '1K' | '2K'): number {
  const usage = response.usageMetadata || response.usage || {};
  const input = Number(usage.promptTokenCount ?? usage.total_input_tokens ?? 0);
  const thinking = Number(usage.thoughtsTokenCount ?? usage.total_thought_tokens ?? 0);
  const text = Number(usage.candidatesTokenCount ?? usage.total_output_tokens ?? 0);
  return imageCount * (size === '1K' ? 0.0336 : 0.0504) + (input * 1.5 + (thinking + text) * 7.5) / 1_000_000;
}

// Dependency injection keeps billing, storage and provider tests entirely offline.
export const creativeDependencies = {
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
      await deps.commitReservation({ uid, reservationId: delivery.reservationId, provider: 'gemini_image', actualCostUsd: delivery.cost });
      await deps.recordSpendWithRetry('gemini_image', delivery.cost, NANO_BANANA_3_MODEL, delivery.ceiling, delivery.hold);
    }
    return delivery.result as CreativeActionResult;
  };
  // The Images endpoint catalog allows one image, with no registered RGBA layer contract.
  // Reject before acquiring a claim or touching the ledger or system spend.
  if (route === 'credits' && !OPENROUTER_NB3_CAPABILITIES.splitLayers) throw new HttpsError('failed-precondition', CREDIT_LAYERS_LIMITATION);
  let cached = await deps.read(uid, input.idempotencyKey);
  if (cached?.result) return settle(cached);
  if (cached && cached.fingerprint !== fingerprint) return settle(cached);
  if (cached && cached.leaseExpiresAt > deps.now()) return settle(cached);
  const key = await deps.resolveUserApiKey(uid, NANO_BANANA_3_MODEL);
  if (!key) throw new HttpsError('failed-precondition', 'Add your Gemini key in Settings to split layers.');
  let source;
  try { source = await sharp(Buffer.from(input.source.base64Data, 'base64'), { limitInputPixels: 40_000_000 }).metadata(); }
  catch { throw new HttpsError('invalid-argument', 'The source image could not be read.'); }
  if (!source.width || !source.height || Math.max(source.width, source.height) > 2048) throw new HttpsError('invalid-argument', 'The source must be at most 2048 pixels on its longest side.');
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
  let durable = false, reconciled = false;
  try {
    // Reconcile any checkpoint from an expired funded attempt before proceeding.
    // Both ledger release and spend hold release are idempotent by their ids.
    if (cached.reservationId) await deps.releaseReservation({ uid, reservationId: cached.reservationId, reason: 'creative_claim_expired' });
    if (cached.hold) await deps.releaseSpendCapacity('gemini_image', cached.ceiling, cached.hold);
    reconciled = true;
    const response = await deps.generate(key, buildNb3Interaction(input, source.width, source.height));
    const layers = await parseLayerOutputs(response);
    if (layers.length !== input.params.layerCount) throw retryError();
    // Attempt-specific objects prevent an expired worker from overwriting winning layers.
    const outputs = await deps.store(uid, { ...input, idempotencyKey: `${input.idempotencyKey}-${attemptId}` }, layers);
    const result: CreativeActionResult = { kind: input.kind, modelId: NANO_BANANA_3_MODEL, outputs, providerImageCount: layers.length };
    const delivery = { fingerprint, result, attemptId, createdAt: claim.createdAt };
    try { await deps.write(uid, input.idempotencyKey, delivery, cached.storageGeneration); durable = true; }
    catch {
      // If a read also fails, retain the claim: never delete a possibly durable result.
      durable = true;
      const saved = await deps.read(uid, input.idempotencyKey);
      if (saved?.fingerprint === fingerprint && saved.result) return await settle(saved);
      durable = false;
      throw safeCreativeError(null);
    }
    return result;
  } catch (error) {
    // A takeover can fence this delete. Keep the winning delivery and the safe error.
    // Other delete failures leave a recoverable claim rather than exposing Storage errors.
    if (!durable && reconciled) await deps.remove(uid, input.idempotencyKey, cached.storageGeneration).catch(() => {});
    throw safeCreativeError(error);
  }
}

const options = { ...baseOptions, timeoutSeconds: 540, memory: '2GiB' as const };
export const creativeActionWithCredits = onCall({ ...options, secrets: [] }, request => runCreativeAction(request, 'credits'));
export const creativeActionWithUserKey = onCall({ ...options, enforceAppCheck: false, secrets: [USER_API_KEYS_ENCRYPTION_KEY] }, request => runCreativeAction(request, 'key'));
