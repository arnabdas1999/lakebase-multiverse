import type { Kpis, Universe } from './api';
import { CARD, MONO, REALITY_HEX, SLOTS, revenueDeltaPct, signedPct } from './theme';

const X0 = 54;
const X1 = 540;
const Y0 = 24;
const Y1 = 214;
const ZERO = (Y0 + Y1) / 2;
const WEEKS = 6;
// Eased ramp from reality (week 0) to the simulated end state (week 6).
const RAMP = [0, 0.22, 0.45, 0.65, 0.82, 0.93, 1];

const niceMax = (v: number) => {
  const steps = [5, 10, 20, 25, 50, 100, 200, 500];
  return steps.find((s) => s >= v) ?? Math.ceil(v / 100) * 100;
};

export function Divergence({ universes, reality }: { universes: Universe[]; reality?: Kpis }) {
  const rows = universes.flatMap((u, i) => {
    const end = revenueDeltaPct(u, reality);
    return end === undefined || u.status === 'error' ? [] : [{ u, i, end }];
  });
  const max = niceMax(Math.max(5, ...rows.map((r) => Math.abs(r.end))));
  const x = (w: number) => X0 + (w / WEEKS) * (X1 - X0);
  const y = (pct: number) => ZERO - (pct / max) * (ZERO - Y0);
  const epoch = rows.map((r) => r.u.id).join('|');

  return (
    <section className={`${CARD} p-4`}>
      <header className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-zinc-200">6-week revenue divergence</h2>
        <span className={`${MONO} text-[11px] text-zinc-500`}>% vs reality</span>
      </header>
      <svg
        viewBox="0 0 560 260"
        className="h-auto w-full"
        role="img"
        aria-label="Revenue change against reality for each universe over six weeks"
      >
        <defs>
          {rows.map(({ i, end }) => (
            <linearGradient key={i} id={`mv-area-${i}`} x1="0" y1={end >= 0 ? 0 : 1} x2="0" y2={end >= 0 ? 1 : 0}>
              <stop offset="0%" stopColor={SLOTS[i].hex} stopOpacity="0.32" />
              <stop offset="100%" stopColor={SLOTS[i].hex} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>

        {[1, 0.5, 0, -0.5, -1].map((f) => (
          <g key={f}>
            <line x1={X0} x2={X1} y1={y(f * max)} y2={y(f * max)} stroke="#ffffff" strokeOpacity={f === 0 ? 0 : 0.07} />
            <text
              x={X0 - 8}
              y={y(f * max) + 3}
              textAnchor="end"
              className="fill-zinc-500 text-[9px]"
              style={{ fontFamily: 'ui-monospace, monospace' }}
            >
              {f > 0 ? '+' : f < 0 ? '−' : ''}
              {Math.abs(f * max)}%
            </text>
          </g>
        ))}
        {Array.from({ length: WEEKS + 1 }, (_, w) => (
          <text
            key={w}
            x={x(w)}
            y={Y1 + 22}
            textAnchor="middle"
            className="fill-zinc-500 text-[9px]"
            style={{ fontFamily: 'ui-monospace, monospace' }}
          >
            {w === 0 ? 'now' : `W${w}`}
          </text>
        ))}

        {/* Reality baseline */}
        <line x1={X0} x2={X1} y1={ZERO} y2={ZERO} stroke={REALITY_HEX} strokeWidth="1.5" strokeDasharray="5 4" />
        <text
          x={X1}
          y={ZERO - 6}
          textAnchor="end"
          className="fill-slate-400 text-[9px]"
          style={{ fontFamily: 'ui-monospace, monospace' }}
        >
          reality
        </text>

        {rows.map(({ u, i, end }) => {
          const pts = RAMP.map((r, w) => [x(w), y(r * end)] as const);
          const line = pts.map(([px, py], j) => `${j ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ');
          const [lx, ly] = pts[pts.length - 1];
          const dead = u.status === 'collapsed';
          return (
            <g key={`${epoch}-${u.id}`} opacity={dead ? 0.15 : 1}>
              <path d={`${line} L${X1} ${ZERO} L${X0} ${ZERO} Z`} fill={`url(#mv-area-${i})`} />
              <path d={line} fill="none" stroke={SLOTS[i].hex} strokeWidth="9" opacity="0.14" strokeLinejoin="round" />
              <path
                d={line}
                fill="none"
                stroke={SLOTS[i].hex}
                strokeWidth="2.25"
                strokeLinejoin="round"
                strokeLinecap="round"
                pathLength={1}
                className="mv-draw"
              />
              <circle
                cx={lx}
                cy={ly}
                r="3.5"
                fill={SLOTS[i].hex}
                style={{ filter: `drop-shadow(0 0 5px ${SLOTS[i].hex})` }}
              />
              <text
                x={lx - 8}
                y={ly + (end >= 0 ? -9 : 15)}
                textAnchor="end"
                fill={SLOTS[i].hex}
                className="text-[10px] font-semibold"
                style={{ fontFamily: 'ui-monospace, monospace' }}
              >
                {signedPct(end)}
              </text>
            </g>
          );
        })}

        {rows.length === 0 && (
          <text x={(X0 + X1) / 2} y={ZERO - 24} textAnchor="middle" className="fill-zinc-600 text-[11px]">
            Split reality to see universes diverge
          </text>
        )}
      </svg>
      <p className="mt-1 text-[11px] leading-snug text-zinc-500">
        Each line eases from reality to that universe&apos;s simulated end-state revenue. It is not a week-by-week
        simulation.
      </p>
    </section>
  );
}
