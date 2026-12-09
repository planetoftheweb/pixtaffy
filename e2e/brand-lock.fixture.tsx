// Offline synthetic data rendered through the production toolbar and preview.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ControlPanel } from '../components/ControlPanel';
import { ImageDisplay } from '../components/ImageDisplay';
import { activeBrand, emptyBrandLock, prepareBrandLock } from '../services/brandLockService';
import { applyEditResult } from '../services/layerService';
import { getVersionOriginalBlob } from '../services/batchExportService';
import type { BrandLockSettings, Generation, GenerationConfig } from '../types';
const canvas = document.createElement('canvas'); canvas.width = 1024; canvas.height = 576;
const ctx = canvas.getContext('2d')!;
ctx.fillStyle = '#DD2244'; ctx.fillRect(0, 0, canvas.width, canvas.height);
ctx.fillStyle = '#FFFFFF'; ctx.font = 'bold 60px sans-serif'; ctx.fillText('YOUR NEXT IDEA', 60, 160);
ctx.font = '30px sans-serif'; ctx.fillText('Brand consistency, one palette', 60, 230);
const original = canvas.toDataURL('image/png');
ctx.fillStyle = '#F59E0B'; ctx.fillRect(0, 0, canvas.width, canvas.height);
ctx.fillStyle = '#FFFFFF'; ctx.font = 'bold 60px sans-serif'; ctx.fillText('YOUR NEXT IDEA', 60, 160);
const fixed = canvas.toDataURL('image/png');
const initial = { id: 'synthetic', createdAt: 1, modelId: 'gemini-nano-banana-3', folderId: 'deck', config: { prompt: 'Synthetic brand poster', aspectRatio: '16:9', graphicTypeId: 'poster', colorSchemeId: 'active', visualStyleId: 'brand', customInstructions: 'Fonts: Design Doc Sans', svgMode: 'static' }, currentVersionIndex: 0,
  versions: [{ id: 'source', number: 1, label: 'Original', timestamp: 1, type: 'generation', imageData: original.split(',')[1], imageUrl: original, mimeType: 'image/png', modelId: 'gemini-nano-banana-3' }] } as Generation;
const options: any = { brandColors: [{ id: 'active', name: 'Active palette', colors: ['#14B8A6', '#F59E0B', '#FFFFFF'], scope: 'system' }], visualStyles: [{ id: 'brand', name: 'Brand guidelines', description: 'Fonts: Acme Sans', fonts: ['Acme Serif'], scope: 'system' }], graphicTypes: [{ id: 'poster', name: 'Poster', scope: 'system' }], aspectRatios: [{ id: 'wide', name: 'Wide', value: '16:9', label: '16:9 Wide', scope: 'system' }] };
function Fixture() {
  const [config, setConfig] = useState<GenerationConfig>(initial.config), [lock, setLock] = useState<BrandLockSettings>(emptyBrandLock), [generation, setGeneration] = useState(initial);
  const [model, setModel] = useState('gemini-nano-banana-3');
  const brand = activeBrand(config, options.brandColors, options.visualStyles);
  const candidates = Array.from({ length: 14 }, (_, i) => ({ ref: { id: `reference-${i}`, source: 'generation' as const, generationId: 'synthetic', versionId: 'source', folderId: 'deck' }, label: `Reference ${i + 1}`, imageUrl: original }));
  const control = { settings: lock, onChange: setLock, ...brand, candidates, folders: [{ id: 'deck', name: 'Launch deck' }] };
  const prepare = (source = 0, mask = 0) => prepareBrandLock(lock, brand.colors, brand.fonts, () => getVersionOriginalBlob('synthetic', initial.versions[0]), source, mask);
  return <main className="dark min-h-screen bg-[#0d1117] text-slate-100 text-sm p-3">
    <h1 className="text-lg font-bold mb-3">PixTaffy · Brand Lock</h1>
    <ControlPanel {...({ config, setConfig, onGenerate: () => {}, isGenerating: false, options, setOptions: { setBrandColors: () => {}, setVisualStyles: () => {}, setGraphicTypes: () => {}, setAspectRatios: () => {} }, onUploadGuidelines: () => {}, isAnalyzing: false, user: null, selectedModel: model, onModelChange: setModel, hasGenerated: true, brandLockControl: control } as any)} />
    <div className="mt-4 h-[650px] relative"><ImageDisplay generation={generation} activeColors={brand.colors} activeFonts={brand.fonts} brandLockControl={control} prepareBrandLock={prepare} creativeRoute="key"
      executeCreativeAction={async ({ request }) => { (window as any).__brandRequest = request; return { kind: 'edit_object', modelId: 'gemini-nano-banana-3', providerImageCount: 1, outputs: [{ index: 0, imageUrl: fixed, storagePath: 'synthetic/local.png', width: 1024, height: 576, mimeType: 'image/png' }] }; }}
      onCreativeResult={async (_g, v, result, metadata) => { setGeneration(g => { const next = applyEditResult(g, v, result.outputs[0], metadata); (window as any).__brandVersionProof = { count: next.versions.length, sourceUnchanged: JSON.stringify(g.versions[0]) === JSON.stringify(next.versions[0]), parentVersionId: next.versions[1].parentVersionId, action: metadata.action, hex: metadata.hex }; return next; }); }}
      onRefine={() => {}} onAnalyzeRefinePrompt={async () => ''} onExpandRefinementPrompt={async () => ''} onResizeCanvasRefine={async () => {}} onDeleteRefinementVersion={async () => {}} isRefining={false} onVersionChange={index => setGeneration(g => ({ ...g, currentVersionIndex: index }))} selectedModel={model} onModelChange={setModel} resizeAspectRatios={[]} options={options} />
    </div>
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
