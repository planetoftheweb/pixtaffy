import type { GenerationLayer, GenerationLayerSet, Generation, BuildStep } from '../types';
import { getSafeAspectRatioForModel } from './aspectRatioService';

export const compositeOrder = (layers: GenerationLayer[], soloId?: string | null): GenerationLayer[] =>
  layers.filter(layer => soloId ? layer.id === soloId : layer.visible).sort((a, b) => a.order - b.order);
export const reorderLayers = (layers: GenerationLayer[], id: string, targetIndex: number): GenerationLayer[] => {
  const ordered = [...layers].sort((a, b) => a.order - b.order);
  const index = ordered.findIndex(layer => layer.id === id);
  if (index < 0) return layers;
  const [layer] = ordered.splice(index, 1);
  ordered.splice(Math.max(0, Math.min(ordered.length, targetIndex)), 0, layer);
  return ordered.map((item, order) => ({ ...item, order }));
};
export const renameLayer = (layers: GenerationLayer[], id: string, name: string): GenerationLayer[] =>
  layers.map(layer => layer.id === id ? { ...layer, name: name.trim().slice(0, 80) || layer.name } : layer);
export const sanitizeLayerFilename = (name: string): string => name.replace(/[^a-z0-9._-]+/gi, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'layer';
export interface AlphaBounds { x: number; y: number; width: number; height: number }
export function alphaBounds(rgba: ArrayLike<number>, width: number, height: number, threshold = 16): AlphaBounds | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || rgba.length < width * height * 4) return null;
  const cutoff = Math.max(1, Math.min(255, threshold));
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (rgba[(y * width + x) * 4 + 3] >= cutoff) {
      left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
  }
  return right < 0 ? null : { x: left / width, y: top / height, width: (right - left + 1) / width, height: (bottom - top + 1) / height };
}
export function layersToBuildSteps(layers: GenerationLayer[], bounds: Record<string, AlphaBounds | null>): BuildStep[] {
  return compositeOrder(layers).filter(layer => layer.role !== 'background' && bounds[layer.id]).map(layer => {
    const b = bounds[layer.id]!;
    return { id: `layer-${layer.id}`, label: layer.name, shapes: [{ kind: 'poly', op: 'add', points: [
      { x: b.x, y: b.y }, { x: b.x + b.width, y: b.y }, { x: b.x + b.width, y: b.y + b.height }, { x: b.x, y: b.y + b.height },
    ] }] };
  });
}

// Explicit whitelist keeps raw image bytes and session-only solo out of history.
export function normalizeLayerSet(value: GenerationLayerSet | undefined): GenerationLayerSet | undefined {
  if (!value || !Array.isArray(value.layers) || value.layers.length < 3 || value.layers.length > 6
    || !Number.isFinite(value.sourceWidth) || value.sourceWidth <= 0 || !Number.isFinite(value.sourceHeight) || value.sourceHeight <= 0) return undefined;
  const layers = value.layers.filter(layer => layer && typeof layer.imageUrl === 'string' && /^https:\/\//.test(layer.imageUrl)
    && layer.mimeType === 'image/png' && typeof layer.id === 'string');
  if (layers.length !== value.layers.length) return undefined;
  return { sourceWidth: value.sourceWidth, sourceHeight: value.sourceHeight, createdAt: value.createdAt,
    layers: layers.map((layer, i) => ({ id: layer.id, name: String(layer.name || `Layer ${i + 1}`).slice(0, 80), order: Number.isFinite(layer.order) ? layer.order : i,
      visible: layer.visible !== false, role: layer.role === 'background' ? 'background' : 'foreground', index: layer.index,
      imageUrl: layer.imageUrl, storagePath: layer.storagePath, width: layer.width, height: layer.height, mimeType: 'image/png' })) };
}

// The source raster is shared; the new version owns independent layer metadata.
export function applyLayerSet(generation: Generation, sourceId: string, set: GenerationLayerSet, id = crypto.randomUUID(), createVersion = false): Generation {
  const source = generation.versions.find(version => version.id === sourceId);
  if (!source) throw new Error('The source version is unavailable.');
  if (source.type === 'layers' && !createVersion) return { ...generation, versions: generation.versions.map(version => version.id === sourceId ? { ...version, layers: set } : version) };
  const version = { ...source, id, number: Math.max(...generation.versions.map(v => v.number)) + 1, label: 'Layers',
    type: 'layers' as const, timestamp: Date.now(), parentVersionId: sourceId, layers: structuredClone(set) };
  return { ...generation, versions: [...generation.versions, version], currentVersionIndex: generation.versions.length };
}
export function undoLayerVersion(generation: Generation, versionId: string): Generation {
  const version = generation.versions.find(v => v.id === versionId);
  if (version?.type !== 'layers') return generation;
  const versions = generation.versions.filter(v => v.id !== versionId);
  return { ...generation, versions, currentVersionIndex: Math.max(0, versions.findIndex(v => v.id === version.parentVersionId)) };
}

export function applyEditResult(generation: Generation, sourceId: string, output: import('../types').CreativeActionOutput,
  metadata: NonNullable<import('../types').GenerationVersion['editMetadata']>, id = crypto.randomUUID()): Generation {
  const source = generation.versions.find(v => v.id === sourceId);
  if (!source) throw new Error('The source version is unavailable.');
  if (!Number.isSafeInteger(output.width) || !Number.isSafeInteger(output.height) || output.width <= 0 || output.height <= 0) {
    throw new Error('The result dimensions are invalid.');
  }
  const sourceRatio = (source.aspectRatio || generation.config?.aspectRatio || '').match(/^(\d+):(\d+)$/);
  const sourceWidth = Number(sourceRatio?.[1]), sourceHeight = Number(sourceRatio?.[2]);
  // Keep the intended canvas ratio across size changes and pixel rounding.
  const keepsCanvas = metadata.action === 'upscale'
    || Math.abs(output.width - output.height * sourceWidth / sourceHeight) <= 1;
  const aspectRatio = getSafeAspectRatioForModel('gemini-nano-banana-3',
    sourceRatio && keepsCanvas ? sourceRatio[0] : `${output.width}:${output.height}`, []);
  const version: import('../types').GenerationVersion = { id, number: Math.max(...generation.versions.map(v => v.number)) + 1,
    label: metadata.action === 'translate' ? (metadata.language === 'zh-Hans' || metadata.language === 'zh-Hant' ? metadata.language : metadata.language?.toUpperCase()) : metadata.action === 'upscale' ? 'Upscaled' : metadata.action === 'cutout' ? 'Cutout' : 'Edit', timestamp: Date.now(), type: 'refinement',
    imageData: '', imageUrl: output.imageUrl, imageStoragePath: output.storagePath, mimeType: output.mimeType,
    aspectRatio, parentVersionId: sourceId, modelId: 'gemini-nano-banana-3',
    hasAlpha: output.hasAlpha === true, editMetadata: { ...metadata } };
  return { ...generation, versions: [...generation.versions, version], currentVersionIndex: generation.versions.length };
}
export function undoEditVersion(generation: Generation, versionId: string): Generation {
  const version = generation.versions.find(v => v.id === versionId);
  if (!version?.editMetadata) return undoLayerVersion(generation, versionId);
  const versions = generation.versions.filter(v => v.id !== versionId);
  return { ...generation, versions, currentVersionIndex: Math.max(0, versions.findIndex(v => v.id === version.parentVersionId)) };
}
