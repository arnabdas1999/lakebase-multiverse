import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Skeleton, Textarea } from '@databricks/appkit-ui/react';
import { GitBranch, Trophy, Trash2, ArrowUpFromLine, RotateCcw, Loader2 } from 'lucide-react';
import { api, type Kpis, type Plan, type State, type Universe } from './api';

const DEFAULT_SCENARIOS = [
  'Stop churn: loyalty perks, check-in emails and a subscription push for active customers at risk of leaving',
  'Win back lapsed subscribers with a 20% comeback offer',
  'Shift 30% of our Meta ad budget to TikTok',
];

const money = (n: number) => `$${Math.round(n).toLocaleString()}`;
const secs = (ms?: number) => (ms === undefined ? '' : `${(ms / 1000).toFixed(1)}s`);

type KpiDef = { key: keyof Kpis; label: string; fmt: (n: number) => string; higherIsBetter: boolean };
const KPIS: KpiDef[] = [
  { key: 'net_6mo', label: '6-mo net revenue', fmt: money, higherIsBetter: true },
  { key: 'active', label: 'Active customers', fmt: (n) => n.toLocaleString(), higherIsBetter: true },
  { key: 'churn_pct', label: '6-mo churn (active)', fmt: (n) => `${n.toFixed(1)}%`, higherIsBetter: false },
  { key: 'returned', label: 'Won back', fmt: (n) => n.toLocaleString(), higherIsBetter: true },
  { key: 'new_customers', label: 'New customers', fmt: (n) => n.toLocaleString(), higherIsBetter: true },
  { key: 'revenue', label: 'Monthly revenue', fmt: money, higherIsBetter: true },
];

function Levers({ plan }: { plan: Plan }) {
  const ads = Object.entries(plan.ad_budget_change_pct).filter(([, v]) => v !== 0);
  const chips = [
    `${plan.target_segments.length ? plan.target_segments.join(', ') : 'all segments'} · ${plan.target_status}`,
    plan.engage_pct ? `engage ${plan.engage_pct}%` : '',
    plan.subscribe_pct ? `subscribe ${plan.subscribe_pct}%` : '',
    plan.value_change_pct ? `price ${plan.value_change_pct > 0 ? '+' : ''}${plan.value_change_pct}%` : '',
    ...ads.map(([k, v]) => `${k} ads ${v > 0 ? '+' : ''}${v}%`),
  ].filter(Boolean);
  return (
    <div className="flex flex-wrap gap-1">
      {chips.map((c) => (
        <Badge key={c} variant="secondary" className="font-normal">
          {c}
        </Badge>
      ))}
    </div>
  );
}

