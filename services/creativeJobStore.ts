import type { CreativeActionResult, CreativeActionRequest } from '../types';
export type CreativeJobState = 'idle' | 'confirming' | 'running' | 'storing' | 'done' | 'failed' | 'cancelled';
export interface CreativeJob {
  state: CreativeJobState; idempotencyKey: string; startedAt: number; elapsedSeconds: number;
  request?: CreativeActionRequest; retryable?: boolean; message?: string; result?: CreativeActionResult;
}
const jobs = new Map<string, CreativeJob>();
const listeners = new Set<() => void>();
const idle: CreativeJob = { state: 'idle', idempotencyKey: '', startedAt: 0, elapsedSeconds: 0 };
const publish = (key: string, job: CreativeJob) => { jobs.set(key, job); listeners.forEach(listener => listener()); return job; };
export const creativeJobStore = {
  get: (key: string): CreativeJob => jobs.get(key) || idle,
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  begin(key: string, retry = false, kind = 'layers'): CreativeJob {
    const previous = this.get(key);
    const idempotencyKey = retry && previous.retryable ? previous.idempotencyKey : `${kind}-${crypto.randomUUID()}`;
    return publish(key, { state: 'running', idempotencyKey, startedAt: Date.now(), elapsedSeconds: 0 });
  },
  set(key: string, patch: Partial<CreativeJob>) { return publish(key, { ...this.get(key), ...patch }); },
  tick(key: string) { const job = this.get(key); if (['running', 'storing'].includes(job.state)) this.set(key, { elapsedSeconds: Math.floor((Date.now() - job.startedAt) / 1000) }); },
  cancel(key: string) { this.set(key, { state: 'cancelled', retryable: false, message: 'Stopped waiting. Google may still bill for this request.' }); },
  accept(key: string, id: string, result: CreativeActionResult): boolean {
    const job = this.get(key);
    if (job.idempotencyKey !== id || job.state === 'cancelled') return false;
    this.set(key, { state: 'done', result }); return true;
  },
};
