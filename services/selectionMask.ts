export interface SelectionPoint { x: number; y: number }
export interface BrushStroke { points: SelectionPoint[]; radius: number }
export function matchedSelectionDimensions(width: number, height: number) {
  if (![width, height].every(n => Number.isInteger(n) && n > 0)) throw new Error('Invalid image dimensions.');
  const scale = Math.min(1, 2048 / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
export function rasterizeSelection(width: number, height: number, strokes: BrushStroke[]): Uint8Array {
  const matched = matchedSelectionDimensions(width, height);
  if (matched.width !== width || matched.height !== height) throw new Error('Downscale the base and mask together first.');
  const pixels = new Uint8Array(width * height);
  for (const stroke of strokes) {
    if (!Number.isFinite(stroke.radius) || stroke.radius <= 0 || stroke.radius > 2048) throw new Error('Invalid brush radius.');
    for (const point of stroke.points) {
      if (![point.x, point.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) throw new Error('Invalid selection point.');
    }
    for (let i = 0; i < stroke.points.length; i++) {
      const a = stroke.points[Math.max(0, i - 1)], b = stroke.points[i];
      const ax = a.x * width, ay = a.y * height, bx = b.x * width, by = b.y * height;
      const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy, r = stroke.radius;
      for (let y = Math.max(0, Math.floor(Math.min(ay, by) - r)); y < Math.min(height, Math.ceil(Math.max(ay, by) + r)); y++) {
        for (let x = Math.max(0, Math.floor(Math.min(ax, bx) - r)); x < Math.min(width, Math.ceil(Math.max(ax, bx) + r)); x++) {
          const t = length ? Math.max(0, Math.min(1, ((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / length)) : 0;
          if ((x + 0.5 - ax - t * dx) ** 2 + (y + 0.5 - ay - t * dy) ** 2 <= r * r) pixels[y * width + x] = 255;
        }
      }
    }
  }
  return pixels;
}
/** Encode without antialiasing: every color channel is exactly zero or 255. */
export function selectionMaskPng(width: number, height: number, strokes: BrushStroke[]): string {
  const pixels = rasterizeSelection(width, height, strokes);
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Mask preparation is unavailable.');
  const image = context.createImageData(width, height);
  for (let i = 0; i < pixels.length; i++) {
    image.data[i * 4] = image.data[i * 4 + 1] = image.data[i * 4 + 2] = pixels[i]; image.data[i * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}
