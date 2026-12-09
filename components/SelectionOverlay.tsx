import React, { useRef, useState } from 'react';
import type { BrushStroke, SelectionPoint } from '../services/selectionMask';
export interface SelectionState { point: SelectionPoint | null; strokes: BrushStroke[] }
const clamp = (n: number) => Math.max(0, Math.min(1, n));
export function SelectionOverlay({ imageUrl, selection, onChange, brush, width = 1024 }: {
  imageUrl: string; selection: SelectionState; onChange: (value: SelectionState) => void; brush: boolean; width?: number;
}) {
  const drawing = useRef(false);
  const [height, setHeight] = useState(width);
  const point = (e: React.PointerEvent) => { const r = e.currentTarget.getBoundingClientRect(); return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) }; };
  return <div role="application" tabIndex={0} aria-label="Image object selection. Arrow keys move selection. Shift moves faster."
    className="relative touch-none rounded-xl overflow-hidden ring-1 ring-teal-600 focus-visible:ring-2"
    onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); drawing.current = true; const p = point(e);
      onChange(brush ? { point: null, strokes: [...selection.strokes, { points: [p], radius: width * 0.035 }] } : { point: p, strokes: [] }); }}
    onPointerMove={e => { if (!drawing.current || !brush) return; const strokes = selection.strokes.slice(); const last = strokes.pop(); if (last) onChange({ point: null, strokes: [...strokes, { ...last, points: [...last.points, point(e)] }] }); }}
    onPointerUp={() => { drawing.current = false; }} onPointerCancel={() => { drawing.current = false; }}
    onKeyDown={e => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation(); const step = e.shiftKey ? 0.05 : 0.01;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      const move = (p: SelectionPoint) => ({ x: clamp(p.x + dx), y: clamp(p.y + dy) });
      onChange(selection.strokes.length ? { point: null, strokes: selection.strokes.map(s => ({ ...s, points: s.points.map(move) })) } : { point: move(selection.point || { x: 0.5, y: 0.5 }), strokes: [] });
    }}>
    <img onLoad={e => setHeight(width * e.currentTarget.naturalHeight / e.currentTarget.naturalWidth)} src={imageUrl} alt="Select an object to edit" className="w-full pointer-events-none" draggable={false} />
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full pointer-events-none" aria-hidden="true">
      {selection.strokes.map((s, i) => <polyline key={i} points={s.points.map(p => `${p.x * width},${p.y * height}`).join(' ')} stroke="#2dd4bf" strokeOpacity="0.65" fill="none" strokeWidth={s.radius * 2} strokeLinecap="round" strokeLinejoin="round" />)}
      {selection.point && <circle cx={selection.point.x * width} cy={selection.point.y * height} r={width * 0.02} fill="#2dd4bf" stroke="white" strokeWidth={width * 0.005} />}
    </svg>
    <span className="sr-only" aria-live="polite">{selection.point ? `Selection at ${Math.round(selection.point.x * 100)} percent across, ${Math.round(selection.point.y * 100)} percent down` : `${selection.strokes.length} brush strokes selected${selection.strokes[0]?.points[0] ? ` at ${Math.round(selection.strokes[0].points[0].x * 100)} percent across, ${Math.round(selection.strokes[0].points[0].y * 100)} percent down` : ''}`}</span>
  </div>;
}
