// Synthetic, offline-only rendered fixture. This module is not imported by the app.
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LayersPanel } from '../components/LayersPanel';
import { ImageDisplay } from '../components/ImageDisplay';
import { BuildStudio } from '../components/BuildStudio';
import { applyLayerSet, undoLayerVersion } from '../services/layerService';
import { creativeJobStore } from '../services/creativeJobStore';
import { cacheBlobByKey, layerCacheKey } from '../services/imageCache';
import type { Generation, GenerationLayerSet, GenerationVersion } from '../types';

const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
const context = canvas.getContext('2d')!;
const names = ['Background', 'Sun', 'Mountains', 'Title'];
const urls: string[] = [];
const blobs: Blob[] = [];
for (let i = 0; i < 4; i++) {
  context.clearRect(0, 0, 640, 360);
  if (i === 0) { context.fillStyle = '#0e2834'; context.fillRect(0, 0, 640, 360); }
  if (i === 1) { context.fillStyle = '#f9bb67'; context.beginPath(); context.arc(470, 105, 52, 0, Math.PI * 2); context.fill(); }
  if (i === 2) { context.fillStyle = '#2d8a82'; context.beginPath(); context.moveTo(0, 360); context.lineTo(230, 140); context.lineTo(390, 360); context.fill(); context.fillStyle = '#1c5d66'; context.beginPath(); context.moveTo(240, 360); context.lineTo(490, 180); context.lineTo(640, 360); context.fill(); }
  if (i === 3) { context.fillStyle = '#ffffff'; context.font = 'bold 40px sans-serif'; context.fillText('MAKE ROOM', 40, 72); context.font = '20px sans-serif'; context.fillText('FOR YOUR NEXT IDEA', 42, 108); }
  const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!), 'image/png'));
  blobs.push(blob); urls.push(URL.createObjectURL(blob));
}
context.clearRect(0, 0, 640, 360);
for (const blob of blobs) { const bitmap = await createImageBitmap(blob); context.drawImage(bitmap, 0, 0); bitmap.close(); }
// Use a larger source raster to exercise proportional layer registration.
const sourceCanvas = document.createElement('canvas'); sourceCanvas.width = new URLSearchParams(location.search).has('unsupported') ? 2048 : 960; sourceCanvas.height = new URLSearchParams(location.search).has('unsupported') ? 1024 : 540;
sourceCanvas.getContext('2d')!.drawImage(canvas, 0, 0, 960, 540);
const source = sourceCanvas.toDataURL('image/png');
const baseSet: GenerationLayerSet = { sourceWidth: 640, sourceHeight: 360, createdAt: 1,
  layers: names.map((name, i) => ({ id: `synthetic-${i}`, name, index: i, order: i, visible: true, role: i === 0 ? 'background' : 'foreground',
    imageUrl: urls[i], storagePath: `users/synthetic/history/synthetic/layer-${i}.png`, width: 640, height: 360, mimeType: 'image/png' })) };
