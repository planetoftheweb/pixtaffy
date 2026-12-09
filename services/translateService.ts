import type { BrandLockPayload, CreativeActionRequest, CreativeActionRoute } from '../types';
import { appendBrandLock, assertBrandInputBudget, referenceCapacity } from './brandLockService';

export const SUGGESTED_LANGUAGES = ['es', 'fr', 'de', 'pt', 'ja', 'zh-Hans'] as const;
export const TRANSLATE_LANGUAGES = [
  ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['pt', 'Portuguese'], ['ja', 'Japanese'], ['zh-Hans', 'Chinese Simplified'],
  ['en', 'English'], ['ar', 'Arabic'], ['bn', 'Bengali'], ['cs', 'Czech'], ['da', 'Danish'], ['nl', 'Dutch'], ['fi', 'Finnish'],
  ['el', 'Greek'], ['he', 'Hebrew'], ['hi', 'Hindi'], ['hu', 'Hungarian'], ['id', 'Indonesian'], ['it', 'Italian'], ['ko', 'Korean'],
  ['ms', 'Malay'], ['no', 'Norwegian'], ['pl', 'Polish'], ['ro', 'Romanian'], ['ru', 'Russian'], ['sv', 'Swedish'], ['th', 'Thai'],
  ['tr', 'Turkish'], ['uk', 'Ukrainian'], ['vi', 'Vietnamese'], ['zh-Hant', 'Chinese Traditional'],
].map(([code, name]) => ({ code, name }));
export function filterTranslateLanguages(search: string) {
  const query = search.trim().toLocaleLowerCase();
  return TRANSLATE_LANGUAGES.filter(language => `${language.code} ${language.name}`.toLocaleLowerCase().includes(query));
}
export function parseGlossary(value: string): string[] {
  if (value.length > 500) throw new Error('Use at most 500 glossary characters.');
  const terms = [...new Set(value.split(/[,\n]/).map(term => term.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()).filter(Boolean))];
  if (terms.length > 30) throw new Error('Use at most 30 glossary terms.');
  return terms;
}
export function buildTranslatePrompt(language: string, glossary: string[], lock?: BrandLockPayload): string {
  if (!TRANSLATE_LANGUAGES.some(item => item.code === language)) throw new Error('Choose a supported target language.');
  const terms = parseGlossary(glossary.join('\n'));
  return appendBrandLock(`Translate all visible slide text into ${language}. Preserve the layout, positions, fonts, font sizes, colors, imagery and canvas composition. Fit the translated text into the original text areas. Keep these glossary terms verbatim and untranslated: ${terms.map(term => JSON.stringify(term)).join(', ') || '(none)'}. Return exactly one full-canvas image.`, lock, 2000);
}
export const TRANSLATE_CONSTRAINTS_MAX = 2000;
export function translateConstraints(lock?: BrandLockPayload): string | undefined {
  const constraints = lock?.block?.trim();
  if (constraints && constraints.length > TRANSLATE_CONSTRAINTS_MAX) throw new Error('Brand Lock constraints are too long for translation. Use at most 2000 characters.');
  return constraints || undefined;
}
export interface TranslateItem { generationId: string; versionId: string; imageSize: '1K' | '2K' }
export interface TranslateRow extends TranslateItem { language: string; idempotencyKey: string; state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; detail?: string }
export function translateRows(items: TranslateItem[], languages: string[], batchId: string): TranslateRow[] {
  if (!items.length || !languages.length || items.length * languages.length > 20) throw new Error('Choose 1 to 20 translations per batch. Credits allow 20 requests per hour; earlier requests also count.');
  return items.flatMap((item, index) => languages.map(language => {
    if (!TRANSLATE_LANGUAGES.some(candidate => candidate.code === language)) throw new Error('Choose a supported target language.');
    return { ...item, language, idempotencyKey: `${batchId}-${index}-${language}`, state: 'queued' as const };
  }));
}
export function buildTranslateRequest(row: TranslateRow, source: CreativeActionRequest['source'], route: CreativeActionRoute,
  glossary: string[], lock?: BrandLockPayload): CreativeActionRequest {
  referenceCapacity(lock?.references.length || 0, 1);
  buildTranslatePrompt(row.language, glossary);
  const constraints = translateConstraints(lock);
  const request: CreativeActionRequest = { kind: 'translate', route, idempotencyKey: row.idempotencyKey,
    generationId: row.generationId, versionId: row.versionId, source,
    params: { imageSize: row.imageSize, language: row.language, glossary: parseGlossary(glossary.join('\n')), ...(constraints ? { constraints } : {}) },
    ...(lock?.references.length ? { references: lock.references } : {}),
  };
  assertBrandInputBudget([source, ...(lock?.references || [])], request);
  return request;
}
export function safeTranslateFailure(error: unknown): string {
  const code = String((error as { code?: string })?.code || '').replace('functions/', '');
  return code === 'resource-exhausted' ? 'Credit balance or request limit reached. Try a smaller batch later.'
    : code === 'deadline-exceeded' ? 'The provider timed out. Retry later.'
    : code === 'unauthenticated' ? 'Sign in with credits or your own Gemini key.'
    : 'Translation failed. Your other results are kept. Retry this image later.';
}
export async function runTranslateBatch<T>({ rows, signal, execute, onResult, onProgress }: {
  rows: TranslateRow[]; signal: AbortSignal; execute: (row: TranslateRow) => Promise<T | 'cancelled'>;
  onResult: (row: TranslateRow, result: T) => Promise<void>; onProgress: (rows: TranslateRow[]) => void;
}): Promise<TranslateRow[]> {
  const work = rows.map(row => ({ ...row }));
  const publish = () => onProgress(work.map(row => ({ ...row })));
  const cancel = () => { for (const row of work) if (row.state === 'queued' || row.state === 'running') row.state = 'cancelled'; publish(); };
  signal.addEventListener('abort', cancel, { once: true });
  let next = 0;
  let delivery = Promise.resolve();
  async function worker() {
    while (!signal.aborted && next < work.length) {
      const row = work[next++]; row.state = 'running'; publish();
      try {
        const result = await execute(row);
        if (signal.aborted || result === 'cancelled') { row.state = 'cancelled'; continue; }
        const apply = delivery.then(async () => {
          if (signal.aborted) { row.state = 'cancelled'; return; }
          await onResult(row, result as T); row.state = 'done';
        });
        delivery = apply.catch(() => {}); await apply;
      } catch (error) {
        if (signal.aborted) row.state = 'cancelled';
        else { row.state = 'failed'; row.detail = safeTranslateFailure(error); }
      } finally { publish(); }
    }
  }
  try { if (signal.aborted) cancel(); else await Promise.all([worker(), worker()]); }
  finally { signal.removeEventListener('abort', cancel); }
  return work;
}
