// Multiverse engine: each universe is a real Lakebase branch forked from
// production. The LLM only picks levers and targets; effect sizes come from
// baselines measured in the data, applied per customer row on the branch.
import { z } from 'zod';
import type pg from 'pg';
import {
  deleteBranch,
  forkBranch,
  getPrimaryEndpoint,
  listBranches,
  openBranchPool,
  PROD_BRANCH,
  PROJECT,
} from '../lib/branches';
import { chatJson } from '../lib/llm';
import {
  ACTIVE_TARGET_COUNT_SQL,
  DATASET,
  KPI_SQL,
  Kpis,
  PROFILE_SQL,
  REACTION_SAMPLE_SQL,
  SegmentProfile,
  SIM_ACQUIRE_SQL,
  SIM_CHURN_SQL,
  SIM_PREP_SQL,
  SIM_REPRICE_SQL,
  SIM_WINBACK_SQL,
} from './dataset';

export type ProdQuery = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export const Plan = z.strictObject({
  headline: z.string().describe('Punchy 4-8 word name for this universe'),
  rationale: z.string().describe('One or two sentences: why these levers follow from the scenario and the data'),
  target_segments: z
    .array(z.string())
    .describe('Segment values this strategy targets, copied exactly from the data profile. Empty array = everyone'),
  value_change_pct: z
    .number()
    .describe('Change in what each active targeted customer pays per month, percent, -60 to 150. Discounts and giveaways are negative'),
  churn_pressure: z
    .number()
    .describe('-1 to 1. Positive = pushes targeted customers to leave, negative = wins churned customers back'),
  acquisition_pct: z.number().describe('New customers gained, as percent of active targeted customers, 0 to 30'),
});
export type Plan = z.infer<typeof Plan>;

const Reactions = z.strictObject({
  reactions: z.array(
    z.strictObject({
      customer_id: z.number(),
      name: z.string(),
      quote: z.string().describe('What this person would post, first person, under 30 words'),
      sentiment: z.enum(['positive', 'neutral', 'negative']),
    }),
  ),
});
export type Reaction = z.infer<typeof Reactions>['reactions'][number] & { event: string };

export type Receipt = { label: string; value: string; sql?: string };
export type UniverseStatus = 'forking' | 'simulating' | 'ready' | 'error' | 'collapsed' | 'promoted';

export interface Universe {
  id: string;
  label: string;
  scenario: string;
  branch: string;
  status: UniverseStatus;
  step?: string;
  error?: string;
  timings: Record<string, number>;
  plan?: Plan;
  receipts: Receipt[];
  kpis?: Kpis;
  reactions?: Reaction[];
}

const universes = new Map<string, Universe>();
const pools = new Map<string, pg.Pool>();
let prodQuery: ProdQuery;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : 0));

export function initEngine(query: ProdQuery) {
  prodQuery = query;
}

async function branchQuery(u: Universe, text: string, params: unknown[] = []) {
  const pool = pools.get(u.id);
  if (!pool) throw new Error(`No connection for ${u.id}`);
  return pool.query<Record<string, unknown>>(text, params);
}

export async function realityKpis(): Promise<Kpis> {
  const { rows } = await prodQuery(KPI_SQL);
  return Kpis.parse(rows[0]);
}

export async function realityProfile(): Promise<SegmentProfile[]> {
  const { rows } = await prodQuery(PROFILE_SQL);
  return z.array(SegmentProfile).parse(rows);
}

async function timed<T>(u: Universe, step: string, fn: () => Promise<T>): Promise<T> {
  u.step = step;
  const t = Date.now();
  const out = await fn();
  u.timings[step] = Date.now() - t;
  return out;
}

async function planFor(u: Universe, profile: SegmentProfile[]): Promise<Plan> {
  const result = await chatJson(
    Plan,
    [
      {
        role: 'system',
        content:
          'You are the physics engine of a business simulator. Translate a strategy scenario into levers. ' +
          'Be decisive and realistic: price rises cause churn, giveaways acquire customers but cut spend, loyalty perks win customers back. ' +
          `The dataset is ${DATASET.table}; segments are values of "${DATASET.segment}"; value is "${DATASET.value}" per month.`,
      },
      {
        role: 'user',
        content: `Scenario: ${u.scenario}\n\nData profile per segment (measured):\n${JSON.stringify(profile)}`,
      },
    ],
    { name: 'scenario_plan', temperature: 0.4 },
  );
  u.timings.llm_plan = result.ms;
  const known = new Set(profile.map((p) => p.segment));
  const p = result.data;
  return {
    ...p,
    target_segments: p.target_segments.filter((s) => known.has(s)),
    value_change_pct: clamp(p.value_change_pct, -60, 150),
    churn_pressure: clamp(p.churn_pressure, -1, 1),
    acquisition_pct: clamp(p.acquisition_pct, 0, 30),
  };
}

