import React, { useEffect, useRef, useState } from 'react';
import type { CreativeActionRoute, CreativeActionRequest, Generation } from '../types';
import type { CreativeResultHandler } from './EditPanel';
import { prepareCreativeSource, runCreativeAction } from '../services/creativeActionService';
import { getVersionOriginalBlob } from '../services/batchExportService';
import { getCurrentVersion } from '../services/historyService';
import { creativeActionPriceLabel } from '../services/editActionService';
import { Tip } from './settings/Tip';
export function UpscaleMenu({ currentGeneration, creativeRoute, onCreativeResult, execute = runCreativeAction }: {
 currentGeneration: Generation; creativeRoute: CreativeActionRoute | null; onCreativeResult?: CreativeResultHandler; execute?: typeof runCreativeAction;
}) {
 const version = getCurrentVersion(currentGeneration);
  const [armed, setArmed] = useState(false), [upscaling, setUpscaling] = useState(false), [upscaleMessage, setUpscaleMessage] = useState('');
  useEffect(() => { setArmed(false); }, [version.id]);
  const upscaleAbort = useRef<AbortController | null>(null), upscaleRequest = useRef<CreativeActionRequest | null>(null);
  useEffect(() => { if (!armed) return; const timer = setTimeout(() => setArmed(false), 2500); return () => clearTimeout(timer); }, [armed]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key !== 'Escape') return; if (armed) { event.preventDefault(); event.stopPropagation(); setArmed(false); }  };
    window.addEventListener('keydown', escape, true); return () => window.removeEventListener('keydown', escape, true);
  }, [armed]);
  useEffect(() => () => { upscaleAbort.current?.abort(); }, []);
  const upscale = async (size: '2K' | '4K') => {
    if (creativeRoute !== 'key') { setUpscaleMessage(creativeRoute ? 'Upscale needs your own Gemini key in Settings.' : 'Sign in and add your Gemini key to upscale with Nano Banana 3.'); return; }
    if (!currentGeneration || upscaling) return;
    if (size === '4K' && !armed) { setArmed(true); return; }
    setArmed(false); const version = getCurrentVersion(currentGeneration); const controller = new AbortController(); upscaleAbort.current = controller;
    setUpscaling(true); setUpscaleMessage('Nano Banana 3 is upscaling…');
    try {
      const prepared = await prepareCreativeSource(await getVersionOriginalBlob(currentGeneration.id, version));
      if (Math.max(prepared.width, prepared.height) >= (size === '2K' ? 2048 : 4096)) throw new Error('The source is already at or above the target size.');
      let request = upscaleRequest.current;
      if (!request || request.params.imageSize !== size || request.versionId !== version.id) request = { kind: 'upscale', route: 'key', idempotencyKey: `upscale-${crypto.randomUUID()}`,
        generationId: currentGeneration.id, versionId: version.id, source: prepared.source, params: { imageSize: size } };
      upscaleRequest.current = request;
      const result = await execute({ route: 'key', request, signal: controller.signal });
      if (result === 'cancelled' || controller.signal.aborted) return;
      setUpscaling(false);
      await onCreativeResult?.(currentGeneration.id, version.id, result, { action: 'upscale' });
      // Download the same Storage artifact that was appended to history.
      const link = document.createElement('a'); link.href = result.outputs[0].imageUrl; link.download = `pixtaffy-${size}.png`; link.rel = 'noopener'; link.target = '_blank'; link.click();
      upscaleRequest.current = null; setUpscaleMessage('Upscaled version saved and download opened.');
    } catch (error) { if (!controller.signal.aborted) setUpscaleMessage(error instanceof Error ? error.message : 'Upscale failed. Retry with the same request id.'); }
    finally { if (!controller.signal.aborted) setUpscaling(false); }
  };
  return (          <div className="border-t border-slate-200 dark:border-slate-700 p-2 text-[12px] font-semibold">
            {(['2K', '4K'] as const).map(size => <span key={size} className="relative block">
              <button type="button" role="menuitem" aria-describedby="upscale-help" aria-disabled={upscaling} onClick={() => { void upscale(size); }}
                className={`min-h-11 min-w-11 focus-visible:ring-2 w-full rounded-lg px-3 text-left ${size === '4K' && armed ? 'bg-amber-100 text-amber-900 ring-2 ring-amber-500' : 'hover:bg-teal-500/15'}`}>
                {size === '4K' && armed ? 'Sure? Upscale 4K' : `Upscale ${size}`} · {creativeRoute === 'key' ? creativeActionPriceLabel('key', size) : 'Gemini key needed'}
              </button><Tip title={`Upscale ${size} with Nano Banana 3`} text={creativeRoute === 'key' ? `${creativeActionPriceLabel('key', size)} per image. ${size === '4K' ? 'Tap twice to confirm. ' : ''}Image price ceiling; small inputs can return a smaller artifact. Saves an undoable version and downloads by Storage URL.` : 'Sign in and add your own Gemini key in Settings. Native upscale is unavailable on credits.'} side="top" />
            </span>)}
            <p id="upscale-help" className="sr-only">Upscaling needs a Gemini key. The 4K action asks for a second tap and disarms after 2.5 seconds or Esc.</p>
            {upscaling && <div role="status">Upscaling… <span className="relative inline-flex"><button type="button" className="min-h-11 min-w-11 px-3 focus-visible:ring-2" onClick={() => { upscaleAbort.current?.abort(); upscaleRequest.current = null; setUpscaling(false); setUpscaleMessage('Stopped waiting and discarded the result. Google may still bill.'); }}>Cancel</button><Tip title="Cancel upscale" text="Stop waiting and discard the result. Google may still bill." /></span></div>}
            {upscaleMessage && <p role="status" className="p-2">{upscaleMessage}</p>}
            {version?.hasAlpha && <p className="p-2">PowerPoint keeps transparency. PDF displays transparency on a white page.</p>}
          </div>);
}
