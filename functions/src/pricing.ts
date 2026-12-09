import { normalizeGeminiImageSize, supportsGeminiTransparentBackground } from './geminiImageCapabilities';
import { normalizeLegacyModelId } from './legacyModelNormalizer';
export interface PaidModelPrice {
  requestedModelId: string;
  openRouterModelId: string;
  milliCredits: 1_000 | 2_000 | 3_000;
  costCeilingUsd: number;
  label: string;
}

const PRICES: Record<string, Omit<PaidModelPrice, "requestedModelId">> = {
  "openrouter:openai/gpt-image-2.5-flare": { openRouterModelId: "openai/gpt-image-2.5-flare", milliCredits: 2_000, costCeilingUsd: 0.14, label: "GPT Image 2.5-flare" },
  "openrouter:openai/gpt-image-2.5-sunburst": { openRouterModelId: "openai/gpt-image-2.5-sunburst", milliCredits: 2_000, costCeilingUsd: 0.14, label: "GPT Image 2.5-sunburst" },
  "openrouter:openai/gpt-image-2.6-flare": { openRouterModelId: "openai/gpt-image-2.6-flare", milliCredits: 2_000, costCeilingUsd: 0.14, label: "GPT Image 2.6-flare" },
  "openrouter:bytedance-seed/seedream-4.5": {
    openRouterModelId: "bytedance-seed/seedream-4.5",
    milliCredits: 1_000,
    costCeilingUsd: 0.07,
    label: "Seedream 4.5",
  },
  "openrouter:x-ai/grok-imagine-image-quality": {
    openRouterModelId: "x-ai/grok-imagine-image-quality",
    milliCredits: 1_000,
    costCeilingUsd: 0.07,
    label: "Grok Imagine",
  },
  "openrouter:black-forest-labs/flux.2-pro": {
    openRouterModelId: "black-forest-labs/flux.2-pro",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "FLUX.2 Pro",
  },
  "openrouter:recraft/recraft-v4.1-pro": {
    openRouterModelId: "recraft/recraft-v4.1-pro",
    milliCredits: 3_000,
    costCeilingUsd: 0.22,
    label: "Recraft V4.1 Pro",
  },
  "openrouter:google/gemini-3-pro-image": {
    openRouterModelId: "google/gemini-3-pro-image",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana Pro",
  },
  "openrouter:openai/gpt-image-2.6-sunburst": {
    openRouterModelId: "openai/gpt-image-2.6-sunburst",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "GPT Image 2.6",
  },
  "openrouter:google/gemini-nano-banana-3": {
    openRouterModelId: "google/gemini-nano-banana-3",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana 3",
  },
  "openrouter:google/gemini-nano-banana-2.1": {
    openRouterModelId: "google/gemini-nano-banana-2.1",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana 2.1",
  },
  "openrouter:google/gemini-3.1-flash-image": {
    openRouterModelId: "google/gemini-3.1-flash-image",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana 2",
  },
  "gemini": {
    openRouterModelId: "google/gemini-3-pro-image",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana Pro",
  },
  "gemini-nano-banana-3": {
    openRouterModelId: "google/gemini-nano-banana-3",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana 3",
  },
  "gemini-nano-banana-2.1": {
    openRouterModelId: "google/gemini-nano-banana-2.1",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana 2.1",
  },
  "gemini-3.1-flash-image-preview": {
    openRouterModelId: "google/gemini-3.1-flash-image",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana 2",
  },
  "gemini-3.1-flash-lite-image": {
    openRouterModelId: "google/gemini-3.1-flash-image",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "Nano Banana 2 Lite",
  },
  "openai-2.6": {
    openRouterModelId: "openai/gpt-image-2.6-sunburst",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "GPT Image 2.6",
  },
  "openai-2.5": {
    openRouterModelId: "openai/gpt-image-2.5-sunburst",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "GPT Image 2.5",
  },
  "openai-2.6-flare": {
    openRouterModelId: "openai/gpt-image-2.6-flare",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "GPT Image 2.6 Flare",
  },
  "openai-flare": {
    openRouterModelId: "openai/gpt-image-2.5-flare",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "GPT Image 2.5 Flare",
  },
  "openai-2": {
    openRouterModelId: "openai/gpt-image-2.6-sunburst",
    milliCredits: 2_000,
    costCeilingUsd: 0.14,
    label: "GPT Image 2.6",
  },
};

export const paidModelPrices = (): PaidModelPrice[] =>
  Object.entries(PRICES).map(([requestedModelId, price]) => ({ requestedModelId, ...price }));

export const getPaidModelPrice = (modelId: string, options?: { imageSize?: unknown }): PaidModelPrice | null => {
  modelId = normalizeLegacyModelId(modelId);
  const base = PRICES[modelId];
  const price = base && supportsGeminiTransparentBackground(modelId) && normalizeGeminiImageSize(options?.imageSize) === '4K'
    ? { ...base, milliCredits: 3_000 as const, costCeilingUsd: 0.22 } : base;
  return price ? { requestedModelId: modelId, ...price } : null;
};

export type AiAssistAction =
  | "expand_prompt"
  | "ai_name"
  | "image_analysis"
  | "correction_analysis"
  | "style_extraction"
  | "region_detection"
  | "image_description"
  | "brand_guidelines_image"
  | "brand_guidelines_pdf";

export const AI_ASSIST_MILLICREDITS: Record<AiAssistAction, number> = {
  expand_prompt: 100,
  ai_name: 100,
  image_analysis: 200,
  correction_analysis: 200,
  style_extraction: 200,
  region_detection: 200,
  image_description: 200,
  brand_guidelines_image: 200,
  brand_guidelines_pdf: 500,
};

export function creativePrice(kind: string, params: { layerCount?: number; imageSize: string }) {
  if (!params || !['split_layers', 'edit_object', 'cutout', 'upscale', 'translate'].includes(kind)
    || !(kind === 'upscale' ? ['2K', '4K'] : ['1K', '2K']).includes(params.imageSize)
    || (kind === 'split_layers' && (!Number.isInteger(params.layerCount) || params.layerCount! < 3 || params.layerCount! > 6))) throw new Error('Invalid creative action settings.');
  const count = kind === 'split_layers' ? params.layerCount! : 1;
  const image = getPaidModelPrice('gemini-nano-banana-3', params)!;
  return { milliCredits: count * image.milliCredits, costCeilingUsd: count * image.costCeilingUsd };
}
