import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ArrowUpFromLine, GitBranch, Loader2, RotateCcw, Scissors, Sparkles } from 'lucide-react';
import { api, type Kpis, type State, type Universe } from './api';
import { Divergence } from './Divergence';
import { Topology } from './Topology';
import { CARD, MONO, REALITY_HEX, SLOTS, money, secs, signedPct } from './theme';

const DEFAULT_SCENARIOS = [
  'Stop churn: loyalty perks, check-in emails and a subscription push for active customers at risk of leaving',
  'Win back lapsed subscribers with a 20% comeback offer',
  'Shift 30% of Meta budget to TikTok',
];

const PRESETS: { name: string; scenarios: string[] }[] = [
  { name: 'Retention Playbook', scenarios: DEFAULT_SCENARIOS },
  {
    name: 'Q4 Pricing Split',
    scenarios: [
      'Raise prices 20% for everyone',
      'Offer a 10% discount to lapsed customers',
      'Push subscriptions with a 15% discount',
    ],
  },
  {
    name: 'NYC Flash Campaign',
    scenarios: [
      '48-hour viral giveaway in NYC',
      'Win back lapsed customers with a VIP offer',
      'Cut all paid ads and invest everything in loyalty perks',
    ],
  },
];

type KpiDef = { key: keyof Kpis; label: string; fmt: (n: number) => string; higherIsBetter: boolean };
const KPIS: KpiDef[] = [
  { key: 'net_6mo', label: '6-mo net revenue', fmt: money, higherIsBetter: true },
  { key: 'active', label: 'Active in 6 months', fmt: (n) => n.toLocaleString(), higherIsBetter: true },
  { key: 'churn_pct', label: '6-mo churn', fmt: (n) => `${n.toFixed(1)}%`, higherIsBetter: false },
  { key: 'returned', label: 'Won back', fmt: (n) => n.toLocaleString(), higherIsBetter: true },
];

const isBusy = (u: Universe) =>
  u.status === 'forking' || u.status === 'simulating' || (u.status === 'ready' && !u.reactions);

/** Highest simulated revenue wins. Swap this one function to change how the leader is chosen. */
function leaderOf(universes: Universe[]): Universe | undefined {
  const ready = universes.filter((u) => u.status === 'ready' && u.kpis);
  if (ready.length < 2) return undefined;
  return ready.reduce((a, b) => ((b.kpis?.score ?? 0) > (a.kpis?.score ?? 0) ? b : a));
}

function Delta({ value, base, higherIsBetter }: { value: number; base: number; higherIsBetter: boolean }) {
  if (base === 0) return null;
  const pct = ((value - base) / Math.abs(base)) * 100;
  if (Math.abs(pct) < 0.05) return <span className={`${MONO} text-xs text-zinc-500`}>±0.0%</span>;
  const good = pct > 0 === higherIsBetter;
  return (
    <span className={`${MONO} text-xs font-semibold ${good ? 'text-emerald-400' : 'text-rose-400'}`}>
      {signedPct(pct)}
    </span>
  );
}

function KpiGrid({ kpis, base }: { kpis: Kpis; base?: Kpis }) {
  return (
    <dl className="grid grid-cols-2 gap-2">
      {KPIS.map((k) => (
        <div key={k.key} className="rounded-lg border border-white/10 bg-zinc-950/60 p-2.5">
          <dt className="text-[11px] text-zinc-500">{k.label}</dt>
          <dd className={`${MONO} text-lg font-semibold text-zinc-100`}>{k.fmt(kpis[k.key])}</dd>
          {base ? (
            <Delta value={kpis[k.key]} base={base[k.key]} higherIsBetter={k.higherIsBetter} />
          ) : (
            <span className="text-xs text-zinc-600">baseline</span>
          )}
        </div>
      ))}
    </dl>
  );
}

function KpiSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-2" aria-hidden>
      {KPIS.map((k) => (
        <div key={k.key} className="h-[74px] animate-pulse rounded-lg border border-white/10 bg-zinc-800/40" />
      ))}
    </div>
  );
}

