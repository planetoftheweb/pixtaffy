import { isSupportedSourceAspect, SUPPORTED_SOURCE_ASPECT_MESSAGE } from '../utils/geminiImageCapabilities';
// Synthetic offline fixture using production components and the production batch runner.
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TranslatePanel } from '../components/TranslatePanel';
import { TranslateBatchProgress } from '../components/TranslateBatchProgress';
import { ImageDisplay } from '../components/ImageDisplay';
import { Tip } from '../components/settings/Tip';
import { applyEditResult, undoEditVersion } from '../services/layerService';
import { runTranslateBatch, translateRows, type TranslateRow } from '../services/translateService';
import type { CreativeActionRoute, Generation } from '../types';
const canvas = document.createElement('canvas'); canvas.width = new URLSearchParams(location.search).has('unsupported') ? 2048 : 1024; canvas.height = new URLSearchParams(location.search).has('unsupported') ? 1024 : 1280;
const context = canvas.getContext('2d')!;
context.fillStyle = '#163944'; context.fillRect(0, 0, canvas.width, canvas.height);
context.fillStyle = '#2dd4bf'; context.font = 'bold 90px sans-serif'; context.fillText('MAKE ROOM', 70, 170);
context.fillStyle = '#e2e8f0'; context.font = '45px sans-serif'; context.fillText('FOR YOUR NEXT IDEA', 74, 245);
context.fillStyle = '#fbbf24'; context.beginPath(); context.arc(640, 800, 150, 0, Math.PI * 2); context.fill();
const source = canvas.toDataURL('image/png');
const initial = { id: 'synthetic-generation', createdAt: 1, folderId: 'inbox', modelId: 'openai-2.5', config: { prompt: 'Synthetic slide', aspectRatio: '4:5' }, currentVersionIndex: 0,
  versions: [{ id: 'synthetic-source', number: 1, label: 'Original', timestamp: 1, type: 'generation', imageData: source.split(',')[1], imageUrl: source, mimeType: 'image/png', modelId: 'openai-2.5', aspectRatio: '4:5' }] } as Generation;
function Fixture() {
  const guest = new URLSearchParams(location.search).has('guest');
  const slow = new URLSearchParams(location.search).has('slow');
  const route: CreativeActionRoute | null = guest ? null : 'credits';
  const [generation, setGeneration] = useState(initial), [open, setOpen] = useState(!guest), [rows, setRows] = useState<TranslateRow[]>([]);
  const latest = useRef(generation); latest.current = generation;
  const controller = useRef<AbortController | null>(null);
  const items = ['synthetic-generation', 'synthetic-second', 'synthetic-third'].map(generationId => ({ generationId, versionId: 'synthetic-source', imageSize: '1K' as const }));
  const start = async (languages: string[], _glossary: string[]) => {
    setOpen(false); const abort = new AbortController(); controller.current = abort;
    const work = translateRows(items, languages, 'synthetic-batch');
    await runTranslateBatch({ rows: work, signal: abort.signal, onProgress: setRows,
      execute: async row => {
        await new Promise(resolve => setTimeout(resolve, slow ? (row.language === 'es' && row.generationId === items[0].generationId ? 250 : 10000) : 750));
        if (!slow && row.generationId === items[1].generationId && row.language === 'fr') throw Error('Synthetic failure');
        return { index: 0, imageUrl: source, storagePath: 'synthetic/offline.png', width: 1024, height: 1280, mimeType: 'image/png' as const };
      },
      onResult: async (row, output) => {
        if (row.generationId !== initial.id) return;
        latest.current = applyEditResult(latest.current, row.versionId, output, { action: 'translate', language: row.language }); setGeneration(latest.current);
        (window as any).__translateProof = { labels: latest.current.versions.map(version => version.label), parents: latest.current.versions.slice(1).map(version => version.parentVersionId), sourceUnchanged: JSON.stringify(latest.current.versions[0]) === JSON.stringify(initial.versions[0]) };
      },
    });
  };
  useEffect(() => {
    const undo = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.key === 'z' && !(event.target as HTMLElement).closest('input,textarea')) { event.preventDefault(); setGeneration(current => undoEditVersion(current, current.versions[current.currentVersionIndex].id)); } };
    window.addEventListener('keydown', undo); return () => window.removeEventListener('keydown', undo);
  }, []);
  return <main className="min-h-screen bg-white dark:bg-[#0d1117] p-3 text-slate-900 dark:text-slate-100 text-sm">
    <h1 className="text-xl font-bold">PixTaffy · Localize slide text</h1>
    <p className="text-[12px] font-semibold my-2">Synthetic offline studio. Every request is mocked.</p>
    <button type="button" className="relative min-h-11 min-w-11 px-3 border rounded-lg focus-visible:ring-2" onClick={() => setOpen(true)}>Translate selected (3)<Tip title="Translate selection" text="Nano Banana 3, 2 credits per image and language. Review the total before spending." /></button>
    <div className="mt-4 h-[650px] relative"><ImageDisplay generation={generation} creativeRoute={route} onTranslate={() => setOpen(true)} onRefine={() => {}} onAnalyzeRefinePrompt={async () => ''} onExpandRefinementPrompt={async () => ''} onResizeCanvasRefine={async () => {}} onDeleteRefinementVersion={async () => {}} isRefining={false} onVersionChange={index => setGeneration(current => ({ ...current, currentVersionIndex: index }))} selectedModel="openai-2.5" onModelChange={() => {}} resizeAspectRatios={[]} options={{ brandColors: [], visualStyles: [], graphicTypes: [], aspectRatios: [] }} /></div>
    {open && <TranslatePanel error={isSupportedSourceAspect(canvas.width, canvas.height) ? '' : SUPPORTED_SOURCE_ASPECT_MESSAGE} items={items} route={route} onClose={() => setOpen(false)} onStart={(languages, glossary) => { void start(languages, glossary); }} />}
    {rows.length > 0 && <TranslateBatchProgress rows={rows} onCancel={() => { if (rows.some(row => row.state === 'running' || row.state === 'queued')) controller.current?.abort(); else setRows([]); }} />}
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