for (let i = 0; i < 4; i++) await cacheBlobByKey(layerCacheKey('synthetic-generation', 'synthetic-version', `synthetic-${i}`), blobs[i]);
const Fixture = () => {
  const [set, setSet] = useState<GenerationLayerSet | undefined>(baseSet);
  const [splitGeneration, setSplitGeneration] = useState<Generation | null>(() => { const saved = localStorage.getItem('synthetic-layer-history'); return saved ? JSON.parse(saved) : null; });
  const [view, setView] = useState('panel');
  const [route, setRoute] = useState<'credits' | 'key' | null>('key');
  const originalVersion: GenerationVersion = { id: 'synthetic-version', number: 1, label: 'Mark I', timestamp: 1, type: set ? 'layers' : 'generation', imageData: source.split(',')[1], imageUrl: source, mimeType: 'image/png', layers: set, aspectRatio: '16:9' };
  const initialGeneration = { id: 'synthetic-generation', createdAt: 1, modelId: 'openai-2.5', config: { prompt: 'Synthetic landscape poster', aspectRatio: '16:9' }, versions: [originalVersion], currentVersionIndex: 0 } as Generation;
  const generation = splitGeneration || initialGeneration;
  const version = generation.versions[generation.currentVersionIndex];
  const change = async (_g: string, versionId: string, next: GenerationLayerSet, createVersion = false) => {
    const updated = applyLayerSet(generation, versionId, next, crypto.randomUUID(), createVersion);
    const selected = updated.versions[updated.currentVersionIndex];
    for (let i = 0; i < next.layers.length; i++) await cacheBlobByKey(layerCacheKey(generation.id, selected.id, next.layers[i].id), blobs[next.layers[i].index]);
    setSplitGeneration(updated);
    localStorage.setItem('synthetic-layer-history', JSON.stringify(updated));
  };
  useEffect(() => {
    const undo = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== 'z' || view === 'build') return;
      if ((event.target as HTMLElement)?.closest('input')) return;
      if (version.type === 'layers') { event.preventDefault(); const next = undoLayerVersion(generation, version.id); setSplitGeneration(next); localStorage.setItem('synthetic-layer-history', JSON.stringify(next)); }
    };
    window.addEventListener('keydown', undo); return () => window.removeEventListener('keydown', undo);
  }, [generation, version, view]);
  const key = `${generation.id}:${version.id}`;
  const reset = () => { creativeJobStore.set(key, { state: 'idle' }); setView('panel'); };
  const controls = ['Panel', 'Credits', 'BYOK', 'Guest', 'Running', 'Failed', 'Done', 'Preview', 'Build Studio', 'New split', 'Reload history'];
  return <main className="min-h-screen bg-[#0d1117] p-4 text-white">
    <h1 className="text-xl font-bold">PixTaffy · Synthetic layers fixture</h1>
    <p className="my-3 text-sm">Four registered PNGs. No account or cloud data.</p>
    <nav hidden={new URLSearchParams(location.search).has('unsupported')} className="relative z-[130] flex max-w-[520px] flex-wrap gap-2" aria-label="Fixture states">{controls.map(label => <button key={label} type="button" className="min-h-11 rounded-lg border border-teal-700 px-3 text-sm" onClick={() => {
      reset(); if (label === 'New split') { setSplitGeneration(null); setSet(undefined); setRoute('credits'); }
      if (label === 'Reload history') { const saved = localStorage.getItem('synthetic-layer-history'); if (saved) setSplitGeneration(JSON.parse(saved)); }
      if (label === 'Credits') setRoute('credits'); if (label === 'BYOK') setRoute('key'); if (label === 'Guest') setRoute(null);
      if (label === 'Running') { creativeJobStore.begin(key); creativeJobStore.set(key, { startedAt: Date.now() - 75000, elapsedSeconds: 75 }); }
      if (label === 'Failed') creativeJobStore.set(key, { state: 'failed', retryable: true, message: 'The request was interrupted. Retry with the same request id.' });
      if (label === 'Done') creativeJobStore.set(key, { state: 'done' });
      if (label === 'Preview') setView('preview'); if (label === 'Build Studio') setView('build');
    }}>{label}</button>)}</nav>
    <div aria-label="Version strip" className="flex gap-2">{generation.versions.map((entry, index) => <button key={entry.id} type="button" className="min-h-11 px-3 text-sm" onClick={() => setSplitGeneration({ ...generation, currentVersionIndex: index })}>{entry.label}</button>)}</div>
    <img alt="Synthetic source poster" src={source} className="mt-8 w-full max-w-xl rounded-xl" />
    {view === 'panel' && <LayersPanel generation={generation} version={version} route={route} onClose={() => setView('preview')} onChange={change}
      execute={async ({ signal, request, route: requestRoute }) => {
        ((window as any).__syntheticLayerRequests ||= []).push({ route: requestRoute, count: request.params.layerCount, size: request.params.imageSize }); await new Promise(resolve => setTimeout(resolve, 900)); return signal.aborted ? 'cancelled' : { kind: 'split_layers', modelId: 'gemini-nano-banana-3', outputs: baseSet.layers, providerImageCount: 4 }; }} />}
    {view === 'preview' && <ImageDisplay generation={generation} creativeRoute={null} onLayersChange={change}
      onExpandRefinementPrompt={async () => ''} onResizeCanvasRefine={async () => {}} onDeleteRefinementVersion={async () => {}}
      onRefine={() => {}} onAnalyzeRefinePrompt={async () => ''} isRefining={false} onCopy={() => {}} onDelete={() => {}} onVersionChange={() => {}}
      selectedModel="openai-2.5" onModelChange={() => {}} resizeAspectRatios={[]} options={{ visualStyles: [], graphicTypes: [], brandColors: [], aspectRatios: [] } as any} onOpenBuildStudio={() => setView('build')} />}
    {view === 'build' && <BuildStudio generation={generation} version={version} onClose={() => setView('panel')} />}
  </main>;
};
createRoot(document.getElementById('root')!).render(<Fixture />);
