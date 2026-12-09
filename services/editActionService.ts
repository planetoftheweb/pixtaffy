export type EditTarget = { kind: 'tap'; x: number; y: number } | { kind: 'describe'; text: string };
export type ObjectEdit = { action: 'edit'; text: string } | { action: 'recolor'; hex: string } | { action: 'font'; font: string } | { action: 'remove' };
export function sanitizeEditText(value: string, max = 1000): string {
  if (typeof value !== 'string') throw new Error('Enter an edit description.');
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  if (!text || text.length > max) throw new Error(`Enter between 1 and ${max} characters.`);
  return text;
}
export function buildObjectEditPrompt(target: EditTarget, edit: ObjectEdit): string {
  let selection: string;
  if (target.kind === 'tap') {
    if (![target.x, target.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) throw new Error('Select a point inside the image.');
    selection = `the object at normalized coordinates (${target.x}, ${target.y})`;
  } else selection = sanitizeEditText(target.text, 300);
  let instruction: string;
  switch (edit.action) {
    case 'recolor': {
      const hex = edit.hex.toUpperCase();
      if (!/^#[0-9A-F]{6}$/.test(hex)) throw new Error('Choose a six-digit hex color.');
      instruction = `Recolor to exactly ${hex}`; break;
    }
    case 'font': instruction = `Restyle the text using the font "${sanitizeEditText(edit.font, 100)}"`; break;
    case 'remove': instruction = 'Remove the selected object and naturally fill the background'; break;
    case 'edit': instruction = sanitizeEditText(edit.text); break;
  }
  return `Target: ${selection}. ${instruction}. Preserve everything outside the target, including composition, dimensions and colors.`;
}

export const creativeActionPriceLabel = (route: 'credits' | 'key' | null, size: '1K' | '2K' | '4K') =>
  route === 'key' ? (size === '1K' ? '$0.0336' : size === '2K' ? '$0.0504' : '$0.113') : `${size === '4K' ? 3 : 2} credits`;

// Brand guideline analysis stores typography in visual style descriptions.
// Read explicit font labels only, keeping unrelated art direction out of the picker.
export function getBrandGuidelineFonts(...guidelines: (string | undefined)[]): string[] {
  const fonts = new Set<string>();
  for (const text of guidelines) {
    for (const match of Array.from((text || '').matchAll(/(?:^|[\n.;])\s*(?:(?:primary|secondary|heading|body|brand)\s+)?(?:fonts?|font[- ]famil(?:y|ies)|typefaces?)\s*:\s*([^\n.;]+)/gi))) {
      for (const value of match[1].split(/[,|]/)) {
        const font = value.trim().replace(/^["']|["']$/g, '').trim();
        if (font && font.length <= 100 && !/[\u0000-\u001f\u007f-\u009f<>]/.test(font)) fonts.add(font);
      }
    }
  }
  return Array.from(fonts);
}
