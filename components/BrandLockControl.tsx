import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LockKeyhole, Images, X, Upload } from 'lucide-react';
import { Tip } from './settings/Tip';
import { brandLockBlock, referenceCapacity } from '../services/brandLockService';
import type { BrandLockReferenceRef, BrandLockSettings } from '../types';

export interface BrandLockCandidate { ref: BrandLockReferenceRef; label: string; imageUrl?: string; latestForFolder?: boolean }
export interface BrandLockControlProps {
  settings: BrandLockSettings; onChange: (value: BrandLockSettings) => void;
  colors: string[]; fonts: string[]; candidates: BrandLockCandidate[];
  folders?: { id: string; name: string }[];
  onUpload?: (file: File) => Promise<BrandLockCandidate>;
  sourceCount?: number; maskCount?: number;
}
export function BrandLockControl({ settings, onChange, colors, fonts, candidates, folders = [], onUpload, sourceCount = 0, maskCount = 0 }: BrandLockControlProps) {
  const [open, setOpen] = useState(false), [picker, setPicker] = useState(false), [message, setMessage] = useState('');
  const dialog = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) dialog.current?.focus(); }, [open, picker]);
  const limit = 14 - sourceCount - maskCount;
  let block = ''; try { block = brandLockBlock({ ...settings, enabled: true }, colors, fonts); } catch (error) { block = (error as Error).message; }
  const button = (label: string, text: string, action: () => void, icon?: React.ReactNode) => <button type="button" aria-label={label} onClick={action} className="relative min-h-11 min-w-11 px-3 rounded-lg border border-slate-400/50 text-[12px] font-semibold hover:bg-teal-500/15 focus-visible:ring-2 focus-visible:ring-teal-500">{icon || label}<Tip title={label} text={text} /></button>;
  const add = (refs: BrandLockReferenceRef[]) => {
    const next = [...settings.referenceIds, ...refs.filter(ref => !settings.referenceIds.some(r => r.id === ref.id))];
    try { referenceCapacity(next.length, sourceCount, maskCount); onChange({ ...settings, referenceIds: next }); setMessage(''); }
    catch (error) { setMessage((error as Error).message); }
  };
  return <div className="relative shrink-0">
    <button ref={trigger} type="button" aria-label="Brand Lock" aria-expanded={open} onClick={() => setOpen(v => !v)} className={`relative min-h-11 min-w-11 p-3 rounded-xl border border-slate-400/40 focus-visible:ring-2 focus-visible:ring-teal-500 ${settings.enabled ? 'text-teal-600 dark:text-teal-300 bg-teal-500/10' : 'text-slate-600 dark:text-slate-300'}`}>
      <LockKeyhole size={18} />{settings.enabled && <span className="absolute -right-1 -top-1 rounded-full bg-teal-700 text-white min-w-5 text-[12px] font-bold">{settings.referenceIds.length}</span>}
      <Tip title="Brand Lock · Nano Banana 3" text={`Exact palette, named fonts and up to ${limit} brand references. Sign in with credits or add your provider key to run. ${block}`} wide />
    </button>
    {open && createPortal(<div className="fixed inset-0 z-[150] bg-black/30 flex items-end sm:items-center justify-center" onClick={() => { setOpen(false); trigger.current?.focus(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={picker ? 'Brand reference picker' : 'Brand Lock settings'} tabIndex={-1} onClick={e => e.stopPropagation()} onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); if (picker) setPicker(false); else { setOpen(false); trigger.current?.focus(); } }
        if (e.key === 'Tab') { const controls = [...e.currentTarget.querySelectorAll<HTMLElement>('button,input')]; const first = controls[0], last = controls[controls.length - 1]; if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); } }
      }} className="w-full sm:max-w-lg max-h-[85dvh] overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-slate-400/40 bg-white dark:bg-[#161b22] text-slate-800 dark:text-slate-100 p-4 space-y-3 text-[12px] font-semibold">
        <div className="flex justify-between items-center"><strong>{picker ? 'Brand references' : 'Brand Lock'}</strong>{button('Close Brand Lock', 'Esc closes the picker first, then Brand Lock.', () => picker ? setPicker(false) : setOpen(false), <X size={18} />)}</div>
        <p role="status">{settings.referenceIds.length} / {limit} references · {Math.max(0, limit - settings.referenceIds.length)} remaining{sourceCount > 0 ? ` · ${sourceCount + maskCount} source/mask images count toward 14 total` : ''}</p>
        {settings.referenceIds.length > limit && <p role="alert">Remove {settings.referenceIds.length - limit} references before spending. The source and mask count toward 14 total images.</p>}
        {!picker ? <>
          {button(settings.enabled ? 'Turn Brand Lock off' : 'Turn Brand Lock on', 'When off, requests use the original prompt and contain no brand references.', () => onChange({ ...settings, enabled: !settings.enabled }))}
          <div className="flex flex-wrap gap-2">{button(`Palette ${settings.includePalette ? 'on' : 'off'}`, colors.join(', ') || 'Choose an active palette in the toolbar.', () => onChange({ ...settings, includePalette: !settings.includePalette }))}{button(`Fonts ${settings.includeFonts ? 'on' : 'off'}`, fonts.join(', ') || 'Use explicitly labeled Fonts: lines in the active style or design instructions.', () => onChange({ ...settings, includeFonts: !settings.includeFonts }))}</div>
          <p className="whitespace-pre-wrap break-words">{block}</p>
          {button('Choose brand references', 'Pick generations or a folder/deck, or add an upload saved on this device. Presets store ids only.', () => setPicker(true), <Images size={18} />)}
          <p>Sign in with credits or add your provider key to generate. Palette checks run locally without a model call.</p>
        </> : <>
          <p>Folders and decks add their newest versions. If the set exceeds capacity, remove references first. Uploads are saved on this device across reloads. Presets keep durable ids only; another device needs the asset uploaded again.</p>
          <div className="flex flex-wrap gap-2">{folders.map(folder => button(`Folder/deck: ${folder.name}`, 'Add every newest image from this folder. Nothing is silently dropped.', () => add(candidates.filter(c => c.ref.folderId === folder.id && c.ref.source === 'generation' && c.latestForFolder !== false).map(c => ({ ...c.ref, source: 'deck' as const })))))}
            {onUpload && <label className="relative inline-flex items-center justify-center min-h-11 min-w-11 px-3 border rounded-lg cursor-pointer"><Upload size={18} /><span className="sr-only">Upload brand reference</span><input aria-label="Upload brand reference" type="file" accept="image/png,image/jpeg,image/webp" className="absolute inset-0 opacity-0 w-full h-full min-h-11 min-w-11 cursor-pointer" onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) { if (settings.referenceIds.length >= limit) { setMessage('Reference capacity reached. Remove a reference first.'); return; } void onUpload(file).then(candidate => add([candidate.ref])).catch(error => setMessage(error.message)); } }} /><Tip title="Upload reference" text="PNG, JPEG or WebP. Downscaled to 2048 pixels before sending. Saved on this device across reloads; the preset stores its durable id without bytes." /></label>}
          </div>
          <div className="grid grid-cols-2 gap-2">{candidates.map(candidate => { const picked = settings.referenceIds.some(r => r.id === candidate.ref.id); return <button key={candidate.ref.id} type="button" aria-pressed={picked} onClick={() => picked ? onChange({ ...settings, referenceIds: settings.referenceIds.filter(r => r.id !== candidate.ref.id) }) : add([candidate.ref])} className="relative text-left min-h-11 min-w-11 p-2 rounded-lg border border-slate-400/50 focus-visible:ring-2 text-[12px] font-semibold break-words">{candidate.imageUrl && <img src={candidate.imageUrl} alt="" className="w-full h-20 object-cover rounded" />}{picked ? 'Selected: ' : ''}{candidate.label}<Tip title={candidate.label} text={picked ? 'Remove this reference.' : 'Add this image as a brand reference.'} /></button>; })}</div>
          {settings.referenceIds.filter(ref => !candidates.some(c => c.ref.id === ref.id)).map(ref => <div key={ref.id} className="flex items-center gap-2"><span className="break-all">Unavailable: {ref.id}</span>{button(`Remove ${ref.id}`, 'This saved reference is unavailable. Remove it or restore its source before generating.', () => onChange({ ...settings, referenceIds: settings.referenceIds.filter(r => r.id !== ref.id) }))}</div>)}
        </>}
        {message && <p role="alert">{message}</p>}
      </div>
    </div>, document.body)}
  </div>;
}
