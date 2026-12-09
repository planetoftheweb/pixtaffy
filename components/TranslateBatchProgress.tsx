import React from 'react';
import { Tip } from './settings/Tip';
import type { TranslateRow } from '../services/translateService';
export function TranslateBatchProgress({ rows, onCancel }: { rows: TranslateRow[]; onCancel: () => void }) {
  const generations = [...new Set(rows.map(row => row.generationId))];
  const running = rows.some(row => row.state === 'queued' || row.state === 'running');
  return <aside aria-label="Translation progress" className="fixed right-2 bottom-2 z-[100] w-[calc(100%-1rem)] max-w-sm rounded-xl border border-slate-500/30 bg-white p-3 shadow-xl dark:bg-[#161b22] text-slate-900 dark:text-slate-100">
    <div className="flex items-center justify-between"><h2 className="text-sm font-bold">Translation progress</h2><button type="button" className="focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-teal relative min-h-11 min-w-11 px-3 text-[12px] font-semibold" onClick={onCancel}>{running ? 'Cancel' : 'Dismiss'}<Tip title={running ? 'Cancel batch' : 'Dismiss progress'} text="Keeps completed versions. Stops queuing requests and discards later results. The provider may still bill for in-flight work." /></button></div>
    <p className="text-[12px] font-semibold">{rows.filter(row => row.state === 'done').length}/{rows.length} kept. The provider may still bill for in-flight work after cancel.</p>
    <ul className="max-h-[30dvh] overflow-y-auto" aria-live="polite">{rows.map(row => <li key={row.idempotencyKey} className="border-t border-slate-500/20 py-2 text-[12px] font-semibold break-words">Image {generations.indexOf(row.generationId) + 1} · {row.language} · {row.state}{row.detail && <p className="text-amber-700 dark:text-amber-400">{row.detail}</p>}</li>)}</ul>
  </aside>;
}