async function applyPlan(u: Universe, plan: Plan, profile: SegmentProfile[]) {
  const targets = plan.target_segments;
  const scope = targets.length ? targets.join(', ') : 'all segments';
  const r: Receipt[] = [];

  const baselines = profile.filter((p) => !targets.length || targets.includes(p.segment));
  r.push({
    label: `Observed churn in ${scope}`,
    value: baselines.map((b) => `${b.segment} ${(b.churn_rate * 100).toFixed(1)}%`).join(' · '),
    sql: PROFILE_SQL.trim(),
  });

  await branchQuery(u, SIM_PREP_SQL);
  const activeRes = await branchQuery(u, ACTIVE_TARGET_COUNT_SQL, [targets]);
  const activeBefore = z.number().parse(activeRes.rows[0]?.n);

  if (plan.value_change_pct !== 0) {
    const res = await branchQuery(u, SIM_REPRICE_SQL, [targets, 1 + plan.value_change_pct / 100]);
    r.push({ label: `Spend ${plan.value_change_pct > 0 ? '+' : ''}${plan.value_change_pct}% applied to`, value: `${res.rowCount ?? 0} customers`, sql: SIM_REPRICE_SQL.trim() });
  }
  const priceUp = Math.max(0, plan.value_change_pct) / 100;
  if (plan.churn_pressure > 0 || priceUp > 0) {
    const res = await branchQuery(u, SIM_CHURN_SQL, [targets, Math.max(0, plan.churn_pressure), priceUp]);
    r.push({ label: 'Customers who left (per-customer draw)', value: `${res.rowCount ?? 0}`, sql: SIM_CHURN_SQL.trim() });
  }
  if (plan.churn_pressure < 0) {
    const res = await branchQuery(u, SIM_WINBACK_SQL, [targets, -plan.churn_pressure]);
    r.push({ label: 'Churned customers won back', value: `${res.rowCount ?? 0}`, sql: SIM_WINBACK_SQL.trim() });
  }
  if (plan.acquisition_pct > 0) {
    const n = Math.round((activeBefore * plan.acquisition_pct) / 100);
    const res = await branchQuery(u, SIM_ACQUIRE_SQL, [targets, n]);
    r.push({ label: 'New look-alike customers', value: `${res.rowCount ?? 0}`, sql: SIM_ACQUIRE_SQL.trim() });
  }
  return r;
}

async function reactionsFor(u: Universe): Promise<Reaction[]> {
  const { rows } = await branchQuery(u, REACTION_SAMPLE_SQL);
  if (rows.length === 0) return [];
  const result = await chatJson(
    Reactions,
    [
      {
        role: 'system',
        content:
          'Write one short, vivid, realistic social-media style reaction per customer, in their own voice. ' +
          'Ground it in their attributes and in what happened to them (mv_event: repriced, churned, won_back, new). No hashtags.',
      },
      {
        role: 'user',
        content:
          `Strategy: ${u.scenario}\nWhat changed: ${JSON.stringify(u.plan ?? {})}\n` +
          `(value_change_pct is how much each repriced customer now pays: positive = they pay MORE.)\n` +
          `Customers:\n${JSON.stringify(rows)}`,
      },
    ],
    { name: 'reactions', temperature: 0.9, maxTokens: 900 },
  );
  u.timings.llm_reactions = result.ms;
  const eventById = new Map(rows.map((row) => [Number(row.id), typeof row.mv_event === 'string' ? row.mv_event : '']));
  return result.data.reactions.map((x) => ({ ...x, event: eventById.get(x.customer_id) ?? '' }));
}

async function runUniverse(u: Universe, profile: SegmentProfile[]) {
  try {
    await timed(u, 'fork', () => forkBranch(u.id, 4 * 3600));
    const ep = await timed(u, 'connect', () => getPrimaryEndpoint(u.branch));
    pools.set(u.id, openBranchPool(ep.endpoint, ep.host));
    u.status = 'simulating';
    u.plan = await timed(u, 'plan', () => planFor(u, profile));
    u.receipts = await timed(u, 'apply', () => applyPlan(u, u.plan!, profile));
    u.kpis = await timed(u, 'kpis', async () => Kpis.parse((await branchQuery(u, KPI_SQL)).rows[0]));
    u.status = 'ready';
    u.reactions = await timed(u, 'reactions', () => reactionsFor(u));
    u.step = undefined;
  } catch (err) {
    u.status = 'error';
    u.error = err instanceof Error ? err.message : String(err);
    console.error(`[multiverse] ${u.id} failed at ${u.step}:`, err);
  }
}

