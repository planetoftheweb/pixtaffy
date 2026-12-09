import React, { useEffect, useRef, useState } from 'react';
import { Tip } from './settings/Tip';
import { useConfirmAction } from '../hooks/useConfirmAction';
import { filterTranslateLanguages, parseGlossary, SUGGESTED_LANGUAGES, TRANSLATE_LANGUAGES, type TranslateItem } from '../services/translateService';
import { getCreativeActionMillicredits, getTranslateBatchTotal } from '../services/billingService';
import type { CreativeActionRoute } from '../types';
const control = 'relative min-h-11 min-w-11 rounded-lg px-3 text-[12px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-teal';
export function TranslatePanel({ items, route, onClose, onStart, error = '' }: {
  items: TranslateItem[]; route: CreativeActionRoute | null; onClose: () => void;
  onStart: (languages: string[], glossary: string[]) => void; error?: string;
}) {
  const [search, setSearch] = useState(''), [selected, setSelected] = useState<string[]>([]), [glossary, setGlossary] = useState('');
  const panel = useRef<HTMLElement>(null), searchRef = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');
  const requests = items.length * selected.length;
  const total = items.reduce((sum, item) => sum + getTranslateBatchTotal(1, selected.length,
    route === 'key' ? (item.imageSize === '1K' ? 0.0336 : 0.0504) : getCreativeActionMillicredits('translate', item) / 1000), 0);
  const start = () => {
    if (!route) { setMessage('Sign in with credits or add your own Gemini key in Settings.'); return; }
    try { onStart(selected, parseGlossary(glossary)); } catch (error) { setMessage((error as Error).message); }
  };
  const confirm = useConfirmAction({ onConfirm: start, timeoutMs: 2500 });
  useEffect(() => { panel.current?.focus(); }, []);
  const handleTranslateClick = () => {
    if (!selected.length || requests > 20 || error) return;
    if (requests > 1) confirm.trigger('translate'); else start();
  };
  const toggle = (code: string) => { confirm.reset(); setSelected(current => current.includes(code) ? current.filter(value => value !== code) : [...current, code]); };
  const chip = (language: { code: string; name: string }) => <button key={language.code} type="button" className={`${control} ${selected.includes(language.code) ? 'bg-brand-teal text-[#0d1117] hover:bg-teal-600' : 'bg-slate-500/10'}`} aria-pressed={selected.includes(language.code)} onClick={() => toggle(language.code)}>
    {language.name}<Tip title={language.name} text={`Translate slide text to ${language.code} with Nano Banana 3, preserving layout, fonts and colors.`} />
  </button>;
  return <section ref={panel} tabIndex={-1} aria-label="Translate text" onKeyDown={event => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    event.preventDefault();
    const active = document.activeElement as HTMLElement | null;
    if (active && panel.current?.contains(active) && active.matches('input,textarea,select,[contenteditable]:not([contenteditable="false"])')) {
      if (active === searchRef.current) setSearch('');
      active.blur(); panel.current?.focus();
    } else if (search) { setSearch(''); panel.current?.focus(); }
    else onClose();
  }} className="fixed inset-x-0 bottom-0 z-[110] max-h-[85dvh] overflow-y-auto rounded-t-2xl border border-slate-500/30 bg-white p-4 text-slate-900 shadow-2xl dark:bg-[#161b22] dark:text-slate-100 sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-[440px] sm:rounded-2xl">
    <div className="flex items-center justify-between"><h2 className="text-sm font-bold">Translate text</h2><button type="button" className={control} onClick={onClose} aria-label="Close translate"><span aria-hidden>×</span><Tip title="Close translate" text="Close the language picker. Running translations continue in the progress list." /></button></div>
    <p className="text-[12px] font-semibold">{items.length} images · {selected.length} languages selected</p>
    <label className="relative block mt-3"><span className="text-[12px] font-semibold">Search languages</span><input ref={searchRef} value={search} onChange={event => setSearch(event.target.value)} className={`${control} block w-full border border-slate-500/40 bg-transparent`} placeholder="Name or language code" /><Tip title="Search languages" text="Find a target by name or BCP-47 code. Escape clears search before closing this sheet." /></label>
    <p className="mt-3 mb-2 text-[12px] font-bold uppercase tracking-wide">{search ? 'Matches' : 'Suggested'}</p>
    <div className="flex flex-wrap gap-2">{(search ? filterTranslateLanguages(search) : SUGGESTED_LANGUAGES.map(code => TRANSLATE_LANGUAGES.find(language => language.code === code)!)).map(chip)}</div>
    {!search && <details className="mt-2"><summary className={`${control} cursor-pointer py-3`}>All languages<Tip title="All languages" text="Show every supported target language." /></summary><div className="flex flex-wrap gap-2">{TRANSLATE_LANGUAGES.filter(language => !SUGGESTED_LANGUAGES.some(code => code === language.code)).map(chip)}</div></details>}
    <label className="relative block mt-3"><span className="text-[12px] font-semibold">Do not translate (optional)</span><textarea value={glossary} maxLength={500} onChange={event => { confirm.reset(); setGlossary(event.target.value); }} className={`${control} block w-full border border-slate-500/40 bg-transparent py-2`} placeholder="Product names, one per line or comma separated" /><Tip title="Keep terms verbatim" text="Up to 30 terms and 500 characters. These terms stay unchanged in every translated version." /></label>
    <p className="mt-3 text-[12px] font-semibold">Nano Banana 3 · {[...new Set(items.map(item => item.imageSize))].join(' / ')} · {requests} requests · {route === 'key' ? `about $${total.toFixed(4)} plus input and thinking` : `${total} credits`}</p>
    <p className="text-[12px] font-semibold">20 requests maximum per batch. Earlier credit requests count toward the hourly allowance.</p>
    {!route && <p className="text-[12px] font-semibold">Sign in with credits or your own Gemini key to translate. Nano Banana 3 costs 2 credits per image and language at 1K or 2K.</p>}
    {(error || message || requests > 20) && <p role="status" className="text-[12px] font-semibold text-amber-700 dark:text-amber-400">{error || message || 'Choose fewer languages or images. The batch exceeds the 20 request hourly allowance.'}</p>}
    <button type="button" aria-disabled={!selected.length || requests > 20 || !!error} className={`${control} mt-3 w-full ${confirm.armedKey ? 'bg-amber-500 text-[#0d1117] animate-pulse' : 'bg-brand-teal text-[#0d1117] hover:bg-teal-600'}`} {...confirm.bindDisarmOnBlur('translate')} onClick={handleTranslateClick}>{confirm.armedKey ? 'Sure?' : 'Translate'}<Tip title={confirm.armedKey ? 'Confirm translation' : 'Translate with Nano Banana 3'} text={!route ? 'Sign in with credits or your own Gemini key. 2 credits per image per language at 1K or 2K.' : `${requests} requests, ${route === 'key' ? `about $${total.toFixed(4)} plus input and thinking` : `${total} credits`}. Batches require a second tap within 2.5 seconds. Source plus brand references must fit within 14 total images. Nothing is silently dropped.`} /></button>
  </section>;
}
