import { normalizeGeminiImageSize, assertNb3InputImageCount } from './geminiImageCapabilities';
import { normalizeLegacyOpenRouterSlug } from './legacyModelNormalizer';
import {
  supportsOpenAIBackgroundOpenRouterSlug,
  TRANSPARENCY_PROMPT_HINT,
  normalizeOpenAIImageBackground,
  type OpenAIImageBackground,
} from "./openaiImageBackground";

// Images has a single-output limit. Verified chat supports native aligned layers.
export const OPENROUTER_NB3_CAPABILITIES = {
  model: 'google/gemini-nano-banana-3',
  parameters: ['resolution', 'aspect_ratio', 'n', 'input_references', 'response_format'],
  resolutions: ['1K', '2K', '4K'],
  aspectRatios: ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'],
  maxImages: 1, maxReferences: 14,
  splitLayers: true, task: false, mask: false, background: false, thinking: true,
} as const;

export interface OpenRouterImageResult {
  base64Data: string;
  mimeType: string;
  providerRequestId: string | null;
  usage: Record<string, unknown> | null;
  /** Null means the provider did not report a valid cost. Funded callers estimate it. */
  actualCostUsd: number | null;
  /** Billed response was unusable. Callers must settle spend before rejecting it. */
  outputError?: boolean;
}

const SIZES_BY_ASPECT: Record<string, [string, string]> = {
  "1:1": ["2048x2048", "1024x1024"],
  "16:9": ["2560x1440", "1920x1080"],
  "9:16": ["1440x2560", "1080x1920"],
  "4:3": ["2304x1728", "1600x1200"],
  "3:4": ["1728x2304", "1200x1600"],
  "3:2": ["2448x1632", "1728x1152"],
  "2:3": ["1632x2448", "1152x1728"],
  "5:4": ["2160x1728", "1600x1280"],
  "4:5": ["1728x2160", "1280x1600"],
  "21:9": ["2940x1260", "2520x1080"],
  "9:21": ["1260x2940", "1080x2520"],
  "2:1": ["2720x1360", "2048x1024"],
  "1:2": ["1360x2720", "1024x2048"],
  "3:1": ["3330x1110", "2496x832"],
};

export async function generateOpenRouterImageCore(input: {
  apiKey: string;
  modelSlug: string;
  prompt: string;
  aspectRatio?: string;
  user?: string;
  title?: string;
  /** GPT Image 2.5 / 2.6 via OpenRouter - maps to images API `background`. */
  background?: OpenAIImageBackground;
  imageSize?: unknown;
  /** Complete image list, including the source. */
  inputReferences?: string[];
}): Promise<OpenRouterImageResult> {
  const aspect = (input.aspectRatio || "").trim().replace(/_/g, ":").replace(/\s+/g, "");
  let prompt = input.prompt;
  const background = normalizeOpenAIImageBackground(input.background);
  input = { ...input, modelSlug: normalizeLegacyOpenRouterSlug(input.modelSlug) };
  const isNB3 = input.modelSlug === OPENROUTER_NB3_CAPABILITIES.model;
  if (input.inputReferences !== undefined) {
    assertNb3InputImageCount(input.inputReferences.length);
    if (input.inputReferences.some(reference => typeof reference !== 'string'
      || reference.length > 7_500_000
      || !/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(reference))) {
      throw new Error('Input references must be PNG, JPEG or WebP base64 data URLs.');
    }
  }
  if (isNB3 && background !== 'auto') throw new Error('Explicit Nano Banana 3 backgrounds need your own Gemini key.');
  if (isNB3 && input.inputReferences?.length) return generateOpenRouterReferenceImage(input, aspect || '1:1');
  const supportsTransparency = supportsOpenAIBackgroundOpenRouterSlug(input.modelSlug);
  if (supportsTransparency && background === "transparent") {
    prompt = `${TRANSPARENCY_PROMPT_HINT}\n\n${prompt}`;
  }
  // https://openrouter.ai/docs/api/api-reference/images/generate-an-image: typed image_url references.
  const baseBody: Record<string, unknown> = {
    model: input.modelSlug.replace(/^(google\/gemini-[a-z0-9.-]*-image)-preview$/i, '$1'),
    prompt,
    ...(isNB3 ? { response_format: 'b64_json' } : { output_format: "png" }),
    ...(input.user && !isNB3 ? { user: input.user } : {}),
    ...(input.inputReferences?.length ? { input_references: input.inputReferences.map(url => ({ type: 'image_url', image_url: { url } })) } : {}),
  };
  if (supportsTransparency && background !== "auto") {
    baseBody.background = background;
  }
  const sizes = SIZES_BY_ASPECT[aspect];
  const attempts: Array<Record<string, unknown>> = input.modelSlug === 'google/gemini-nano-banana-3'
    ? [{ ...baseBody, resolution: normalizeGeminiImageSize(input.imageSize), aspect_ratio: aspect || '1:1' }]
    : sizes
    ? [{ ...baseBody, size: sizes[0] }, { ...baseBody, size: sizes[1] }, { ...baseBody, aspect_ratio: aspect }]
    : [aspect ? { ...baseBody, aspect_ratio: aspect } : baseBody];

  let json: any = null;
  let lastError = "request failed";
  let lastStatus = 0;
  for (const body of attempts) {
    const response = await fetch("https://openrouter.ai/api/v1/images", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey.trim()}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://pixtaffy.com",
        "X-Title": input.title || "PixTaffy",
      },
      body: JSON.stringify(body),
    });
    const candidate = await response.json().catch(() => null) as any;
    if (response.ok) {
      json = candidate;
      break;
    }
    // Provider text can contain request data or credentials. Return status only.
    lastStatus = response.status;
    lastError = response.status === 400 ? 'HTTP 400: Unsupported size or image request.' : `HTTP ${response.status}`;
    if (response.status !== 400) break;
  }
  if (!json) throw Object.assign(new Error(`OpenRouter (${input.modelSlug}): ${lastError}`), { status: lastStatus });
  const entry = json?.data?.[0];
  if (typeof entry?.b64_json !== "string" || entry.b64_json.length < 100) {
    throw new Error(`OpenRouter (${input.modelSlug}) returned no image data`);
  }
  const usage = json?.usage && typeof json.usage === "object"
    ? json.usage as Record<string, unknown>
    : null;
  return {
    base64Data: entry.b64_json,
    mimeType: entry.media_type || "image/png",
    providerRequestId: typeof json.id === "string" ? json.id : null,
    usage,
    actualCostUsd: Number((usage as { cost?: unknown } | null)?.cost ?? 0),
  };
}

