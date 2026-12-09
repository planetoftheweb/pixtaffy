import { httpsCallable } from 'firebase/functions';
import { functions, ensureAppCheckToken } from './firebase';
import type { CreativeActionRequest, CreativeActionResult, CreativeActionRoute, GenerationLayerSet } from '../types';
import { getLayerBlob } from './imageCache';
import { alphaBounds, layersToBuildSteps } from './layerService';

export async function runCreativeAction({ route, request, signal }: { route: CreativeActionRoute; request: CreativeActionRequest; signal: AbortSignal }): Promise<CreativeActionResult | 'cancelled'> {
  if (signal.aborted) return 'cancelled';
  // Cancellation stops delivery to this caller. The server and its billing continue.
  return new Promise((resolve, reject) => {
    const cancel = () => resolve('cancelled' as const);
    signal.addEventListener('abort', cancel, { once: true });
    (async () => {
      await ensureAppCheckToken();
      if (signal.aborted) return 'cancelled' as const;
      const callable = httpsCallable<CreativeActionRequest, CreativeActionResult>(functions,
        route === 'credits' ? 'creativeActionWithCredits' : 'creativeActionWithUserKey', { timeout: 540000 });
      return (await callable(request)).data;
    })().then(result => resolve(signal.aborted ? 'cancelled' : result), reject)
      .finally(() => signal.removeEventListener('abort', cancel));
  });
}
export async function prepareCreativeSource(blob: Blob) {
  const image = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image preparation is unavailable.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/png').split(',')[1];
    if (data.length > 7_500_000) throw new Error('Image too large. Try a smaller image.');
    return { source: { base64Data: data, mimeType: 'image/png' }, width: image.width, height: image.height, baseWidth: canvas.width, baseHeight: canvas.height,
      imageSize: (Math.max(image.width, image.height) <= 1280 ? '1K' : '2K') as '1K' | '2K' };
  } finally { image.close(); }
}
export async function buildStepsFromLayerSet(generationId: string, versionId: string, set: GenerationLayerSet) {
  const bounds: Record<string, ReturnType<typeof alphaBounds>> = {};
  for (const layer of set.layers.filter(layer => layer.visible && layer.role !== 'background')) {
    const image = await createImageBitmap(await getLayerBlob(generationId, versionId, layer));
    try {
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Layer pixels could not be read.');
      context.drawImage(image, 0, 0);
      bounds[layer.id] = alphaBounds(context.getImageData(0, 0, image.width, image.height).data, image.width, image.height);
    } finally { image.close(); }
  }
  return { steps: layersToBuildSteps(set.layers, bounds), skipped: Object.values(bounds).filter(b => !b).length };
}
