import type { Kpis, Universe } from './api';

/** Reality (production / Universe 0) is slate-400. */
export const REALITY_HEX = '#94a3b8';

/** One entry per universe slot. Class names are written out in full so Tailwind can see them. */
export const SLOTS = [
  {
    name: 'A',
    hex: '#22d3ee',
    text: 'text-cyan-400',
    dot: 'bg-cyan-400',
    border: 'border-cyan-400/40',
    glow: 'shadow-[0_0_32px_-14px_#22d3ee]',
  },
  {
    name: 'B',
    hex: '#a78bfa',
    text: 'text-violet-400',
    dot: 'bg-violet-400',
    border: 'border-violet-400/40',
    glow: 'shadow-[0_0_32px_-14px_#a78bfa]',
  },
  {
    name: 'C',
    hex: '#fbbf24',
    text: 'text-amber-400',
    dot: 'bg-amber-400',
    border: 'border-amber-400/40',
    glow: 'shadow-[0_0_32px_-14px_#fbbf24]',
  },
] as const;

export const CARD = 'rounded-xl border border-white/10 bg-zinc-900/60 backdrop-blur';
export const MONO = 'font-mono tabular-nums';

export const money = (n: number) => `$${Math.round(n).toLocaleString()}`;
export const secs = (ms?: number) => (ms === undefined ? '' : `${(ms / 1000).toFixed(1)}s`);
export const signedPct = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;

/** Percent change of a universe's revenue against reality, or undefined until both exist. */
export function revenueDeltaPct(u: Universe | undefined, reality: Kpis | undefined): number | undefined {
  if (!u?.kpis || !reality || reality.revenue === 0) return undefined;
  return ((u.kpis.revenue - reality.revenue) / Math.abs(reality.revenue)) * 100;
}

/** A universe that still occupies a branch and should look alive on the graph. */
export const isAlive = (u: Universe | undefined): u is Universe =>
  u !== undefined && u.status !== 'collapsed' && u.status !== 'error';

export const shortBranch = (branch: string) => (branch.split('/').pop() ?? branch).slice(0, 20);
