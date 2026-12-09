import { useEffect, useRef, type RefObject } from 'react';
import type { Universe } from './api';
import { CARD, MONO, REALITY_HEX, SLOTS, isAlive, secs, shortBranch } from './theme';

const PROD = { x: 235, y: 130, r: 30 };
const NODE = { x: 400, w: 152, h: 46 };
const ROWS = [46, 130, 214];

const curve = (toY: number) => `M${PROD.x + PROD.r} ${PROD.y} C 335 ${PROD.y}, 335 ${toY}, ${NODE.x} ${toY}`;

/** Two glowing packets that ride the curve. Position is updated on the DOM node, not through React state. */
function Packets({ pathRef, color }: { pathRef: RefObject<SVGPathElement | null>; color: string }) {
  const dots = useRef<(SVGCircleElement | null)[]>([]);
  useEffect(() => {
    const path = pathRef.current;
    if (!path || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const total = path.getTotalLength();
    let raf = 0;
    const tick = (now: number) => {
      dots.current.forEach((dot, i) => {
        if (!dot) return;
        const t = (now / 2200 + i * 0.5) % 1;
        const p = path.getPointAtLength(t * total);
        dot.setAttribute('cx', String(p.x));
        dot.setAttribute('cy', String(p.y));
        dot.setAttribute('opacity', String(Math.sin(t * Math.PI)));
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [pathRef]);
  return (
    <>
      {[0, 1].map((i) => (
        <circle
          key={i}
          ref={(el) => {
            dots.current[i] = el;
          }}
          r="3.5"
          fill={color}
          opacity="0"
          style={{ filter: `drop-shadow(0 0 5px ${color})` }}
        />
      ))}
    </>
  );
}

function Branch({ index, u, epoch }: { index: number; u?: Universe; epoch: string }) {
  const slot = SLOTS[index];
  const y = ROWS[index];
  const alive = isAlive(u);
  const pathRef = useRef<SVGPathElement | null>(null);
  const status = !u
    ? { text: 'standby', cls: 'fill-zinc-500' }
    : u.status === 'collapsed'
      ? { text: 'DELETED', cls: 'fill-rose-400' }
      : u.status === 'error'
        ? { text: 'ERROR', cls: 'fill-rose-400' }
        : u.timings.fork !== undefined
          ? { text: `fork ${secs(u.timings.fork)}`, cls: 'fill-zinc-300' }
          : { text: 'forking…', cls: 'fill-zinc-400' };
  return (
    <g opacity={u && !alive ? 0.3 : u ? 1 : 0.4}>
      <path d={curve(y)} fill="none" stroke={slot.hex} strokeWidth="9" opacity="0.18" filter="url(#mv-blur)" />
      <path
        key={u ? `${epoch}-${index}` : `idle-${index}`}
        ref={pathRef}
        d={curve(y)}
        fill="none"
        stroke={slot.hex}
        strokeWidth="2"
        strokeLinecap="round"
        pathLength={1}
        className={u ? 'mv-draw' : undefined}
        strokeDasharray={u ? undefined : '3 5'}
      />
      {alive && <Packets key={`${epoch}-${index}`} pathRef={pathRef} color={slot.hex} />}
      <rect
        x={NODE.x}
        y={y - NODE.h / 2}
        width={NODE.w}
        height={NODE.h}
        rx="9"
        fill="#18181b"
        stroke={slot.hex}
        strokeOpacity={u ? 0.9 : 0.4}
      />
      <text
        x={NODE.x + 12}
        y={y - 3}
        fill={slot.hex}
        className="text-[11px] font-semibold"
        style={{ fontFamily: 'ui-monospace, monospace' }}
      >
        {u ? shortBranch(u.branch) : `universe-${slot.name.toLowerCase()}`}
      </text>
      <text
        x={NODE.x + 12}
        y={y + 13}
        className={`text-[10px] ${status.cls}`}
        style={{ fontFamily: 'ui-monospace, monospace' }}
      >
        {status.text}
      </text>
    </g>
  );
}

export function Topology({ universes, loaded }: { universes: Universe[]; loaded: boolean }) {
  // New fork set means the curves redraw.
  const epoch = universes.map((u) => u.id).join('|');
  return (
    <section className={`${CARD} p-4`}>
      <header className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-zinc-200">Lakehouse → Lakebase branches</h2>
        <span className={`${MONO} text-[11px] text-zinc-500`}>copy-on-write</span>
      </header>
      <svg
        viewBox="0 0 560 260"
        className="h-auto w-full"
        role="img"
        aria-label="Unity Catalog syncs to the production branch, which forks into three universe branches"
      >
        <defs>
          <filter id="mv-blur" x="-20%" y="-50%" width="140%" height="200%">
            <feGaussianBlur stdDeviation="4" />
          </filter>
        </defs>

        <rect x="8" y="106" width="104" height="48" rx="10" fill="#18181b" stroke="#52525b" />
        <text x="60" y="127" textAnchor="middle" className="fill-zinc-200 text-[11px] font-semibold">
          Unity Catalog
        </text>
        <text
          x="60"
          y="143"
          textAnchor="middle"
          className="fill-zinc-500 text-[10px]"
          style={{ fontFamily: 'ui-monospace, monospace' }}
        >
          Delta
        </text>

        <line x1="112" y1="130" x2="203" y2="130" stroke={REALITY_HEX} strokeWidth="1.5" className="mv-flow" />
        <text
          x="168"
          y="119"
          textAnchor="middle"
          className="fill-zinc-500 text-[9px]"
          style={{ fontFamily: 'ui-monospace, monospace' }}
        >
          Synced Table →
        </text>

        <circle
          cx={PROD.x}
          cy={PROD.y}
          r={PROD.r}
          fill="none"
          stroke={REALITY_HEX}
          strokeWidth="1.5"
          className="mv-ring"
        />
        <circle
          cx={PROD.x}
          cy={PROD.y}
          r={PROD.r}
          fill="#18181b"
          stroke={REALITY_HEX}
          strokeWidth="1.5"
          strokeDasharray="4 3"
        />
        <text
          x={PROD.x}
          y={PROD.y - 2}
          textAnchor="middle"
          className="fill-slate-300 text-[11px] font-semibold"
          style={{ fontFamily: 'ui-monospace, monospace' }}
        >
          prod
        </text>
        <text
          x={PROD.x}
          y={PROD.y + 12}
          textAnchor="middle"
          className="fill-slate-500 text-[9px]"
          style={{ fontFamily: 'ui-monospace, monospace' }}
        >
          (U0)
        </text>

        {SLOTS.map((slot, i) => (
          <Branch key={slot.name} index={i} u={universes[i]} epoch={epoch} />
        ))}
      </svg>
      {!loaded && <p className="mt-1 text-center text-xs text-zinc-500">Connecting to production…</p>}
    </section>
  );
}
