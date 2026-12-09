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
}): Promise<any> {
  if (!supportsGeminiTransparentBackground(input.model)) throw new Error('This model does not support transparent output.');
  if (input.parts.filter(part => part.inlineData).length > NB3_MAX_REFERENCE_IMAGES) throw new Error('At most 14 reference images are supported.');
  const response = await ai.interactions.create({
    model: input.model,
    input: interactionInputFromParts(input.parts),
    ...(input.systemPrompt?.trim() ? { system_instruction: input.systemPrompt.trim() } : {}),
    response_format: { type: 'image', background: input.background || 'transparent', mime_type: 'image/png', aspect_ratio: input.aspectRatio, image_size: normalizeGeminiImageSize(input.imageSize) },
  });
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
    return { response: await generateTransparentGeminiImage(ai, { ...input, background: input.background, model: NANO_BANANA_3_MODEL }), modelId: NANO_BANANA_3_MODEL };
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
