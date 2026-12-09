import { isSupportedSourceAspect, SUPPORTED_SOURCE_ASPECT_MESSAGE } from '../utils/geminiImageCapabilities';
import { BrandLockControl, type BrandLockControlProps } from './BrandLockControl';
import { assertBrandInputBudget, appendBrandLock, checkPaletteBlob, type checkPalettePixels, referenceCapacity } from '../services/brandLockService';
import type { BrandLockPayload } from '../types';
import React, { useEffect, useRef, useState } from 'react';
import { MousePointer2, Paintbrush, Scissors, Trash2, X } from 'lucide-react';
import { Tip } from './settings/Tip';
import { SelectionOverlay, type SelectionState } from './SelectionOverlay';
import { buildObjectEditPrompt, creativeActionPriceLabel, sanitizeEditText, type ObjectEdit } from '../services/editActionService';
import { selectionMaskPng } from '../services/selectionMask';
import { prepareCreativeSource, runCreativeAction } from '../services/creativeActionService';
import { getVersionOriginalBlob } from '../services/batchExportService';
import { creativeJobStore } from '../services/creativeJobStore';
import type { CreativeActionRequest, CreativeActionResult, CreativeActionRoute, Generation, GenerationVersion } from '../types';

export type CreativeResultHandler = (generationId: string, versionId: string, result: CreativeActionResult, metadata: NonNullable<GenerationVersion['editMetadata']>) => Promise<void>;
export function EditPanel({ children, generation, version, route, onResult, onClose, colors = [], fonts = [], brandLockControl, prepareBrandLock, headerActions, execute = runCreativeAction }: {
  brandLockControl?: BrandLockControlProps; prepareBrandLock?: (source?: number, mask?: number) => Promise<BrandLockPayload | undefined>;
  children: React.ReactNode; headerActions?: React.ReactNode; generation: Generation; version: GenerationVersion; route: CreativeActionRoute | null;
  onResult?: CreativeResultHandler; onClose: () => void; colors?: string[]; fonts?: string[]; execute?: typeof runCreativeAction;
}) {
  const [mode, setMode] = useState('Whole image');
  const [paletteCheck, setPaletteCheck] = useState<ReturnType<typeof checkPalettePixels> | null>(null);
  useEffect(() => {
    let active = true; setPaletteCheck(null);
    if (brandLockControl?.settings.enabled && colors.length) void getVersionOriginalBlob(generation.id, version).then(blob => checkPaletteBlob(blob, colors)).then(result => { if (active) setPaletteCheck(result); }).catch(() => {});
    return () => { active = false; };
  }, [generation.id, version.id, brandLockControl?.settings.enabled, colors.join(',')]);

  const [selection, setSelection] = useState<SelectionState>({ point: null, strokes: [] });
  const [brush, setBrush] = useState(false), [target, setTarget] = useState(''), [text, setText] = useState('');
  const [alignment, setAlignment] = useState<'centered' | 'canvas'>('canvas');
  const [aspectSupported, setAspectSupported] = useState(true);
  const [sourceSize, setSourceSize] = useState<'1K' | '2K'>('2K');
  useEffect(() => { let active = true; void getVersionOriginalBlob(generation.id, version).then(createImageBitmap).then(image => { if (active) { setSourceSize(Math.max(image.width, image.height) <= 1280 ? '1K' : '2K'); setAspectSupported(isSupportedSourceAspect(image.width, image.height)); } image.close(); }).catch(() => {}); return () => { active = false; }; }, [generation.id, version.id]);
  const [font, setFont] = useState('Mona Sans'), [message, setMessage] = useState(''), [running, setRunning] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  useEffect(() => { panelRef.current?.focus(); }, []);
  const controller = useRef<AbortController | null>(null), requestRef = useRef<CreativeActionRequest | null>(null);
  const [retryable, setRetryable] = useState(false);
  useEffect(() => () => { controller.current?.abort(); }, []);
  const selected = mode === 'Select' ? !!selection.point || selection.strokes.length > 0 : mode === 'Describe' && !!target.trim();
  const price = creativeActionPriceLabel(route, sourceSize);
  const gate = !route ? 'Sign in to edit with Nano Banana 3. Add your Gemini key for brush masks and cutouts.' : route === 'credits' && mode === 'Select' && selection.strokes.length > 0 ? 'Brush masks need your own Gemini key in Settings.' : '';
  const aspectBlocked = (label: string) => !aspectSupported && (['Apply edit', 'Remove', 'Apply font', 'Fix colors', 'Retry'].includes(label) || label.startsWith('Recolor ') || label === 'Cut out' && alignment !== 'centered');
  const button = (label: string, title: string, body: string, action: () => void, icon?: React.ReactNode) => <span key={label} className="relative inline-flex">
    <button type="button" aria-label={label} aria-describedby="edit-action-help" aria-disabled={aspectBlocked(label)} className="min-h-11 min-w-11 rounded-lg border border-slate-300 dark:border-slate-600 px-3 text-[12px] font-semibold hover:bg-teal-500/15 focus-visible:ring-2 focus-visible:ring-teal-500" onClick={() => { if (!aspectBlocked(label)) action(); }}>{icon || label}</button>
    <Tip title={title} text={aspectBlocked(label) ? SUPPORTED_SOURCE_ASPECT_MESSAGE : body} side="top" />
  </span>;
  const perform = async (edit: ObjectEdit | { action: 'cutout' }, retry = false) => {
    if (!aspectSupported && !(edit.action === 'cutout' && alignment === 'centered')) { setMessage(SUPPORTED_SOURCE_ASPECT_MESSAGE); return; }
    if (gate && !(edit.action === 'cutout' && route === 'key')) { setMessage(gate); return; }
    if (edit.action === 'cutout' && mode === 'Select' && selection.strokes.length) { setMessage('For cutouts, tap or describe an object. A brush mask preserves the area outside its selection.'); return; }
    if (edit.action === 'cutout' && route !== 'key') { setMessage('Cutouts need your own Gemini key in Settings. Native transparency is unavailable on credits.'); return; }
    if (!selected && edit.action !== 'cutout' && !(edit.action === 'recolor' && paletteCheck?.status === 'off-palette')) { setMessage('Tap, brush or describe an object first.'); return; }
    if (brandLockControl?.settings.enabled) {
      if (edit.action === 'cutout') { setMessage('Brand Lock does not apply to cutouts. Turn it off before running a cutout.'); return; }
      const mask = mode === 'Select' && selection.strokes.length > 0;
      try { referenceCapacity(brandLockControl.settings.referenceIds.length, 1, mask ? 1 : 0); }
      catch (error) { setMessage((error as Error).message); return; }
    }
    if (!retry) requestRef.current = null;
    const abort = new AbortController(); controller.current = abort; setRunning(true); setMessage('Nano Banana 3 is working…'); setRetryable(false);
    const key = `${generation.id}:${version.id}:edit`;
    try {
      let request = retry ? requestRef.current : null;
      if (!request) {
        const lock = await prepareBrandLock?.(1, mode === 'Select' && selection.strokes.length ? 1 : 0);
        const prepared = await prepareCreativeSource(await getVersionOriginalBlob(generation.id, version));
        if (!isSupportedSourceAspect(prepared.width, prepared.height) && !(edit.action === 'cutout' && alignment === 'centered')) throw new Error(SUPPORTED_SOURCE_ASPECT_MESSAGE);
        const editTarget = mode === 'Select' && selection.point ? { kind: 'tap' as const, ...selection.point } : { kind: 'describe' as const, text: edit.action === 'recolor' && paletteCheck?.status === 'off-palette' && !selected ? `all regions colored ${paletteCheck.hex}` : mode === 'Select' && selection.strokes.length ? 'the white region of the supplied binary mask' : mode === 'Describe' ? target : 'the main subject' };
        const job = creativeJobStore.begin(key, false, edit.action);
        request = { kind: edit.action === 'cutout' ? 'cutout' : 'edit_object', route: route!, idempotencyKey: job.idempotencyKey,
          generationId: generation.id, versionId: version.id, source: prepared.source, params: { imageSize: prepared.imageSize,
            action: edit.action, target: editTarget.kind === 'tap' ? `(${editTarget.x}, ${editTarget.y})` : sanitizeEditText(editTarget.text, 300),
            prompt: edit.action === 'cutout' ? `Isolate ${editTarget.kind === 'tap' ? `the object at normalized coordinates (${editTarget.x}, ${editTarget.y})` : editTarget.text} on a transparent background.` : buildObjectEditPrompt(editTarget, edit),
            ...(edit.action === 'cutout' ? { alignment } : {}),
            ...(mode === 'Select' && selection.strokes.length && edit.action !== 'cutout' ? { mask: { base64Data: selectionMaskPng(prepared.baseWidth, prepared.baseHeight, selection.strokes.map(s => ({ ...s, radius: s.radius * prepared.baseWidth / 1024 }))).split(',')[1], mimeType: 'image/png' } } : {}),
            ...(edit.action === 'recolor' ? { hex: edit.hex.toUpperCase() } : {}), ...(edit.action === 'font' ? { font: sanitizeEditText(edit.font, 100) } : {}) } };
        if (lock) { request.params.prompt = appendBrandLock(request.params.prompt || '', lock, 2000); if (lock.references.length) request.references = lock.references; }
        if (lock) assertBrandInputBudget([request.source, ...(request.params.mask ? [request.params.mask] : []), ...(request.references || [])], request);
        requestRef.current = request;
      }
      const result = await execute({ route: route!, request, signal: abort.signal });
      if (result === 'cancelled' || abort.signal.aborted) return;
      setRunning(false);
      await onResult?.(generation.id, version.id, result, { action: request.params.action || (request.kind === 'cutout' ? 'cutout' : edit.action), ...(request.params.target ? { target: request.params.target } : {}),
        ...(request.params.hex ? { hex: request.params.hex } : {}), ...(request.params.font ? { font: request.params.font } : {}) });
      setMessage('New version saved. Undo with Cmd/Ctrl+Z.'); requestRef.current = null;
    } catch (error) { if (!abort.signal.aborted) { setMessage(error instanceof Error ? error.message : 'The edit could not complete. Retry uses the same request id.'); setRetryable(true); } }
    finally { if (!abort.signal.aborted) setRunning(false); }
  };
  return <section ref={panelRef} tabIndex={-1} aria-label="Edit panel" className="text-slate-800 dark:text-slate-100 text-sm"
    onKeyDown={e => { if (e.key !== 'Escape') return; e.preventDefault(); e.stopPropagation();
      if ((e.target as HTMLElement).matches('input,textarea')) { (e.target as HTMLElement).blur(); e.currentTarget.focus(); }
      else if (selected) { setSelection({ point: null, strokes: [] }); setTarget(''); } else onClose(); }}>
    <div className="flex items-center justify-between gap-2 mb-2"><strong>Edit</strong><div className="flex items-center gap-1">{headerActions || button('Close edit', 'Close', 'Close the Edit panel. Esc clears a field or selection first. Closing discards a running result; Google may still bill.', onClose, <X size={16} />)}</div></div>
    {brandLockControl && <div className="flex items-center gap-3 mb-3"><BrandLockControl {...brandLockControl} colors={colors} fonts={fonts} sourceCount={1} maskCount={mode === 'Select' && selection.strokes.length ? 1 : 0} /><span>Brand Lock · source counts toward 14</span></div>}
    {paletteCheck && <div role="status" aria-label="Local palette check" className="flex flex-wrap items-center gap-2 mb-3 text-[12px] font-semibold">
      {paletteCheck.status === 'on-palette' ? 'On palette' : paletteCheck.status === 'off-palette' ? <><span className="w-5 h-5 rounded border" style={{ background: paletteCheck.hex }} />Off palette: {paletteCheck.hex} · nearest {paletteCheck.nearest}{button('Fix colors', 'Fix colors · Nano Banana 3', `${gate || 'Recolor the off-palette regions to exactly'} ${paletteCheck.nearest}. ${price}. Saves a new undoable version.`, () => { if (!running) void perform({ action: 'recolor', hex: paletteCheck.nearest }); })}</> : 'Choose an active palette to check colors.'}
    </div>}
    <div className="flex gap-1 mb-3" role="tablist" aria-label="Edit target mode">{['Whole image', 'Select', 'Describe'].map(m => <span key={m} className="relative flex-1"><button type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)} className={`w-full min-h-11 focus-visible:ring-2 rounded-lg text-[12px] font-semibold ${mode === m ? 'bg-teal-600 text-white' : 'bg-slate-100 dark:bg-slate-800'}`}>{m}</button><Tip title={m} text={m === 'Whole image' ? 'Use the current refine model and recompose controls.' : `${gate || 'Nano Banana 3 targets one object and saves a new version.'} ${price} per edit.`} /></span>)}</div>
    {!aspectSupported && <p role="status" className="text-[12px] font-semibold">{SUPPORTED_SOURCE_ASPECT_MESSAGE}</p>}
    {mode === 'Whole image' ? <>{brandLockControl?.settings.enabled && <p className="text-[12px] font-semibold mb-2">Brand Lock edits use Nano Banana 3 · {price}. Each result is a new version.</p>}{children}</> : <div className="space-y-3">
      {mode === 'Select' ? <>
        <div className="flex gap-2">{button('Tap', 'Tap an object', 'Select an object using normalized image coordinates. Arrow keys nudge it.', () => setBrush(false), <MousePointer2 size={16} />)}{button('Brush', 'Brush selection', 'Paint a binary mask. Brush masks need your own Gemini key. Base and mask are matched at up to 2K.', () => setBrush(true), <Paintbrush size={16} />)}{button('Clear', 'Clear selection', 'Remove all tap and brush targeting.', () => setSelection({ point: null, strokes: [] }))}</div>
        <SelectionOverlay imageUrl={version.imageUrl} selection={selection} onChange={setSelection} brush={brush} width={1024} />
      </> : <label className="block text-[12px] font-semibold">Describe the object<input aria-label="Describe the object" value={target} maxLength={300} onChange={e => setTarget(e.target.value)} placeholder="the coffee cup on the left" className="block w-full min-h-11 focus-visible:ring-2 rounded-lg border border-slate-400 p-2 bg-transparent text-sm" /></label>}
      <p id="edit-action-help" className="text-[12px] font-semibold">{gate || `Nano Banana 3 · ${price} per edit. Original stays unchanged.`}</p>
      <label className="block text-[12px] font-semibold">Edit instructions<textarea aria-label="Edit instructions" value={text} onChange={e => setText(e.target.value)} maxLength={1000} className="block w-full min-h-11 focus-visible:ring-2 rounded-lg border border-slate-400 p-2 bg-transparent text-sm" /></label>
      <div className="flex flex-wrap gap-2">{button('Apply edit', 'Edit selection', `${gate || 'Change only the selected object.'} ${price}.`, () => { if (!running) void perform({ action: 'edit', text }); })}
        {button('Remove', 'Remove object', `${gate || 'Remove and inpaint the selected object.'} ${price}.`, () => { if (!running) void perform({ action: 'remove' }); }, <Trash2 size={16} />)}
        {button('Cut out', 'Transparent cutout', mode === 'Select' && selection.strokes.length ? 'Cutouts use tap or describe targeting. Brush masks preserve the area outside the selection.' : brandLockControl?.settings.enabled ? 'Turn Brand Lock off before a cutout. References do not apply to native cutouts.' : route === 'key' ? `Native PNG transparency. ${price}.` : 'Cutouts need your own Gemini key in Settings. Sign in first.', () => { if (!running) void perform({ action: 'cutout' }); }, <Scissors size={16} />)}
      </div>
      <div className="flex flex-wrap gap-2" aria-label="Recolor palette">{(colors.length ? colors : ['#14B8A6', '#F59E0B', '#FFFFFF']).map(hex => button(`Recolor ${hex}`, 'Exact hex recolor', `${gate || 'Use the exact palette color'} ${hex.toUpperCase()}. ${price}.`, () => { if (!running) void perform({ action: 'recolor', hex }); }, <span className="block w-5 h-5 rounded-full border border-slate-400" style={{ background: hex }} />))}</div>
      <div className="flex flex-wrap gap-2">{[...new Set([...fonts, 'Mona Sans', 'Inter', 'Arial', 'Georgia'])].map(name => button(name, 'Text font', `Restyle selected text using ${name}. ${price}.`, () => { setFont(name); }))}{button('Apply font', 'Restyle text', `${font}. ${gate || price}`, () => { if (!running) void perform({ action: 'font', font }); })}</div>
      <div className="flex gap-2">{button('Canvas aligned', 'Cutout placement', 'Keep the subject at its original coordinates and scale.', () => setAlignment('canvas'))}{button('Centered', 'Cutout placement', 'Center the subject as a standalone transparent cutout.', () => setAlignment('centered'))}<span className="sr-only">{alignment}</span></div>
    </div>}
    {mode === 'Whole image' && <div className="mt-2">{button('Cut out', 'Transparent cutout', brandLockControl?.settings.enabled ? 'Turn Brand Lock off before a cutout. References do not apply to native cutouts.' : route === 'key' ? `Isolate the main subject. ${price}.` : 'Sign in and add your Gemini key for native transparent PNG cutouts.', () => { if (!running) void perform({ action: 'cutout' }); }, <Scissors size={16} />)}</div>}
    {running && <div role="status" className="mt-3 text-[12px] font-semibold">Working… {button('Cancel', 'Stop waiting', 'Discard this result. Google may still bill.', () => { controller.current?.abort(); creativeJobStore.cancel(`${generation.id}:${version.id}:edit`); setRunning(false); setMessage('Stopped waiting. Google may still bill.'); })}</div>}
    {!!message && <p role="status" className="mt-2 text-[12px] font-semibold">{message}</p>}
    {retryable && button('Retry', 'Retry edit', 'Reuse the same request id to avoid duplicate billing.', () => { void perform({ action: 'edit', text }, true); })}
  </section>;
}
