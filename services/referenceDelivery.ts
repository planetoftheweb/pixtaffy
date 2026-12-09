import type { GeneratedImage } from '../types';

export function isOwnedStoredGeneration(image: Partial<GeneratedImage> | undefined, uid: string | undefined): boolean {
  if (!uid || !image?.storagePath || image.mimeType !== 'image/png') return false;
  try {
    const url = new URL(image.imageUrl || '');
    const match = url.pathname.match(/^\/v0\/b\/[^/]+\/o\/(.+)$/);
    const path = match && decodeURIComponent(match[1]);
    return url.protocol === 'https:' && url.hostname === 'firebasestorage.googleapis.com'
      && path === image.storagePath && path.startsWith(`users/${uid}/history/`)
      && !path.split('/').some(part => part === '..' || part === '.');
  } catch { return false; }
}

// Called only after history persistence. A blocked download cannot lose a billed version.
export async function cacheStoredGeneration(image: Partial<GeneratedImage>, generationId: string, versionId: string,
  cache: (generationId: string, versionId: string, blob: Blob) => Promise<unknown>, download: typeof fetch = fetch): Promise<void> {
  if (!image.storagePath || !image.imageUrl) return;
  try {
    const response = await download(image.imageUrl);
    if (response.ok) await cache(generationId, versionId, await response.blob());
  } catch { /* The durable URL remains available for a later download. */ }
}
