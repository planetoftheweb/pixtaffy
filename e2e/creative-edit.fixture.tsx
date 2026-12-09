// Synthetic offline fixture. No callable, authentication or provider traffic.
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EditPanel, type CreativeResultHandler } from '../components/EditPanel';
import { DownloadMenu } from '../components/DownloadMenu';
import { ImageDisplay } from '../components/ImageDisplay';
import { applyEditResult, undoEditVersion } from '../services/layerService';
import type { CreativeActionResult, CreativeActionRoute, Generation } from '../types';
const canvas = document.createElement('canvas'); canvas.width = new URLSearchParams(location.search).has('unsupported') ? 2048 : 1024; canvas.height = new URLSearchParams(location.search).has('unsupported') ? 1024 : 576;
const ctx = canvas.getContext('2d')!;
ctx.fillStyle = '#163944'; ctx.fillRect(0, 0, 1024, 576);
ctx.fillStyle = '#2dd4bf'; ctx.font = 'bold 62px sans-serif'; ctx.fillText('MAKE ROOM', 66, 110);
ctx.fillStyle = '#e2e8f0'; ctx.font = '28px sans-serif'; ctx.fillText('FOR YOUR NEXT IDEA', 68, 160);
ctx.fillStyle = '#fbbf24'; ctx.beginPath(); ctx.arc(770, 170, 80, 0, Math.PI * 2); ctx.fill();
ctx.fillStyle = '#f1f5f9'; ctx.fillRect(380, 250, 180, 150); ctx.beginPath(); ctx.arc(565, 300, 45, 0, Math.PI * 2); ctx.lineWidth = 22; ctx.strokeStyle = '#f1f5f9'; ctx.stroke();
ctx.fillStyle = '#64748b'; ctx.fillRect(0, 420, 1024, 156);
const original = canvas.toDataURL('image/png');
ctx.clearRect(0, 0, 1024, 576); ctx.fillStyle = '#f1f5f9'; ctx.fillRect(380, 250, 180, 150); ctx.beginPath(); ctx.arc(565, 300, 45, 0, Math.PI * 2); ctx.stroke();
const alpha = canvas.toDataURL('image/png');
const initial = { id: 'synthetic-generation', createdAt: 1, folderId: 'inbox', modelId: 'openai-2.5', config: { prompt: 'Synthetic coffee poster', aspectRatio: '16:9', colorSchemeId: 'synthetic', visualStyleId: 'synthetic-brand' }, currentVersionIndex: 0,
 versions: [{ id: 'synthetic-source', number: 1, label: 'Original', timestamp: 1, type: 'generation', imageData: original.split(',')[1], imageUrl: original, mimeType: 'image/png', modelId: 'openai-2.5' }] } as Generation;
function Fixture() {
 const [generation, setGeneration] = useState(initial), [route, setRoute] = useState<CreativeActionRoute | null>('key'), [closed, setClosed] = useState(false), [slow, setSlow] = useState(false);
 const version = generation.versions[generation.currentVersionIndex];
 const result = (kind: CreativeActionResult['kind']): CreativeActionResult => ({ kind, modelId: 'gemini-nano-banana-3', providerImageCount: 1,
  outputs: [{ index: 0, imageUrl: kind === 'cutout' ? alpha : original, storagePath: 'synthetic/offline.png', width: 1024, height: 576, mimeType: 'image/png', hasAlpha: kind === 'cutout' }] });
 const onResult: CreativeResultHandler = async (_g, v, output, metadata) => { setGeneration(g => applyEditResult(g, v, output.outputs[0], metadata)); };
 useEffect(() => { const handler = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !(e.target as HTMLElement).closest('input,textarea')) { e.preventDefault(); setGeneration(g => undoEditVersion(g, g.versions[g.currentVersionIndex].id)); } }; window.addEventListener('keydown', handler); return () => window.removeEventListener('keydown', handler); }, []);
 const execute: typeof import('../services/creativeActionService').runCreativeAction = async ({ request, signal }) => { (window as any).__syntheticRequest = request; await new Promise(resolve => setTimeout(resolve, slow ? 10000 : 50)); return signal.aborted ? 'cancelled' : result(request.kind); };
 return <main className="min-h-screen bg-[#0d1117] p-4 text-slate-100 text-sm">
  <h1 className="text-xl font-bold">PixTaffy · Edit studio</h1><p className="my-2 text-[12px]">Synthetic fixture. Every model call is mocked.</p>
  <nav className="flex flex-wrap gap-2 mb-4">{['BYOK', 'Credits', 'Guest', 'Checkerboard', 'Reset', 'Slow'].map(label => <button key={label} className="min-h-11 min-w-11 px-3 rounded-lg border border-teal-700 focus-visible:ring-2" onClick={() => { if (label === 'BYOK') setRoute('key'); if (label === 'Credits') setRoute('credits'); if (label === 'Guest') setRoute(null); if (label === 'Reset') { setGeneration(initial); setClosed(false); } if (label === 'Checkerboard') void onResult(generation.id, version.id, result('cutout'), { action: 'cutout' }); if (label === 'Slow') setSlow(v => !v); }}>{label}</button>)}</nav>
  <div className="grid gap-4 lg:grid-cols-2 max-w-6xl">
   <div><img alt="Synthetic coffee poster" src={version.imageUrl} className="w-full rounded-xl" style={version.hasAlpha ? { backgroundImage: 'conic-gradient(#94a3b8 25%, #e2e8f0 0 50%, #94a3b8 0 75%, #e2e8f0 0)', backgroundSize: '20px 20px' } : undefined} />
    <div aria-label="Version strip" className="flex flex-wrap gap-2 my-3">{generation.versions.map((v, index) => <button key={v.id} className="min-h-11 px-3 border rounded-lg focus-visible:ring-2" onClick={() => setGeneration({ ...generation, currentVersionIndex: index })}>{v.label}</button>)}</div>
    <DownloadMenu mode="this-and-all" currentGeneration={generation} allGenerations={[generation]} creativeRoute={route} onCreativeResult={onResult} execute={execute} align="left" />
   </div>
   {!closed && <div className="p-3 rounded-2xl bg-[#161b22] border border-slate-700"><EditPanel key={version.id} generation={generation} version={version} route={route} onResult={onResult} onClose={() => setClosed(true)} colors={['#14B8A6', '#F59E0B', '#FFFFFF']} execute={execute}>
    <p className="text-[12px] mb-2">Whole image uses the existing refine pipeline and picker model.</p><label className="text-[12px]">Current model: GPT Image 2.5<textarea aria-label="Whole image prompt" className="block w-full min-h-11 p-2 bg-slate-800 rounded-lg text-sm" placeholder="Make the background darker" /></label>
   </EditPanel></div>}
  </div>
  <details className="mt-8"><summary>Actual preview and version strip</summary><ImageDisplay generation={generation} creativeRoute={route} onCreativeResult={onResult} onRefine={() => {}} onAnalyzeRefinePrompt={async () => ''} onExpandRefinementPrompt={async () => ''} onResizeCanvasRefine={async () => {}} onDeleteRefinementVersion={async () => {}} isRefining={false} onCopy={() => {}} onDelete={() => {}} onVersionChange={index => setGeneration({ ...generation, currentVersionIndex: index })} selectedModel="openai-2.5" onModelChange={() => {}} resizeAspectRatios={[]} options={{ visualStyles: [{ id: 'synthetic-brand', name: 'Synthetic guideline', description: 'Fonts: Acme Sans, Acme Serif' }], graphicTypes: [], brandColors: [], aspectRatios: [] } as any} /></details>
 </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