/** Verified NB3 source/reference contract. No retry or endpoint fallback.
 * https://openrouter.ai/docs/guides/overview/multimodal/image-generation
 */
async function generateOpenRouterReferenceImage(input: {
  apiKey: string; modelSlug: string; prompt: string; imageSize?: unknown;
  inputReferences?: string[]; title?: string;
}, aspectRatio: string): Promise<OpenRouterImageResult> {
  let json: any;
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.apiKey.trim()}`, 'Content-Type': 'application/json',
        'HTTP-Referer': 'https://pixtaffy.com', 'X-Title': input.title || 'PixTaffy' },
      signal: AbortSignal.timeout(480_000),
      body: JSON.stringify({ model: input.modelSlug, modalities: ['image', 'text'], reasoning: { effort: 'medium' },
        image_config: { image_size: normalizeGeminiImageSize(input.imageSize), aspect_ratio: aspectRatio },
        messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt },
          ...input.inputReferences!.map(url => ({ type: 'image_url', image_url: { url } }))] }] }),
    });
    if (!response.ok) throw Object.assign(new Error(), { status: response.status });
    json = await response.json();
  } catch (error) {
    throw Object.assign(new Error('Image provider request failed.'), {
      status: (error as { status?: number })?.status,
      name: ['AbortError', 'TimeoutError'].includes((error as Error)?.name) ? 'TimeoutError' : 'Error',
    });
  }
  const usage = json?.usage && typeof json.usage === 'object' ? json.usage : null;
  const result: OpenRouterImageResult = { base64Data: '', mimeType: 'image/png', usage,
    providerRequestId: typeof json?.id === 'string' ? json.id : null,
    actualCostUsd: typeof usage?.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : null };
  try {
    const images = json?.choices?.[0]?.message?.images;
    if (!Array.isArray(images) || images.length !== 1) throw new Error();
    const url = images[0]?.image_url?.url;
    if (typeof url !== 'string' || url.length > 40_000_000) throw new Error();
    const match = /^data:image\/(png|jpeg|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(url);
    if (!match || match[2].length % 4 !== 0) throw new Error();
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.toString('base64') !== match[2]) throw new Error();
    const sharp = (await import('sharp')).default;
    const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'warning' });
    const meta = await image.metadata();
    if (meta.format !== match[1].toLowerCase() || !meta.width || !meta.height || (meta.pages && meta.pages !== 1)) throw new Error();
    // Encoding conversion only: preserve canvas geometry and any genuine alpha.
    const png = await image.png().toBuffer();
    if (png.length > 30_000_000) throw new Error();
    return { ...result, base64Data: png.toString('base64') };
  } catch {
    // Return cost metadata even when decoding fails so the caller retains billed spend.
    return { ...result, outputError: true };
  }
}

/** Single paid chat request. Output validation happens after durable cost checkpointing. */
export async function generateOpenRouterLayersCore(input: {
  apiKey: string; prompt: string; source: string; imageSize: '1K' | '2K' | '4K'; aspectRatio: string;
}): Promise<{ images: unknown; usage: Record<string, unknown> | null; actualCostUsd: number | null; providerRequestId: string | null }> {
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.apiKey.trim()}`, 'Content-Type': 'application/json',
        'HTTP-Referer': 'https://pixtaffy.com', 'X-Title': 'PixTaffy' },
      signal: AbortSignal.timeout(480_000),
      body: JSON.stringify({ model: normalizeLegacyOpenRouterSlug('google/gemini-nano-banana-3'),
        modalities: ['image', 'text'], reasoning: { effort: 'high' },
        image_config: { image_size: input.imageSize, aspect_ratio: input.aspectRatio },
        messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt },
          { type: 'image_url', image_url: { url: input.source } }] }] }),
    });
    if (!response.ok) throw Object.assign(new Error('Image provider request failed.'), { status: response.status });
    const json = await response.json();
    const usage = json?.usage && typeof json.usage === 'object' ? json.usage : null;
    const images = json?.choices?.[0]?.message?.images;
    return { images: Array.isArray(images) ? images.map((entry: any) => entry?.image_url?.url) : null, usage,
      actualCostUsd: typeof usage?.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : null,
      providerRequestId: typeof json?.id === 'string' ? json.id : null };
  } catch (error) {
    throw Object.assign(new Error('Image provider request failed.'), {
      status: (error as { status?: number })?.status,
      name: ['AbortError', 'TimeoutError'].includes((error as Error)?.name) ? 'TimeoutError' : 'Error',
    });
  }
}
