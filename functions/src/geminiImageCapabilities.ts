export const CREATIVE_HTTP_OPTIONS = { apiVersion: 'v1beta', timeout: 480000, headers: { 'Api-Revision': '2026-05-20' } };
export const NANO_BANANA_3_MODEL = 'gemini-nano-banana-3';
export const GEMINI_EXTENDED_ASPECT_RATIOS = ['1:1', '1:4', '4:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:8', '8:1'] as const;
export const GEMINI_IMAGE_SIZES = ['1K', '2K', '4K'] as const;
export type GeminiImageSize = typeof GEMINI_IMAGE_SIZES[number];
export const NB3_MAX_REFERENCE_IMAGES = 14;
/** Count every image part, including the source and any mask. */
export function assertNb3InputImageCount(count: number): void {
  if (!Number.isInteger(count) || count < 0 || count > NB3_MAX_REFERENCE_IMAGES) {
    throw new Error('Nano Banana 3 supports at most 14 total input images, including the source and mask.');
  }
}
export const normalizeGeminiImageSize = (value: unknown): GeminiImageSize =>
  value === '2K' || value === '4K' ? value : '1K';
const nativeModel = (model: string): string => model.replace(/^openrouter:google\//, '');
export const supportsGeminiImageSize = (model: string): boolean =>
  [NANO_BANANA_3_MODEL, 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3.1-flash-image-preview', 'gemini-3-pro-image', 'gemini'].includes(nativeModel(model));
export const supportsGeminiTransparentBackground = (model: string): boolean => nativeModel(model) === NANO_BANANA_3_MODEL;

export const interactionInputFromParts = (parts: any[]): any[] => parts.map(part => part.inlineData
  ? { type: 'image', data: part.inlineData.data, mime_type: part.inlineData.mimeType }
  : { type: 'text', text: part.text });

export const nearestGeminiAspectRatio = (source: string, ratios: readonly string[] = GEMINI_EXTENDED_ASPECT_RATIOS): string => {
  const ratioValue = (ratio: string) => { const [w, h] = ratio.split(':').map(Number); return w / h; };
  return ratios.includes(source) ? source
    : [...ratios].sort((a, b) => Math.abs(ratioValue(a) - ratioValue(source)) - Math.abs(ratioValue(b) - ratioValue(source)))[0];
};

// Adapt explicit Interactions backgrounds to the existing GenerateContent response parser.
export async function generateTransparentGeminiImage(ai: any, input: {
  model: string; parts: any[]; aspectRatio: string; imageSize?: unknown; background?: 'opaque' | 'transparent'; systemPrompt?: string;
}, transport?: { headers?: Record<string, string>; timeout?: number; maxRetries?: number }): Promise<any> {
  if (!supportsGeminiTransparentBackground(input.model)) throw new Error('This model does not support transparent output.');
  if (input.parts.filter(part => part.inlineData).length > NB3_MAX_REFERENCE_IMAGES) throw new Error('At most 14 reference images are supported.');
  const response = await ai.interactions.create({
    model: input.model,
    input: interactionInputFromParts(input.parts),
    ...(input.systemPrompt?.trim() ? { system_instruction: input.systemPrompt.trim() } : {}),
    response_format: { type: 'image', background: input.background || 'transparent', mime_type: 'image/png', aspect_ratio: nearestGeminiAspectRatio(input.aspectRatio), image_size: normalizeGeminiImageSize(input.imageSize) },
  }, transport);
  const outputs = response.outputs || response.steps?.flatMap((step: any) => step.content || []) || [];
  const image = response.output_image || outputs.find((output: any) => output.type === 'image');
  if (!image?.data || (image.mime_type && image.mime_type !== 'image/png')) throw new Error('Missing PNG image.');
  return { candidates: [{ content: { parts: [{ inlineData: { data: image.data, mimeType: 'image/png' } }] } }] };
}

// Server-side user-key generation shares the client's capability-aware fallback.
export async function generateNanoBanana3Image(ai: any, input: {
  parts: any[]; aspectRatio: string; imageSize?: unknown; background?: string; systemPrompt?: string;
}): Promise<{ response: any; modelId: string }> {
  if (input.background === 'transparent' || input.background === 'opaque') {
    // Reserve 30 seconds of the 540-second callable for work outside provider requests.
    const startedAt = Date.now();
    const totalBudgetMs = 510000;
    try {
      return { response: await generateTransparentGeminiImage(ai, { ...input, background: input.background, model: NANO_BANANA_3_MODEL },
        { headers: CREATIVE_HTTP_OPTIONS.headers, timeout: CREATIVE_HTTP_OPTIONS.timeout, maxRetries: 0 }), modelId: NANO_BANANA_3_MODEL };
    } catch (error) {
      const failure = error as { status?: number; message?: string; error?: any };
      let body = failure?.error?.error || failure?.error;
      try { body = JSON.parse(failure?.message || '')?.error || body; } catch { /* Ignore non-JSON provider text. */ }
      const providerCodes = new Set(['API_KEY_INVALID', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'INVALID_ARGUMENT',
        'NOT_FOUND', 'FAILED_PRECONDITION', 'UNAVAILABLE', 'DEADLINE_EXCEEDED']);
      const reason = [(Array.isArray(body?.details) ? body.details.find((detail: any) => providerCodes.has(detail?.reason))?.reason : undefined), body?.status]
        .find(code => typeof code === 'string' && providerCodes.has(code));
      const schemaRejected = typeof body?.message === 'string'
        && /response_format|response format|\bmodel\b/i.test(body.message)
        && /not supported|unsupported|unknown|unrecognized|not available|not found|invalid field/i.test(body.message);
      // Retry only schema/model rejection, never quota, timeout, local validation or billed output errors.
      if (input.background !== 'opaque' || !(failure?.status === 404
        || (failure?.status === 400 && reason === 'INVALID_ARGUMENT' && schemaRejected))) throw error;
      const remainingMs = Math.floor(totalBudgetMs - (Date.now() - startedAt));
      if (remainingMs < 1000) throw error;
      const response = await ai.models.generateContent({ model: NANO_BANANA_3_MODEL, contents: [{ role: 'user', parts: input.parts }],
        config: { httpOptions: { timeout: Math.min(remainingMs, CREATIVE_HTTP_OPTIONS.timeout), retryOptions: { attempts: 1 } },
          responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: nearestGeminiAspectRatio(input.aspectRatio), imageSize: normalizeGeminiImageSize(input.imageSize) },
          ...(input.systemPrompt?.trim() ? { systemInstruction: input.systemPrompt.trim() } : {}) } });
      return { response, modelId: NANO_BANANA_3_MODEL };
    }
  }
  const candidates = [NANO_BANANA_3_MODEL, 'gemini-nano-banana-2.1', 'gemini-3-pro-image'];
  for (const [index, model] of candidates.entries()) {
    const ratios: readonly string[] = model === 'gemini-3-pro-image'
      ? GEMINI_EXTENDED_ASPECT_RATIOS.filter(ratio => !['1:4', '4:1', '1:8', '8:1'].includes(ratio)) : GEMINI_EXTENDED_ASPECT_RATIOS;
    const aspectRatio = nearestGeminiAspectRatio(input.aspectRatio, ratios);
    try {
      const response = await ai.models.generateContent({ model, contents: [{ role: 'user', parts: input.parts }],
        config: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio, imageSize: normalizeGeminiImageSize(input.imageSize) },
          ...(input.systemPrompt?.trim() ? { systemInstruction: input.systemPrompt.trim() } : {}) } });
      return { response, modelId: model === 'gemini-3-pro-image' ? 'gemini' : model };
    } catch (error) {
      if (index === candidates.length - 1 || !/API_KEY_INVALID|INVALID_ARGUMENT|not found|not supported|is not available|Model .*not/i.test(String(error))) throw error;
    }
  }
  throw new Error('No image model available.');
}

