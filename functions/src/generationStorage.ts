import { randomUUID } from 'node:crypto';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError } from 'firebase-functions/v2/https';
import sharp from 'sharp';

// Reference outputs use URLs so PNG encoding cannot exceed callable JSON limits.
export async function storeReferenceGeneration(uid: string, base64Data: string, mimeType: string, bucket = getStorage().bucket()) {
  try {
    if (!uid || /[/\\\x00-\x1f]/.test(uid)) throw new Error('Invalid storage identity');
    const input = Buffer.from(base64Data, 'base64');
    const image = sharp(input, { limitInputPixels: 40_000_000 });
    const metadata = await image.metadata();
    const bytes = metadata.format === 'png' && mimeType === 'image/png' ? input : await image.png().toBuffer();
    const { width, height, hasAlpha } = await sharp(bytes).metadata();
    await sharp(bytes).stats();
    if (!width || !height) throw new Error('Missing dimensions');
    const storagePath = `users/${uid}/history/${randomUUID()}/${randomUUID()}-reference.png`;
    const token = randomUUID();
    await bucket.file(storagePath).save(bytes, {
      resumable: false, preconditionOpts: { ifGenerationMatch: 0 }, contentType: 'image/png',
      metadata: { metadata: { firebaseStorageDownloadTokens: token } },
    });
    return { imageUrl: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(storagePath)}?alt=media&token=${token}`,
      storagePath, mimeType: 'image/png', width, height, hasAlpha: !!hasAlpha };
  } catch {
    // SDK errors may contain request bodies or authorization. Never forward them.
    throw new HttpsError('internal', 'The generated image could not be stored safely. Please try again.');
  }
}
