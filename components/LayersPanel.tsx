import { isSupportedSourceAspect, SUPPORTED_SOURCE_ASPECT_MESSAGE } from '../utils/geminiImageCapabilities';
import { FOCUS_RING } from '../utils/focusRing';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Eye, EyeOff, Layers, X, Download, ArrowUp, ArrowDown, ScanEye } from 'lucide-react';
import type { CreativeActionRoute, Generation, GenerationLayerSet, GenerationVersion } from '../types';
import { Tip } from './settings/Tip';
import { creativeJobStore } from '../services/creativeJobStore';
import { runCreativeAction, prepareCreativeSource } from '../services/creativeActionService';
import { getCreativeActionMillicredits } from '../services/billingService';
import { MODEL_COST_PER_IMAGE_USD } from '../constants';
import { getVersionOriginalBlob } from '../services/batchExportService';
import { getLayerBlob } from '../services/imageCache';
import { compositeOrder, reorderLayers, renameLayer, sanitizeLayerFilename } from '../services/layerService';
import { buildLayersZip, buildLayeredPowerPoint } from '../services/documentExportService';

interface Props {
  execute?: typeof runCreativeAction;
  generation: Generation; version: GenerationVersion; route: CreativeActionRoute | null;
  onChange: (generationId: string, versionId: string, set: GenerationLayerSet, createVersion?: boolean, balanceMilliCredits?: number) => void | Promise<void>;
  onClose: () => void;
}
const control = `${FOCUS_RING} relative inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg px-2 text-[12px] font-semibold hover:bg-teal-500/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-500`;
const saveBlob = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
const Button: React.FC<{ label: string; text: string; onClick: () => void; children?: React.ReactNode; pressed?: boolean }> = ({ label, text, onClick, children, pressed }) =>
  <button type="button" className={control} aria-label={label} aria-pressed={pressed} onClick={onClick}>{children || label}<Tip title={label} text={text} /></button>;