// NB3 native tier dimensions: https://aistudio.google.com/docs/image-generation#aspect-ratios-and-image-size
export const NB3_NATIVE_DIMENSIONS: Record<string, Record<'1K' | '2K', readonly [number, number]>> = {
  '1:1': { '1K': [1024, 1024], '2K': [2048, 2048] },
  '1:4': { '1K': [512, 2048], '2K': [1024, 4096] },
  '1:8': { '1K': [352, 2816], '2K': [704, 5632] },
  '2:3': { '1K': [832, 1248], '2K': [1664, 2496] },
  '3:2': { '1K': [1248, 832], '2K': [2496, 1664] },
  '3:4': { '1K': [864, 1152], '2K': [1752, 2336] },
  '4:1': { '1K': [2048, 512], '2K': [4096, 1024] },
  '4:3': { '1K': [1152, 864], '2K': [2336, 1752] },
  '4:5': { '1K': [895, 1120], '2K': [1817, 2272] },
  '5:4': { '1K': [1120, 895], '2K': [2272, 1817] },
  '8:1': { '1K': [2816, 352], '2K': [5632, 704] },
  '9:16': { '1K': [756, 1344], '2K': [1530, 2720] },
  '16:9': { '1K': [1344, 756], '2K': [2720, 1530] },
  '21:9': { '1K': [1493, 640], '2K': [3061, 1312] },
};
export function nb3NativeDimensionsMatch(width: number, height: number, aspect: string, tier: string): boolean {
  if (!['1K', '2K'].includes(tier) || !NB3_NATIVE_DIMENSIONS[aspect]
    || ![width, height].every(n => Number.isSafeInteger(n) && n > 0)) return false;
  const [w, h] = NB3_NATIVE_DIMENSIONS[aspect][tier as '1K' | '2K'];
  // Per-edge tolerance permits native rounding without accepting another output tier.
  return Math.abs(width - w) <= Math.max(2, w * 0.01)
    && Math.abs(height - h) <= Math.max(2, h * 0.01);
}
export const SUPPORTED_SOURCE_ASPECT_MESSAGE = 'Resize this image to one of the 14 supported Nano Banana 3 aspect ratios before using layout-preserving actions. Custom aspect sizes are not supported yet.';
export function isSupportedSourceAspect(width: number, height: number): boolean {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) return false;
  // Native table rounding is at most 0.11%; 1% also allows ordinary upload rounding.
  return Object.keys(NB3_NATIVE_DIMENSIONS).some(ratio => {
    const [w, h] = ratio.split(':').map(Number);
    return Math.abs((width / height) / (w / h) - 1) <= 0.01;
  });
}