type BadgeKind = { text: string; cls: string };
function badgeFor(u: Universe | undefined, winner: boolean): BadgeKind {
  if (!u) return { text: 'STANDBY', cls: 'border-white/10 text-zinc-500' };
  switch (u.status) {
    case 'collapsed':
      return { text: 'DELETED', cls: 'border-rose-400/40 bg-rose-400/10 text-rose-400' };
    case 'error':
      return { text: 'ERROR', cls: 'border-rose-400/40 bg-rose-400/10 text-rose-400' };
    case 'promoted':
      return { text: 'PROMOTED', cls: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400' };
    case 'forking':
      return { text: 'FORKING', cls: 'border-white/15 text-zinc-300' };
    case 'simulating':
      return { text: 'SIMULATING', cls: 'border-white/15 text-zinc-300' };
    case 'ready':
      return winner
        ? {
            text: 'WINNER',
            cls: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400 shadow-[0_0_18px_-6px_#34d399]',
          }
        : { text: 'LIVE', cls: 'border-white/15 text-zinc-300' };
  }
}

function StatusLine({ u }: { u: Universe }) {
  const text: Record<Universe['status'], string> = {
    forking: 'Forking production branch…',
    simulating: u.step === 'plan' ? 'AI is choosing levers…' : 'Rewriting customer rows on the branch…',
    ready: u.reactions ? 'Simulated' : 'Gathering citizen reactions…',
    error: `Failed${u.step ? ` at ${u.step}` : ''}`,
    collapsed: 'Timeline collapsed, branch deleted',
    promoted: 'Promoted to reality',
  };
  return (
    <div className="flex items-center gap-2 text-xs text-zinc-500">
      {isBusy(u) && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
      <span>{text[u.status]}</span>
    </div>
  );
}

function UniverseCard({
  index,
  scenario,
  u,
  reality,
  winner,
  busy,
  othersCollapsed,
  onPromote,
}: {
  index: number;
  scenario: string;
  u?: Universe;
  reality?: Kpis;
  winner: boolean;
  busy: boolean;
  othersCollapsed: boolean;
  onPromote: () => void;
}) {
  const slot = SLOTS[index];
  const dead = u?.status === 'collapsed';
  const badge = badgeFor(u, winner);
  return (
    <article
      className={`${CARD} flex flex-col border-t-2 p-4 transition-all duration-500 ${slot.border} ${dead ? 'opacity-40 grayscale' : ''} ${winner ? 'ring-1 ring-emerald-400/50' : ''} ${u && !dead ? slot.glow : ''}`}
      style={{ borderTopColor: slot.hex }}
    >
      <header className="flex items-center gap-2">
        <span className={`h-2 w-2 rounded-full ${slot.dot}`} aria-hidden />
        <h3 className={`${MONO} text-xs font-semibold tracking-wider ${slot.text}`}>UNIVERSE {slot.name}</h3>
        <span
          className={`${MONO} ml-auto rounded border px-1.5 py-0.5 text-[10px] font-semibold tracking-wider ${badge.cls}`}
        >
          {badge.text}
        </span>
      </header>
      <p className="mt-2 text-sm text-zinc-300">“{u?.scenario ?? scenario}”</p>
      <p className={`${MONO} mt-1 truncate text-[11px] text-zinc-600`}>
        {u ? u.branch.split('/').pop() : 'not forked'}
      </p>
      {u && (
        <div className="mt-1">
          <StatusLine u={u} />
        </div>
      )}

      <div className="mt-3 flex flex-1 flex-col gap-3">
        {!u && <p className="py-8 text-center text-sm text-zinc-600">Split reality to fork this universe.</p>}
        {u?.status === 'error' && <p className="text-sm text-rose-400">{u.error}</p>}
        {u?.plan && (
          <div>
            <p className="text-sm font-medium text-zinc-100">{u.plan.headline}</p>
            <p className="text-xs leading-relaxed text-zinc-500">{u.plan.rationale}</p>
          </div>
        )}
        {u && (u.kpis ? <KpiGrid kpis={u.kpis} base={reality} /> : u.status !== 'error' && !dead && <KpiSkeleton />)}

        {u && u.receipts.length > 0 && (
          <details className="group text-sm">
            <summary className="cursor-pointer text-xs font-medium text-zinc-400 hover:text-zinc-200">
              Why these numbers?
            </summary>
            <ul className="mt-2 space-y-2">
              {u.receipts.map((r) => (
                <li key={r.label} className="text-xs">
                  <span className="text-zinc-500">{r.label}: </span>
                  <span className={`${MONO} font-medium text-zinc-200`}>{r.value}</span>
                  {r.sql && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-300">SQL</summary>
                      <pre
                        className={`${MONO} mt-1 max-h-40 overflow-auto rounded-md border border-white/10 bg-zinc-950 p-2 text-[11px] leading-relaxed text-cyan-200/90`}
                      >
                        {r.sql}
                      </pre>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}

        {u?.reactions && u.reactions.length > 0 && (
          <ul className="space-y-2">
            {u.reactions.map((r) => (
              <li
                key={`${r.customer_id}-${r.name}`}
                className={`rounded-md border-l-2 bg-zinc-950/60 p-2 text-xs ${
                  r.sentiment === 'positive'
                    ? 'border-emerald-400'
                    : r.sentiment === 'negative'
                      ? 'border-rose-400'
                      : 'border-zinc-600'
                }`}
              >
                <span className="font-medium text-zinc-200">{r.name}</span>
                {r.event && <span className="text-zinc-500"> · {r.event.replace('_', ' ')}</span>}
                <p className="mt-0.5 text-zinc-400">{r.quote}</p>
              </li>
            ))}
          </ul>
        )}

        {u?.status === 'ready' && othersCollapsed && (
          <button
            type="button"
            onClick={onPromote}
            disabled={busy}
            className="mt-auto inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-400 px-3 py-2 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUpFromLine className="h-4 w-4" aria-hidden /> Promote to reality
          </button>
        )}
      </div>
    </article>
  );
}

const btn =
  'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-400';

export function MultiversePage() {
  const [data, setData] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scenarios, setScenarios] = useState(DEFAULT_SCENARIOS);
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setData(await api.state());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load');
    }
  }, []);

  const universes = useMemo(() => data?.universes ?? [], [data]);
  const inFlight = universes.some(isBusy);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), inFlight ? 1000 : 5000);
    return () => clearInterval(t);
  }, [refresh, inFlight]);

  const act = async <T,>(label: string, fn: () => Promise<T>, done?: (r: T) => string) => {
    setPending(label);
    setNotice(null);
    try {
      const r = await fn();
      if (done) setNotice(done(r));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : `${label} failed`);
    } finally {
      setPending(null);
    }
  };

  const split = (list: string[]) => act('Splitting reality', () => api.split(list.map((s) => s.trim())));
  const runPreset = (list: string[]) => {
    setScenarios(list);
    void split(list);
  };

  // Universes are compared with the do-nothing run that uses the same random draws.
  const reality = data?.reality.projection;
  const leader = leaderOf(universes);
  const collapsedCount = universes.filter((u) => u.status === 'collapsed').length;
  const onlyReady = universes.filter((u) => u.status === 'ready' || u.status === 'promoted');
  const survivor = collapsedCount > 0 && onlyReady.length === 1 ? onlyReady[0] : undefined;
  const winnerId = (leader ?? survivor)?.id;
  const locked = pending !== null || inFlight;
  const invalid = scenarios.some((s) => s.trim().length < 3);

  const collapseLosers = () => {
    if (!leader) return;
    void act(
      'Collapsing losing timelines',
      () => api.collapse(leader.id),
      (r) => `Deleted ${r.collapsed.length} losing branches in ${secs(r.ms)}`
    );
  };
  const promote = (u: Universe) => {
    if (!window.confirm(`Replace reality with ${u.label}? Lakebase keeps 7 days of history, so it can be rewound.`))
      return;
    void act(
      'Promoting',
      () => api.promote(u.id),
      (r) =>
        `${u.label} is now reality (${r.rows} rows) in ${secs(r.ms)}. Old reality is recoverable from ${new Date(r.restorePoint).toLocaleTimeString()} via point-in-time restore.`
    );
  };
  const reset = () => {
    if (!window.confirm('Reload reality from Unity Catalog and restore the default scenarios?')) return;
    setScenarios(DEFAULT_SCENARIOS);
    void act('Reloading reality', api.reload, () => 'Reality reloaded from Unity Catalog');
  };

  return (
    <div className="mv-canvas min-h-screen text-zinc-100">
      <div className="mx-auto flex max-w-[1600px] flex-col gap-4 p-4 md:p-6">
        {/* 1. Top bar */}
        <header className="flex flex-wrap items-center gap-3">
          <span className="relative flex h-2.5 w-2.5" aria-hidden>
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
          </span>
          <h1 className="text-base font-bold tracking-[0.2em]">MULTIVERSE</h1>
          <span
            className={`${MONO} rounded-md border border-white/10 bg-zinc-900/60 px-2 py-0.5 text-[11px] text-zinc-400`}
          >
            lakebase://hackathon-db
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {pending && (
              <span className="flex items-center gap-1.5 text-xs text-zinc-400" role="status">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> {pending}…
              </span>
            )}
            <button
              type="button"
              onClick={() => void split(scenarios)}
              disabled={locked || invalid}
              className={`${btn} bg-cyan-400 font-semibold text-zinc-950 shadow-[0_0_24px_-4px_#22d3ee] hover:bg-cyan-300`}
            >
              <GitBranch className="h-4 w-4" aria-hidden /> Split Reality
            </button>
            <button
              type="button"
              onClick={collapseLosers}
              disabled={locked || !leader}
              className={`${btn} border border-white/15 bg-zinc-900/60 text-zinc-200 hover:bg-zinc-800`}
            >
              <Scissors className="h-4 w-4" aria-hidden /> Collapse Losers
            </button>
            <button
              type="button"
              onClick={reset}
              disabled={locked}
              className={`${btn} text-zinc-400 hover:bg-white/5 hover:text-zinc-200`}
            >
              <RotateCcw className="h-4 w-4" aria-hidden /> Reset
            </button>
            <Link to="/status" className="px-1 text-xs text-zinc-600 hover:text-zinc-300">
              Status
            </Link>
          </div>
        </header>

        {/* 2. Scenario launcher */}
        <section className={`${CARD} p-4`} aria-label="Scenario launcher">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-zinc-200">Strategies</h2>
            <span className="text-zinc-700" aria-hidden>
              |
            </span>
            {PRESETS.map((p) => (
              <button
                key={p.name}
                type="button"
                disabled={locked}
                onClick={() => runPreset(p.scenarios)}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-zinc-900/60 px-3 py-1 text-xs text-zinc-300 transition hover:border-cyan-400/50 hover:text-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3" aria-hidden /> {p.name}
              </button>
            ))}
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            {SLOTS.map((slot, i) => (
              <label key={slot.name} className="block">
                <span className={`${MONO} text-[11px] font-semibold tracking-wider ${slot.text}`}>
                  UNIVERSE {slot.name}
                </span>
                <textarea
                  value={scenarios[i]}
                  rows={2}
                  maxLength={300}
                  disabled={pending !== null}
                  onChange={(e) => setScenarios((prev) => prev.map((p, j) => (j === i ? e.target.value : p)))}
                  className={`mt-1 block w-full resize-none rounded-lg border border-white/10 border-l-2 bg-zinc-950/70 px-3 py-2 text-sm text-zinc-200 outline-none transition placeholder:text-zinc-600 focus:border-white/25 disabled:opacity-60 ${slot.border}`}
                  style={{ borderLeftColor: slot.hex }}
                />
              </label>
            ))}
          </div>
          {notice && <p className="mt-3 text-sm text-emerald-400">{notice}</p>}
          {error && (
            <p className="mt-3 text-sm text-rose-400" role="alert">
              {error}
              {!data && (
                <button
                  type="button"
                  onClick={() => void refresh()}
                  className="ml-3 underline underline-offset-2 hover:text-rose-300"
                >
                  Retry
                </button>
              )}
            </p>
          )}
        </section>

        {/* 3. Hero telemetry */}
        <div className="grid gap-4 lg:grid-cols-2">
          <Topology universes={universes} loaded={data !== null} />
          <Divergence universes={universes} reality={reality} />
        </div>

        {/* 4. Reality and universes */}
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <article className={`${CARD} flex flex-col border-dashed p-4`} style={{ borderColor: `${REALITY_HEX}66` }}>
            <header className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-slate-400" aria-hidden />
              <h3 className={`${MONO} text-xs font-semibold tracking-wider text-slate-400`}>UNIVERSE 0 · REALITY</h3>
            </header>
            <p className={`${MONO} mt-2 text-[11px] text-zinc-500`}>production · {data?.dataset ?? '…'}</p>
            <div className="mt-3 flex-1 space-y-3">
              {data ? <KpiGrid kpis={data.reality.projection} /> : <KpiSkeleton />}
              {data && (
                <div>
                  <p className="mb-1 text-[11px] font-medium text-zinc-500">Churn model · 6-mo churn (active) / return (lapsed)</p>
                  <ul className="grid grid-cols-2 gap-x-3 gap-y-0.5">
                    {data.reality.profile.map((p) => (
                      <li key={`${p.segment}-${p.status}`} className="flex justify-between text-[11px] text-zinc-500">
                        <span>{p.segment} · {p.status}</span>
                        <span className={`${MONO} text-zinc-300`}>{(p.rate * 100).toFixed(1)}%</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </article>
          {SLOTS.map((slot, i) => {
            const u = universes[i];
            return (
              <UniverseCard
                key={slot.name}
                index={i}
                scenario={scenarios[i]}
                u={u}
                reality={reality}
                winner={u !== undefined && u.id === winnerId}
                busy={pending !== null}
                othersCollapsed={collapsedCount > 0}
                onPromote={() => u && promote(u)}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