export const LayersPanel: React.FC<Props> = ({ generation, version, route, onChange, onClose, execute = runCreativeAction }) => {
  const key = `${generation.id}:${version.id}`;
  const job = useSyncExternalStore(creativeJobStore.subscribe, () => creativeJobStore.get(key));
  const [count, setCount] = useState(4);
  const [size, setSize] = useState<'1K' | '2K'>('1K');
  const [armed, setArmed] = useState(false);
  const [solo, setSolo] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [sourceReady, setSourceReady] = useState(false);
  const source = useRef<Awaited<ReturnType<typeof prepareCreativeSource>> | null>(null);
  const abort = useRef<AbortController | null>(null);
  const dragId = useRef('');
  const panel = useRef<HTMLElement>(null);
  const set = version.layers;
  const running = job.state === 'running' || job.state === 'storing';
  const credits = getCreativeActionMillicredits('split_layers', { layerCount: count, imageSize: size }) / 1000;
  const usd = count * MODEL_COST_PER_IMAGE_USD['gemini-nano-banana-3'] * (size === '2K' ? 1.5 : 1);
  const price = route === 'key' ? `about $${usd.toFixed(2)} for ${count} layers at ${size}, plus thinking tokens` : `${credits} credits · Nano Banana 3`;
  const guest = 'Needs a PixTaffy account with credits or your own Gemini key. No request is made as a guest.';

  useEffect(() => {
    panel.current?.focus();
    let active = true;
    source.current = null; setSourceReady(false); setError('');
    getVersionOriginalBlob(generation.id, version).then(prepareCreativeSource).then(value => {
      if (!isSupportedSourceAspect(value.width, value.height)) throw new Error(SUPPORTED_SOURCE_ASPECT_MESSAGE);
      if (active) { source.current = value; setSize(value.imageSize); setSourceReady(true); }
    }).catch(error => { if (active) setError(error instanceof Error ? error.message : 'The source image could not load. Close the panel and retry.'); });
    return () => { active = false; };
  }, [key]);
  useEffect(() => { if (!armed) return; const timer = setTimeout(() => setArmed(false), 2500); return () => clearTimeout(timer); }, [armed]);
  useEffect(() => { if (!running) return; const timer = setInterval(() => creativeJobStore.tick(key), 1000); return () => clearInterval(timer); }, [running, key]);
  useEffect(() => {
    let active = true;
    const created: string[] = [];
    setUrls({});
    if (!set) { setLoading(false); return; }
    setLoading(true);
    Promise.all(set.layers.map(async layer => {
      const url = URL.createObjectURL(await getLayerBlob(generation.id, version.id, layer)); created.push(url); return [layer.id, url];
    })).then(entries => { if (active) { setUrls(Object.fromEntries(entries)); setError(''); } })
      .catch(e => { if (active) setError(e.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; created.forEach(url => URL.revokeObjectURL(url)); };
  }, [key, set?.createdAt, loadAttempt]);

  const change = (layers: GenerationLayerSet['layers']) => { if (set) Promise.resolve(onChange(generation.id, version.id, { ...set, layers })).catch(() => setError('Layers could not be saved. Try again.')); };
  const start = async (retry = false) => {
    if (!route) { setError(guest); return; }
    if (!source.current) { if (!error) setError('Wait for the source image to load.'); return; }
    if (!retry && !armed) { setArmed(true); creativeJobStore.set(key, { state: 'confirming' }); return; }
    setArmed(false); setError('');
    const previousRequest = retry ? creativeJobStore.get(key).request : undefined;
    const job = creativeJobStore.begin(key, retry);
    const controller = new AbortController(); abort.current = controller;
    const prepared = source.current;
    try {
      const request = previousRequest || {
        kind: 'split_layers' as const, route, idempotencyKey: job.idempotencyKey, generationId: generation.id, versionId: version.id,
        source: prepared.source, params: { layerCount: count, imageSize: size },
      };
      creativeJobStore.set(key, { request });
      const result = await execute({ route, signal: controller.signal, request });
      if (result === 'cancelled' || !creativeJobStore.accept(key, job.idempotencyKey, result)) return;
      creativeJobStore.set(key, { state: 'storing' });
      const layerSet: GenerationLayerSet = { sourceWidth: result.outputs[0].width, sourceHeight: result.outputs[0].height, createdAt: Date.now(),
        layers: result.outputs.map((output, i) => ({ ...output, id: `${job.idempotencyKey}-${i}`, order: i, visible: true,
          role: i === 0 ? 'background' : 'foreground', name: i === 0 ? 'Background' : i === result.outputs.length - 1 ? 'Text and lettering' : `Subject ${i}` })) };
      await onChange(generation.id, version.id, layerSet, true, result.balanceMilliCredits);
      creativeJobStore.set(key, { state: 'done' });
    } catch (e) {
      if (controller.signal.aborted) return;
      const code = String((e as any)?.code || '');
      const retryable = /deadline-exceeded|unavailable|network|internal/.test(code);
      creativeJobStore.set(key, { state: 'failed', retryable,
        message: retryable ? 'The request was interrupted. Retry with the same request id to recover it.' : 'Layers could not be created. No credits were charged.' });
    }
  };
  const download = async (format: 'zip' | 'pptx') => {
    if (!set) return;
    try { saveBlob(await (format === 'zip' ? buildLayersZip(generation.id, version.id, set) : buildLayeredPowerPoint(generation.id, version.id, set, solo)), `pixtaffy-layers.${format}`); }
    catch (e) { setError((e as Error).message); }
  };
  const move = (id: string, target: number) => { if (set) change(reorderLayers(set.layers, id, target)); };

  return <aside ref={panel} tabIndex={-1} aria-label="Layers panel" className="fixed z-[120] inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-2xl border border-slate-500/30 bg-white p-4 text-slate-900 shadow-2xl dark:bg-[#161b22] dark:text-slate-100 md:inset-x-auto md:right-4 md:top-24 md:bottom-4 md:w-[360px] md:max-h-none md:rounded-2xl"
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); if (editing) setEditing(null); else onClose(); } }}>
    <div className="flex items-center justify-between"><h2 className="flex items-center gap-2 text-lg font-bold"><Layers size={20} />Layers</h2><Button label="Close layers" text="Close this panel. A running request continues." onClick={onClose}><X size={18} /></Button></div>
    {!route && <p className="text-[12px] font-semibold" role="status">{guest}</p>}
    <p className="my-2 text-[12px] font-semibold">Nano Banana 3 · full-canvas PNG layers</p>
    {!running && <>
      <div className="flex flex-wrap items-center gap-1">
        <Button label="Fewer layers" text="Choose 3 to 6 layers. Changes disarm confirmation." onClick={() => { setCount(Math.max(3, count - 1)); setArmed(false); }}>−</Button>
        <span className="text-sm font-semibold">{count} layers</span>
        <Button label="More layers" text="More layers cost more. Each layer is a separate PNG." onClick={() => { setCount(Math.min(6, count + 1)); setArmed(false); }}>+</Button>
        <Button label={`Output size ${size}`} text="Toggle 1K or 2K output. The initial size follows your source." onClick={() => { setSize(size === '1K' ? '2K' : '1K'); setArmed(false); }}>{size}</Button>
      </div>
      <button type="button" aria-disabled={!route || !sourceReady} onClick={() => void start()} className={`${control} w-full border ${armed ? 'border-amber-500 bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200' : 'border-teal-500'}`}>
        {armed ? 'Sure?' : 'Split into layers'}<Tip title="Split into layers" text={!sourceReady && error ? error : route ? `${price}. Tap twice to confirm. Charged for the requested count. ${route === 'credits' ? 'Credits returned if layers are unusable. ' : ''}Background pixels may change.` : guest} />
      </button>
      <p className="my-2 text-[12px] font-semibold" aria-live="polite">{price}</p>
    </>}
    {running && <div role="status" className="my-3 rounded-xl border border-teal-500 p-3 text-sm">
      <p>{job.state === 'storing' ? 'Saving layers' : 'Splitting layers'} · {job.elapsedSeconds}s</p><p>This can take a few minutes. You can keep working.</p>
      <Button label="Cancel" text="Stop waiting and discard the result. Google may still bill for this request; credits may stay charged." onClick={() => { creativeJobStore.cancel(key); abort.current?.abort(); }}>Cancel</Button>
    </div>}
    {(job.state === 'cancelled' || job.state === 'failed') && <div role="status" className="my-2 text-sm"><p>{job.message}</p>{job.retryable && <Button label="Retry request" text="Reuse the same request id to avoid a second charge for a completed request." onClick={() => void start(true)} />}</div>}
    {job.state === 'done' && <p role="status" className="text-[12px] font-semibold">Layers saved with this version.</p>}
    {error && <div role="alert" className="my-2 text-sm text-red-700 dark:text-red-300">{error}{set && <Button label="Retry loading layers" text="Try Storage again. Previously fetched layers come from this browser's cache." onClick={() => setLoadAttempt(n => n + 1)} />}</div>}
    {loading && <p role="status" className="text-sm">Loading layer images…</p>}
    {set && <>
      <div aria-label="Layer composite" className="relative my-3 w-full overflow-hidden rounded-lg border border-slate-500/30 bg-slate-200 dark:bg-slate-800" style={{ aspectRatio: `${set.sourceWidth}/${set.sourceHeight}` }}>
        {compositeOrder(set.layers, solo).map(layer => urls[layer.id] && <img key={layer.id} alt={layer.name} src={urls[layer.id]} className="absolute inset-0 h-full w-full" />)}
      </div>
      <p className="text-[12px] font-semibold">Top layer first · Alt+↑/↓ reorders · double-click a name to rename</p>
      <ol className="my-2 space-y-1" aria-label="Image layers">
        {[...set.layers].sort((a, b) => b.order - a.order).map(layer => <li key={layer.id} tabIndex={0} draggable={!editing} aria-label={`${layer.name}, layer ${layer.order + 1}`}
          className="min-h-11 rounded-lg border border-slate-500/25 p-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-500"
          onDragStart={() => { dragId.current = layer.id; }} onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); move(dragId.current, layer.order); }}
          onKeyDown={e => { if (e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); move(layer.id, layer.order + (e.key === 'ArrowUp' ? 1 : -1)); } }}>
          <div className="flex min-w-0 items-center">
            {urls[layer.id] && <img src={urls[layer.id]} alt="" className="h-11 w-11 shrink-0 object-contain" />}
            {editing === layer.id ? <span className="relative min-w-0 flex-1"><input autoFocus aria-label="Layer name" className={`min-h-11 w-full rounded-lg bg-slate-100 px-2 text-sm text-slate-900 dark:bg-slate-800 dark:text-white ${FOCUS_RING}`} value={name} maxLength={80}
              onChange={e => setName(e.target.value)} onBlur={() => { change(renameLayer(set.layers, layer.id, name)); setEditing(null); }}
              onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setEditing(null); } if (e.key === 'Enter') { change(renameLayer(set.layers, layer.id, name)); setEditing(null); } }} /><Tip title="Layer name" text="Enter saves. Escape cancels." /></span>
              : <button type="button" className={`${control} min-w-0 flex-1 justify-start truncate`} onDoubleClick={() => { setEditing(layer.id); setName(layer.name); }} onClick={() => {}} onKeyDown={e => { if (e.key === 'Enter' || e.key === 'F2') { setEditing(layer.id); setName(layer.name); } }}>{layer.name}<Tip title="Rename layer" text="Double-click, press Enter or F2 to rename. Escape cancels." /></button>}
            <Button label={`${layer.visible ? 'Hide' : 'Show'} ${layer.name}`} text="Toggle this layer in the composite and layered slide." pressed={layer.visible} onClick={() => change(set.layers.map(l => l.id === layer.id ? { ...l, visible: !l.visible } : l))}>{layer.visible ? <Eye size={16} /> : <EyeOff size={16} />}</Button>
            <Button label={`Solo ${layer.name}`} text="Preview only this layer. Tap again to restore visible layers. Solo is not saved." pressed={solo === layer.id} onClick={() => setSolo(solo === layer.id ? null : layer.id)}><ScanEye size={16} /></Button>
          </div>
          <div className="flex justify-end">
            <Button label={`Move ${layer.name} up`} text="Move up the stack. Alt+Up also works on a focused row." onClick={() => move(layer.id, layer.order + 1)}><ArrowUp size={16} /></Button>
            <Button label={`Move ${layer.name} down`} text="Move down the stack. Alt+Down also works on a focused row." onClick={() => move(layer.id, layer.order - 1)}><ArrowDown size={16} /></Button>
            <Button label={`Download ${layer.name}`} text="Download this full-canvas PNG with its alpha channel." onClick={() => { getLayerBlob(generation.id, version.id, layer).then(blob => saveBlob(blob, `${sanitizeLayerFilename(layer.name)}.png`)).catch(e => setError(e.message)); }}><Download size={16} /></Button>
          </div>
        </li>)}
      </ol>
      <div className="flex flex-wrap"><Button label="Download all ZIP" text="All layers as individual PNG files. Alpha is preserved." onClick={() => void download('zip')} /><Button label="Export layered slide" text="Put every visible layer on one slide at full canvas size. Solo exports only the solo layer." onClick={() => void download('pptx')} /></div>
    </>}
  </aside>;
};