function Delta({ value, base, higherIsBetter }: { value: number; base: number; higherIsBetter: boolean }) {
  if (base === 0) return null;
  const pct = ((value - base) / Math.abs(base)) * 100;
  if (Math.abs(pct) < 0.05) return <span className="text-xs text-muted-foreground">±0%</span>;
  const good = pct > 0 === higherIsBetter;
  return (
    <span className={`text-xs font-medium ${good ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
      {pct > 0 ? '▲' : '▼'} {Math.abs(pct).toFixed(1)}%
    </span>
  );
}

function KpiList({ kpis, base }: { kpis: Kpis; base?: Kpis }) {
  return (
    <dl className="grid grid-cols-2 gap-3">
      {KPIS.map((k) => (
        <div key={k.key} className="rounded-md border p-2">
          <dt className="text-xs text-muted-foreground">{k.label}</dt>
          <dd className="text-lg font-semibold tabular-nums">{k.fmt(kpis[k.key])}</dd>
          {base && <Delta value={kpis[k.key]} base={base[k.key]} higherIsBetter={k.higherIsBetter} />}
        </div>
      ))}
    </dl>
  );
}

function StatusLine({ u }: { u: Universe }) {
  const busy = u.status === 'forking' || u.status === 'simulating' || (u.status === 'ready' && !u.reactions);
  const text: Record<Universe['status'], string> = {
    forking: 'Forking production branch…',
    simulating: u.step === 'plan' ? 'AI is choosing levers…' : 'Rewriting customer rows on the branch…',
    ready: u.reactions ? 'Simulated' : 'Gathering citizen reactions…',
    error: `Failed${u.step ? ` at ${u.step}` : ''}`,
    collapsed: 'Timeline collapsed (branch deleted)',
    promoted: 'Promoted to reality',
  };
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      {busy && <Loader2 className="h-3 w-3 animate-spin" />}
      <span>{text[u.status]}</span>
      {u.timings.fork !== undefined && <span className="ml-auto font-mono">fork {secs(u.timings.fork)}</span>}
    </div>
  );
}

function UniverseCard({
  u,
  reality,
  leading,
  busy,
  othersCollapsed,
  onCollapse,
  onPromote,
}: {
  u: Universe;
  reality: Kpis;
  leading: boolean;
  busy: boolean;
  othersCollapsed: boolean;
  onCollapse: () => void;
  onPromote: () => void;
}) {
  const dead = u.status === 'collapsed';
  return (
    <Card className={`flex flex-col transition-opacity ${dead ? 'opacity-40 grayscale' : ''} ${leading ? 'ring-2 ring-primary' : ''}`}>
      <CardHeader className="space-y-1">
        <div className="flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-muted-foreground" />
          <CardTitle className="text-base">{u.label}</CardTitle>
          {leading && (
            <Badge className="ml-auto gap-1">
              <Trophy className="h-3 w-3" /> Leading
            </Badge>
          )}
        </div>
        <p className="text-sm text-muted-foreground">“{u.scenario}”</p>
        <StatusLine u={u} />
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-4">
        {u.status === 'error' && <p className="text-sm text-destructive">{u.error}</p>}
        {u.plan && (
          <div className="space-y-2">
            <p className="font-medium">{u.plan.headline}</p>
            <Levers plan={u.plan} />
            <p className="text-sm text-muted-foreground">{u.plan.rationale}</p>
          </div>
        )}
        {u.kpis && (
          <p className={`text-sm font-semibold ${u.kpis.score >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
            Score vs doing nothing: {u.kpis.score >= 0 ? '+' : ''}{(u.kpis.score * 100).toFixed(1)}
          </p>
        )}
        {u.kpis ? (
          <KpiList kpis={u.kpis} base={reality} />
        ) : (
          u.status !== 'error' && !dead && <Skeleton className="h-36 w-full" />
        )}
        {u.receipts.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Why these numbers?</summary>
            <ul className="mt-2 space-y-2">
              {u.receipts.map((r) => (
                <li key={r.label}>
                  <span className="text-muted-foreground">{r.label}:</span> <span className="font-medium">{r.value}</span>
                  {r.sql && (
                    <details>
                      <summary className="cursor-pointer text-xs text-muted-foreground">SQL</summary>
                      <pre className="mt-1 max-h-40 overflow-auto rounded bg-muted p-2 text-xs">{r.sql}</pre>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
        {u.reactions && u.reactions.length > 0 && (
          <ul className="space-y-2">
            {u.reactions.map((r) => (
              <li
                key={`${r.customer_id}-${r.name}`}
                className={`rounded-md border-l-4 bg-muted/40 p-2 text-sm ${
                  r.sentiment === 'positive' ? 'border-emerald-500' : r.sentiment === 'negative' ? 'border-red-500' : 'border-muted-foreground'
                }`}
              >
                <span className="font-medium">{r.name}</span>{' '}
                {r.event && <span className="text-xs text-muted-foreground">· {r.event.replace('_', ' ')}</span>}
                <p>{r.quote}</p>
              </li>
            ))}
          </ul>
        )}
        {u.status === 'ready' && (
          <div className="mt-auto flex flex-wrap gap-2 pt-2">
            {!othersCollapsed && (
              <Button variant="outline" size="sm" onClick={onCollapse} disabled={busy}>
                <Trash2 className="mr-1 h-4 w-4" /> Collapse the others
              </Button>
            )}
            {othersCollapsed && (
              <Button size="sm" onClick={onPromote} disabled={busy}>
                <ArrowUpFromLine className="mr-1 h-4 w-4" /> Promote to reality
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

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

  const inFlight = data?.universes.some((u) => u.status === 'forking' || u.status === 'simulating' || (u.status === 'ready' && !u.reactions));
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

  const universes = data?.universes ?? [];
  const live = universes.filter((u) => u.status === 'ready' && u.kpis);
  const leader = live.length > 1 ? live.reduce((a, b) => ((b.kpis?.score ?? 0) > (a.kpis?.score ?? 0) ? b : a)) : undefined;
  const collapsedCount = universes.filter((u) => u.status === 'collapsed').length;

  return (
    <div className="mx-auto max-w-[1600px] space-y-6">
      <div className="flex flex-wrap items-end gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Multiverse</h2>
          <p className="text-muted-foreground">
            Fork reality into parallel Lakebase branches, play out a strategy in each, keep the winner.
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={pending !== null}
          onClick={() => void act('Reloading reality', api.reload, () => 'Reality reloaded from Unity Catalog')}
        >
          <RotateCcw className="mr-1 h-4 w-4" /> Reload reality
        </Button>
      </div>

      <Card>
        <CardContent className="space-y-3 pt-6">
          <div className="grid gap-3 md:grid-cols-3">
            {scenarios.map((s, i) => (
              <Textarea
                key={i}
                value={s}
                rows={2}
                aria-label={`Scenario ${String.fromCharCode(65 + i)}`}
                onChange={(e) => setScenarios((prev) => prev.map((p, j) => (j === i ? e.target.value : p)))}
              />
            ))}
          </div>
          <Button
            size="lg"
            disabled={pending !== null || inFlight === true || scenarios.some((s) => s.trim().length < 3)}
            onClick={() => void act('Split', () => api.split(scenarios.map((s) => s.trim())))}
          >
            <GitBranch className="mr-2 h-4 w-4" /> Split reality
          </Button>
          {pending && <span className="ml-3 text-sm text-muted-foreground">{pending}…</span>}
          {notice && <p className="text-sm text-emerald-600 dark:text-emerald-400">{notice}</p>}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Card className="border-dashed">
          <CardHeader className="space-y-1">
            <CardTitle className="text-base">Universe 0 · Reality</CardTitle>
            <p className="text-sm text-muted-foreground">
              production branch · {data?.dataset ?? '…'}
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            {data && (
              <p className="text-sm">
                Today: <b>{data.reality.today.active.toLocaleString()}</b> active of {data.reality.today.customers.toLocaleString()} customers ·{' '}
                {money(data.reality.today.revenue)}/mo
              </p>
            )}
            <p className="text-xs font-medium text-muted-foreground">If we do nothing for 6 months</p>
            {data ? <KpiList kpis={data.reality.projection} /> : <Skeleton className="h-36 w-full" />}
            {data && (
              <div className="text-xs text-muted-foreground">
                <p className="mb-1 font-medium">Churn model (measured, backtest AUC 0.82)</p>
                <ul className="grid grid-cols-2 gap-x-3">
                  {data.reality.profile.map((p) => (
                    <li key={`${p.segment}-${p.status}`}>
                      {p.segment} {p.status}: {p.status === 'active' ? 'churn' : 'return'} {(p.rate * 100).toFixed(1)}%
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </CardContent>
        </Card>
        {data &&
          universes.map((u) => (
            <UniverseCard
              key={u.id}
              u={u}
              reality={data.reality.projection}
              leading={leader?.id === u.id}
              busy={pending !== null}
              othersCollapsed={collapsedCount > 0}
              onCollapse={() =>
                void act('Collapsing losing timelines', () => api.collapse(u.id), (r) => `Deleted ${r.collapsed.length} losing branches in ${secs(r.ms)}`)
              }
              onPromote={() => {
                if (!window.confirm(`Replace reality with ${u.label}? Lakebase keeps 7 days of history, so it can be rewound.`)) return;
                void act(
                  'Promoting',
                  () => api.promote(u.id),
                  (r) =>
                    `${u.label} is now reality (${r.rows} rows) in ${secs(r.ms)}. Old reality is recoverable from ${new Date(r.restorePoint).toLocaleTimeString()} via point-in-time restore.`,
                );
              }}
            />
          ))}
      </div>
    </div>
  );
}