/** Fork one universe per scenario and simulate them all in parallel (fire and forget). */
export async function split(scenarios: string[]) {
  // The workspace allows only 4 running computes (production + 3 universes), so
  // remove every earlier universe branch first, including ones this process
  // forgot about after a restart.
  await Promise.all([...pools.values()].map((p) => p.end().catch(() => undefined)));
  pools.clear();
  universes.clear();
  await cleanup();

  const profile = await realityProfile();
  const run = Date.now().toString(36);
  const created = scenarios.map((scenario, i) => {
    const id = `mv-${run}-${String.fromCharCode(97 + i)}`;
    const u: Universe = {
      id,
      label: `Universe ${String.fromCharCode(65 + i)}`,
      scenario,
      branch: `${PROJECT}/branches/${id}`,
      status: 'forking',
      timings: {},
      receipts: [],
    };
    universes.set(id, u);
    return u;
  });
  for (const u of created) void runUniverse(u, profile);
  return created.map((u) => u.id);
}

async function dropUniverse(u: Universe) {
  const pool = pools.get(u.id);
  pools.delete(u.id);
  await pool?.end().catch(() => undefined);
  await deleteBranch(u.branch).catch((err: unknown) => console.warn(`[multiverse] delete ${u.id}:`, err));
}

/** Delete every universe except the winner. */
export async function collapse(winnerId: string) {
  if (!universes.has(winnerId)) throw new Error('Unknown universe');
  const losers = [...universes.values()].filter((u) => u.id !== winnerId && u.status !== 'collapsed');
  const t = Date.now();
  await Promise.all(
    losers.map(async (u) => {
      await dropUniverse(u);
      u.status = 'collapsed';
    }),
  );
  return { collapsed: losers.map((u) => u.id), ms: Date.now() - t };
}

/** Back up reality as a branch, then copy the winner's table into production. */
export async function promote(id: string) {
  const u = universes.get(id);
  if (!u || u.status !== 'ready') throw new Error('Universe is not ready');
  const t = Date.now();
  // No backup branch needed (it would hold one of the 4 compute slots): Lakebase
  // keeps 7 days of history, so reality as of this moment can be restored with a
  // point-in-time branch (spec.source_branch_time = restorePoint).
  const restorePoint = new Date().toISOString();

  const cols = DATASET.copyColumns;
  const { rows } = await branchQuery(u, `SELECT ${cols.join(', ')} FROM ${DATASET.table}`);
  // A transaction needs one connection, so use a dedicated client on production.
  const prodEp = await getPrimaryEndpoint(PROD_BRANCH);
  const prodPool = openBranchPool(prodEp.endpoint, prodEp.host);
  const client = await prodPool.connect();
  const q = (text: string, params?: unknown[]) => client.query(text, params);
  try {
    await q('BEGIN');
    await q(`DELETE FROM ${DATASET.table}`);
    for (let i = 0; i < rows.length; i += 1000) {
      const chunk = rows.slice(i, i + 1000);
      const params: unknown[] = [];
      const tuples = chunk.map((row) => {
        const ph = cols.map((c) => {
          params.push(row[c]);
          return `$${params.length}`;
        });
        return `(${ph.join(', ')})`;
      });
      await q(`INSERT INTO ${DATASET.table} (${cols.join(', ')}) VALUES ${tuples.join(', ')}`, params);
    }
    await q('COMMIT');
  } catch (err) {
    await q('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
    await prodPool.end().catch(() => undefined);
  }
  u.status = 'promoted';
  return { rows: rows.length, restorePoint, ms: Date.now() - t };
}

export function state() {
  return [...universes.values()];
}

/** Delete stray universe branches left by earlier runs or restarts. */
export async function cleanup() {
  const keep = new Set([...universes.values()].filter((u) => !['collapsed', 'promoted'].includes(u.status)).map((u) => u.branch));
  const stray = (await listBranches()).filter((b) => b.includes('/branches/mv-') && !b.includes('/branches/mv-backup-') && !keep.has(b));
  await Promise.all(stray.map((b) => deleteBranch(b).catch(() => undefined)));
  return stray;
}
