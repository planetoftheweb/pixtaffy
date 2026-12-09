import type { BrandLockSettings, BrandLockReferenceRef, BrandLockPayload, Generation, GenerationConfig, BrandColorDefinition, VisualStyleDefinition } from '../types';
import { getBrandGuidelineFonts } from './editActionService';

export const emptyBrandLock = (): BrandLockSettings => ({ enabled: false, includePalette: true, includeFonts: true, referenceIds: [] });
export const isBrandLockModel = (model: string) => model === 'gemini-nano-banana-3' || model === 'openrouter:google/gemini-nano-banana-3';
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
export function normalizeBrandLock(value?: BrandLockSettings): BrandLockSettings {
  if (!value) return emptyBrandLock();
  const refs: BrandLockReferenceRef[] = [];
  for (const ref of value.referenceIds || []) {
    if (!ref || typeof ref.id !== 'string' || !/^[a-z0-9:_-]{1,260}$/i.test(ref.id) || [ref.generationId, ref.versionId, ref.folderId].some(id => id !== undefined && (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id))) || !['generation', 'upload', 'folder', 'deck'].includes(ref.source)) throw new Error('Invalid Brand Lock reference.');
    if (refs.some(r => r.id === ref.id)) continue;
    refs.push({ id: ref.id, source: ref.source, ...(ref.generationId ? { generationId: ref.generationId } : {}), ...(ref.versionId ? { versionId: ref.versionId } : {}), ...(ref.folderId ? { folderId: ref.folderId } : {}) });
  }
  referenceCapacity(refs.length);
  return { enabled: value.enabled === true, includePalette: value.includePalette !== false, includeFonts: value.includeFonts !== false, referenceIds: refs };
}
export function referenceCapacity(count: number, source = 0, mask = 0) {
  const limit = 14 - source - mask;
  if (!Number.isInteger(count) || count < 0 || count > limit) throw new Error(`Nano Banana 3 allows ${limit} brand references for this action, 14 total input images including source and mask. Remove references before continuing.`);
  return { limit, remaining: limit - count };
}
export function activeBrand(config: GenerationConfig, colors: BrandColorDefinition[], styles: VisualStyleDefinition[], designDoc?: string) {
  const style = styles.find(s => s.id === config.visualStyleId);
  return { colors: [...new Set((colors.find(c => c.id === config.colorSchemeId)?.colors || []).map(c => c.toUpperCase()).filter(c => /^#[0-9A-F]{6}$/.test(c)))],
    fonts: [...new Set([...(style?.fonts || []), ...getBrandGuidelineFonts(style?.description, config.customInstructions, designDoc)])] };
}
export function brandLockBlock(settings: BrandLockSettings, colors: string[], fonts: string[]) {
  if (!settings.enabled) return '';
  const palette = [...new Set(colors.map(c => clean(c).toUpperCase()).filter(c => /^#[0-9A-F]{6}$/.test(c)))];
  const names = [...new Set(fonts.map(clean).filter(Boolean))];
  const block = ['Brand Lock:', settings.includePalette && palette.length ? `Use exactly these palette hex colors: ${palette.join(', ')}.` : '',
    settings.includeFonts && names.length ? `Named typography: ${names.join(', ')}. Use these font families for text.` : '',
    'Keep the design system and character identity consistent with every attached brand reference.'].filter(Boolean).join('\n');
  if (block.length > 2000) throw new Error('Brand constraints exceed 2000 characters. Shorten the named fonts.');
  return block;
}
export function appendBrandLock(prompt: string, payload?: BrandLockPayload, max = 50000) {
  if (!payload) return prompt;
  const result = payload.block ? `${prompt}\n\n${payload.block}` : prompt;
  if (result.length > max) throw new Error(`Brand Lock and prompt must fit within ${max} characters.`);
  return result;
}
export function resolveBrandReference(ref: BrandLockReferenceRef, history: Generation[]) {
  const generation = history.find(g => g.id === ref.generationId);
  const version = generation?.versions.find(v => v.id === ref.versionId);
  return generation && version ? { generation, version } : null;
}
// Leave room below the 10 MB callable ceiling for JSON, prompts and context.
export const BRAND_INPUT_BASE64_BUDGET = 9_000_000;
export const BRAND_CALLABLE_BUDGET = 9_500_000;
export const BRAND_REFERENCE_BASE64_BUDGET = 400_000;
export function assertBrandInputBudget(parts: { base64Data: string }[], payload?: unknown) {
  if (parts.reduce((total, part) => total + part.base64Data.length, 0) > BRAND_INPUT_BASE64_BUDGET
    || (payload !== undefined && new TextEncoder().encode(JSON.stringify(payload)).length > BRAND_CALLABLE_BUDGET)) {
    throw new Error('Combined input images and request are too large. Use smaller source/mask images or fewer brand references before spending.');
  }
}
// Reserved cache keys survive history pruning. Scope assets to the current owner.
export const brandUploadCacheKey = (owner: string, id: string) => `__brand_upload__|${owner}|${id}`;
export async function persistBrandUpload(owner: string, ref: BrandLockReferenceRef, blob: Blob,
  cache: { write: (key: string, blob: Blob) => Promise<void>; read: (key: string) => Promise<Blob | null> }) {
  const key = brandUploadCacheKey(owner, ref.id);
  await cache.write(key, blob);
  if (!(await cache.read(key))) throw new Error('Could not save the brand reference on this device. Free browser storage and try again.');
  return normalizeBrandLock({ ...emptyBrandLock(), referenceIds: [ref] }).referenceIds[0];
}
export async function downscaleBrandReference(blob: Blob) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) throw new Error('Choose a PNG, JPEG or WebP reference.');
  const image = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Reference preparation is unavailable.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    let mimeType = 'image/png';
    let base64Data = canvas.toDataURL(mimeType).split(',')[1];
    // Keep small transparent references lossless. Flatten larger assets onto white
    // before JPEG encoding; progressively shrink until all fourteen can fit.
    if (base64Data.length > BRAND_REFERENCE_BASE64_BUDGET) {
      context.globalCompositeOperation = 'destination-over'; context.fillStyle = '#FFFFFF';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.globalCompositeOperation = 'source-over';
      mimeType = 'image/jpeg';
      base64Data = canvas.toDataURL(mimeType, 0.8).split(',')[1];
      while (base64Data.length > BRAND_REFERENCE_BASE64_BUDGET && Math.max(canvas.width, canvas.height) > 256) {
        const smaller = document.createElement('canvas');
        smaller.width = Math.max(1, Math.round(canvas.width * 0.75)); smaller.height = Math.max(1, Math.round(canvas.height * 0.75));
        const scaled = smaller.getContext('2d');
        if (!scaled) throw new Error('Reference preparation is unavailable.');
        scaled.drawImage(canvas, 0, 0, smaller.width, smaller.height);
        canvas.width = smaller.width; canvas.height = smaller.height;
        context.drawImage(smaller, 0, 0);
        base64Data = canvas.toDataURL(mimeType, 0.8).split(',')[1];
      }
    }
    if (!base64Data || base64Data.length > BRAND_REFERENCE_BASE64_BUDGET) throw new Error('Reference is too large after downscaling. Choose a smaller image.');
    return { mimeType, base64Data };
  } finally { image.close(); }
}
export async function prepareBrandLock(settings: BrandLockSettings, colors: string[], fonts: string[], resolve: (ref: BrandLockReferenceRef) => Promise<Blob>, source = 0, mask = 0): Promise<BrandLockPayload | undefined> {
  if (!settings.enabled) return undefined;
  referenceCapacity(settings.referenceIds.length, source, mask);
  const block = brandLockBlock(settings, colors, fonts);
  const references = [];
  for (const ref of settings.referenceIds) references.push(await downscaleBrandReference(await resolve(ref)));
  assertBrandInputBudget(references);
  return { block, references };
}
// CIELAB Delta E 76. Sample at 64px, quantize in 16-step RGB buckets and
// ignore buckets below 3% coverage. Neutral backgrounds (chroma RGB <= 16)
// and transparent pixels are tolerated. Delta E <= 18 tolerates antialiasing.
const lab = (rgb: number[]) => {
  const [r, g, b] = rgb.map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
  const f = (v: number) => v > .008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116;
  const x = f((r * .4124 + g * .3576 + b * .1805) / .95047), y = f(r * .2126 + g * .7152 + b * .0722), z = f((r * .0193 + g * .1192 + b * .9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
};
const rgbHex = (rgb: number[]) => '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
export function checkPalettePixels(pixels: ArrayLike<number>, palette: string[]) {
  const colors = palette.filter(c => /^#[0-9a-f]{6}$/i.test(c)).map(hex => ({ hex: hex.toUpperCase(), lab: lab([1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))) }));
  if (!colors.length) return { status: 'unavailable' as const };
  const buckets = new Map<string, { sum: number[]; count: number }>();
  let total = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    total++;
    const rgb = [pixels[i], pixels[i + 1], pixels[i + 2]];
    if (Math.max(...rgb) - Math.min(...rgb) <= 16) continue;
    const key = rgb.map(v => Math.floor(v / 16)).join(',');
    const bucket = buckets.get(key) || { sum: [0, 0, 0], count: 0 };
    bucket.count++; rgb.forEach((v, c) => { bucket.sum[c] += v; }); buckets.set(key, bucket);
  }
  for (const bucket of [...buckets.values()].sort((a, b) => b.count - a.count)) {
    if (bucket.count / total < .03) continue;
    const rgb = bucket.sum.map(v => v / bucket.count), sample = lab(rgb);
    const nearest = colors.map(c => ({ ...c, distance: Math.hypot(...c.lab.map((v, i) => v - sample[i])) })).sort((a, b) => a.distance - b.distance)[0];
    if (nearest.distance > 18) return { status: 'off-palette' as const, hex: rgbHex(rgb), nearest: nearest.hex };
  }
  return { status: 'on-palette' as const };
}
export async function checkPaletteBlob(blob: Blob, colors: string[]) {
  const image = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas'); const scale = 64 / Math.max(image.width, image.height);
    canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d'); if (!context) throw new Error('Palette check is unavailable.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return checkPalettePixels(context.getImageData(0, 0, canvas.width, canvas.height).data, colors);
  } finally { image.close(); }
}
