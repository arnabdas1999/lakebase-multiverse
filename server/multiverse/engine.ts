// Multiverse engine: each universe is a real Lakebase copy-on-write branch of
// production. The LLM only turns a scenario into levers; effect sizes come from
// rates measured in Northwind's data, and every customer row gets its own draw.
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
  BASELINE_SQL,
  DO_NOTHING_SQL,
  DATASET,
  Fact,
  FACTS_SQL,
  KPI_SQL,
  Kpis,
  PROFILE_SQL,
  RATES_SQL,
  REACTION_SAMPLE_SQL,
  SegmentProfile,
  SETTLE_SQL,
  SIM_ACQUIRE_SQL,
  SIM_ENGAGE_SQL,
  SIM_MARK_SQL,
  SIM_OUTCOME_SQL,
  SIM_PREP_SQL,
  SIM_SUBSCRIBE_SQL,
  SIM_VALUE_SQL,
  TODAY_KPI_SQL,
} from './dataset';

export type ProdQuery = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

const MAX_UNIVERSES = 3;
const BRANCH_TTL_S = 4 * 3600;
const MAX_PARAMS = 60_000; // Postgres caps bind params at 65535 per statement
const REALITY_TTL_MS = 3_000; // dedupes state polling

// ---- Plan: the only thing the LLM decides. The .describe() texts are its instructions.

const AdBudget = z
  .strictObject({
    meta: z.number().describe('Percent change to the 6-month Meta (Facebook/Instagram) ad budget, -100 to 400. 0 = unchanged'),
    google: z.number().describe('Percent change to the 6-month Google ad budget, -100 to 400. 0 = unchanged'),
    tiktok: z.number().describe('Percent change to the 6-month TikTok ad budget, -100 to 400. 0 = unchanged'),
  })
  .describe(
    'Paid acquisition budget change per channel. All 0 unless the scenario changes ad spend. ' +
      'A shift of X% from A to B moves the same money: A = -X, B = +X * ad_spend_6mo_A / ad_spend_6mo_B',
  );

export const Plan = z.strictObject({
  headline: z.string().describe('Punchy 3-7 word name for this universe, e.g. "Loyalty perks for at-risk regulars"'),
  rationale: z
    .string()
    .describe('One or two sentences: why these levers and magnitudes follow from the scenario, citing the measured numbers used'),
  target_segments: z
    .array(z.enum(DATASET.segments))
    .describe(
      'Segments the outreach or price change is aimed at. Empty array = every segment. ' +
        'New = first order recently, Subscriber = on subscription, Repeat = several orders without subscription, One-time = a single order',
    ),
  target_status: z
    .enum(['active', 'lapsed', 'all'])
    .describe(
      'active = ordered in the last 180 days (churn prevention, loyalty, price changes on current buyers); ' +
        'lapsed = no order for 180+ days (win-back, comeback offers); all = both, only if the scenario clearly addresses everyone',
    ),
  engage_pct: z
    .number()
    .describe(
      'Percent (0-100) of targeted, not-yet-engaged customers the campaign gets to start engaging (emails, perks, check-ins, offers). ' +
        'A campaign typically engages 10-40% of who it targets. 0 if the scenario has no customer outreach',
    ),
  subscribe_pct: z
    .number()
    .describe(
      'Percent (0-40) of targeted ACTIVE non-subscribers who start a subscription. Typically 5-20. ' +
        '0 unless the scenario promotes subscription or auto-ship',
    ),
  value_change_pct: z
    .number()
    .describe(
      'Percent change (-50 to 50) in what each targeted customer pays per month. Price rises positive; ' +
        'discounts, coupons and comeback offers negative (a 20% comeback offer = -20). 0 unless the scenario names a price change or offer',
    ),
  ad_budget_change_pct: AdBudget,
  ad_budget_shift: z
    .boolean()
    .describe(
      'true when the scenario MOVES ad money between platforms (shift, move, reallocate) so total ad spend stays the same. ' +
        'Then give the % cut on the source platform(s) and any positive % on the destination(s); the engine moves exactly the freed money',
    ),
});
export type Plan = z.infer<typeof Plan>;

const Reactions = z.strictObject({
  reactions: z.array(
    z.strictObject({
      customer_id: z.number().describe('The id of the customer row'),
      name: z.string().describe("The customer's name from the row"),
      quote: z.string().describe('What this person would post or say, first person, under 30 words'),
      sentiment: z.enum(['positive', 'neutral', 'negative']),
    }),
  ),
});
export type Reaction = z.infer<typeof Reactions>['reactions'][number] & { event: string };

export const UniverseKpis = Kpis.extend({
  ad_spend_change: z.number(),
  net_6mo: z.number(),
  score: z.number(),
});
export type UniverseKpis = z.infer<typeof UniverseKpis>;

/**
 * projection_basis: 'same_draws' while universes are open (the do-nothing run with the
 * same random draws the universes are scored against), else 'expected' (average outcome).
 */
export type RealityState = {
  today: Kpis;
  projection: UniverseKpis;
  projection_basis: 'expected' | 'same_draws';
  profile: SegmentProfile[];
  facts: Fact[];
};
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
  kpis?: UniverseKpis;
  /** The do-nothing projection this universe is scored against. */
  baseline?: UniverseKpis;
  reactions?: Reaction[];
}

/** Reality as measured when the split started; shared by its universes. */
/** seed: one per split, so every universe and the baseline share each customer's random draws. */
type Ctx = { profile: SegmentProfile[]; facts: Fact[]; baseline: UniverseKpis; seed: string };

const universes = new Map<string, Universe>();
const pools = new Map<string, pg.Pool>();
let prodQuery: ProdQuery;
let realityCache: { at: number; value: Promise<RealityState> } | undefined;

// ---- helpers

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : 0));
const round = (v: number, dp = 0) => Math.round(v * 10 ** dp) / 10 ** dp;
const int = (v: number) => Math.round(v).toLocaleString('en-US');
const pct = (fraction: number, dp = 1) => `${round(fraction * 100, dp)}%`;
const signed = (v: number, suffix = '') => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toLocaleString('en-US')}${suffix}`;
const sqls = (...parts: string[]) => parts.map((p) => p.trim()).join('\n\n');
const factSql = (keys: string[]) =>
  `SELECT key, value, label FROM ${DATASET.facts} WHERE key IN (${keys.map((k) => `'${k}'`).join(', ')})`;

function factOf(facts: Fact[], key: string): number {
  const v = facts.find((x) => x.key === key)?.value;
  return v !== undefined && Number.isFinite(v) ? v : 0;
}

const CHANNELS = ['meta', 'google', 'tiktok'] as const;
type Channel = (typeof CHANNELS)[number];

/** Measured 6-month order rate by status and email engagement, from the churn model. */
const ENGAGED_RATES_SQL = `
  SELECT status, engaged, sum(n)::float AS n, (sum(returned)::float / nullif(sum(n), 0)::float) AS p_order
  FROM ${DATASET.rates}
  GROUP BY status, engaged
  ORDER BY status, engaged`;
const EngagedRate = z.object({ status: z.string(), engaged: z.boolean(), n: z.number(), p_order: z.number().nullable() });

/** End-of-horizon counts on a branch, before new customers arrive. */
const OUTCOME_COUNT_SQL = `
  SELECT count(*) FILTER (WHERE status = 'active' AND churned)::int AS churned,
         count(*) FILTER (WHERE status = 'active')::int AS active,
         count(*) FILTER (WHERE status = 'lapsed' AND NOT churned)::int AS returned,
         count(*) FILTER (WHERE status = 'lapsed')::int AS lapsed
  FROM ${DATASET.customers}`;
const OutcomeCount = z.object({ churned: z.number(), active: z.number(), returned: z.number(), lapsed: z.number() });

export function initEngine(query: ProdQuery) {
  prodQuery = query;
}

async function branchQuery(u: Universe, text: string, params: unknown[] = []) {
  const pool = pools.get(u.id);
  if (!pool) throw new Error(`No connection for ${u.id}`);
  return pool.query<Record<string, unknown>>(text, params);
}

async function timed<T>(u: Universe, step: string, fn: () => Promise<T>): Promise<T> {
  u.step = step;
  const t = Date.now();
  const out = await fn();
  u.timings[step] = Date.now() - t;
  return out;
}

// ---- KPIs and score

/** Adds money and score: net_6mo = 6 × monthly revenue − ad spend change; score is relative to the projection. */
function scored(k: Kpis, adSpendChange: number, base?: UniverseKpis): UniverseKpis {
  const ad_spend_change = round(adSpendChange);
  const net_6mo = round(6 * k.revenue - ad_spend_change);
  let score = 0;
  if (base) {
    const dNet = base.net_6mo !== 0 ? (net_6mo - base.net_6mo) / Math.abs(base.net_6mo) : 0;
    const dActive = base.active > 0 ? (k.active - base.active) / base.active : 0;
    score = round(dNet + dActive, 3);
  }
  return { ...k, ad_spend_change, net_6mo, score };
}

async function loadProjection(): Promise<UniverseKpis> {
  const { rows } = await prodQuery(BASELINE_SQL);
  return scored(Kpis.parse(rows[0]), 0);
}

async function loadProfile(): Promise<SegmentProfile[]> {
  const { rows } = await prodQuery(PROFILE_SQL);
  return z.array(SegmentProfile).parse(rows);
}

async function loadFacts(): Promise<Fact[]> {
  const { rows } = await prodQuery(FACTS_SQL);
  return z.array(Fact).parse(rows);
}

async function loadReality(): Promise<RealityState> {
  const [todayRes, projection, profile, facts] = await Promise.all([
    prodQuery(TODAY_KPI_SQL),
    loadProjection(),
    loadProfile(),
    loadFacts(),
  ]);
  const runBaseline = hasActiveUniverses() ? [...universes.values()].find((u) => u.baseline)?.baseline : undefined;
  return runBaseline
    ? { today: Kpis.parse(todayRes.rows[0]), projection: runBaseline, projection_basis: 'same_draws', profile, facts }
    : { today: Kpis.parse(todayRes.rows[0]), projection, projection_basis: 'expected', profile, facts };
}

/** Production today, its do-nothing 6-month projection, the segment profile and the measured facts. */
export function realityState(): Promise<RealityState> {
  if (realityCache && Date.now() - realityCache.at < REALITY_TTL_MS) return realityCache.value;
  const value = loadReality();
  const entry = { at: Date.now(), value };
  realityCache = entry;
  value.catch(() => {
    if (realityCache === entry) realityCache = undefined;
  });
  return value;
}

// ---- Plan

const PLAN_SYSTEM = `You are the planning engine of Multiverse, a strategy simulator for Northwind Naturals, a direct-to-consumer wellness brand (supplements and natural care products bought online as one-time orders or a subscription).
You turn ONE marketing strategy into numeric levers. You do not predict outcomes: a simulator applies your levers to every customer row over the next 6 months, using rates measured in Northwind's own data, and each customer gets their own random draw.

Customers have a segment (New, Subscriber, Repeat, One-time) and a status: active (ordered in the last 180 days; each has a measured 6-month churn risk) or lapsed (no order for 180+ days; each has a measured 6-month return rate).

Levers and how the simulator grounds them:
- target_segments + target_status: who the strategy reaches. Churn-prevention, retention, loyalty and check-in scenarios target ACTIVE customers (often the riskier segments). Win-back, re-activation and comeback scenarios target LAPSED customers. Price changes on current buyers target active customers.
- engage_pct: share of targeted, not-yet-engaged customers who start engaging. Their churn risk / return rate becomes the measured rate of email-engaged customers in their segment and recency bucket (see return_engaged vs return_not_engaged). A campaign typically engages 10-40% of who it targets: one email at the low end, rich multi-touch perks at the high end.
- subscribe_pct: share of targeted active non-subscribers who subscribe; they take the measured subscriber churn rate (churn_subscriber vs churn_non_subscriber). Subscription conversion is typically 5-20%.
- value_change_pct: change in what targeted customers pay per month; discounts negative. The only lever without data behind it: the simulator assumes price elasticity 1.0 scaled by income sensitivity, so price rises raise churn and discounts lower churn and raise win-back.
- ad_budget_change_pct: percent change per channel to the 6-month ad budget (ad_spend_6mo_*). New customers scale with measured ROAS (roas_*) and the paid share of new customers (paid_share_new). "Shift X% of budget from A to B" moves the same money: A = -X, B = +X * spend_A / spend_B.

Rules: set every lever the scenario does not mention to 0 (ad budgets 0 for all channels). Choose realistic magnitudes, not extremes. Do not invent effects the levers cannot express.`;

function factLines(facts: Fact[]) {
  return facts
    .map((f) => `${f.key}: ${f.text || String(round(f.value, 4))} — ${f.label}`)
    .join('\n');
}

function profileLines(profile: SegmentProfile[]) {
  return profile
    .map(
      (p) =>
        `${p.segment} / ${p.status}: ${int(p.n)} customers, ${p.status === 'active' ? 'churn risk' : 'return rate'} ${pct(p.rate)}, ` +
        `avg monthly value ${round(p.avg_value, 2)}, email-engaged ${pct(p.engaged_share, 0)}`,
    )
    .join('\n');
}

async function planFor(u: Universe, ctx: Ctx): Promise<Plan> {
  const result = await chatJson(
    Plan,
    [
      { role: 'system', content: PLAN_SYSTEM },
      {
        role: 'user',
        content:
          `Scenario: ${u.scenario}\n\n` +
          `Customers today by segment and status (measured):\n${profileLines(ctx.profile)}\n\n` +
          `Measured facts (key: value — meaning; rates are fractions):\n${factLines(ctx.facts)}`,
      },
    ],
    { name: 'scenario_plan', temperature: 0.3, maxTokens: 700 },
  );
  u.timings.llm_plan = result.ms;
  const p = result.data;
  const segments = new Set<string>(DATASET.segments);
  const status = p.target_status;
  const lever = (v: number, lo: number, hi: number) => round(clamp(v, lo, hi), 1);
  const ads = {
    meta: lever(p.ad_budget_change_pct.meta, -100, 400),
    google: lever(p.ad_budget_change_pct.google, -100, 400),
    tiktok: lever(p.ad_budget_change_pct.tiktok, -100, 400),
  };
  if (p.ad_budget_shift) {
    // Budget-neutral: the money cut from source platforms goes to the destinations
    // (split by the requested increases), converted to % of each destination's own spend.
    const spend = (c: Channel) => factOf(ctx.facts, `ad_spend_6mo_${c}`);
    const freed = CHANNELS.reduce((sum, c) => sum + (ads[c] < 0 ? (spend(c) * -ads[c]) / 100 : 0), 0);
    const asked = CHANNELS.reduce((sum, c) => sum + Math.max(0, ads[c]), 0);
    if (freed > 0 && asked > 0) {
      for (const c of CHANNELS) {
        if (ads[c] > 0 && spend(c) > 0) ads[c] = lever(((freed * (ads[c] / asked)) / spend(c)) * 100, 0, 400);
      }
    }
  }
  return {
    ...p,
    target_segments: [...new Set(p.target_segments.filter((s) => segments.has(s)))],
    engage_pct: lever(p.engage_pct, 0, 100),
    // Only active customers can subscribe.
    subscribe_pct: status === 'lapsed' ? 0 : lever(p.subscribe_pct, 0, 40),
    value_change_pct: lever(p.value_change_pct, -50, 50),
    ad_budget_change_pct: ads,
  };
}

// ---- Simulation

async function applyPlan(u: Universe, plan: Plan, facts: Fact[], seed: string): Promise<{ receipts: Receipt[]; adSpendChange: number }> {
  const f = (key: string) => factOf(facts, key);
  const r: Receipt[] = [];
  const status = plan.target_status;
  const who = `${plan.target_segments.length ? plan.target_segments.join(', ') : 'all segments'} · ${status === 'all' ? 'active + lapsed' : status}`;

  await branchQuery(u, SIM_PREP_SQL);
  const marked = await branchQuery(u, SIM_MARK_SQL, [plan.target_segments, status]);
  r.push({ label: `Targeted: ${int(marked.rowCount ?? 0)} customers`, value: who, sql: SIM_MARK_SQL.trim() });

  if (plan.engage_pct > 0) {
    const res = await branchQuery(u, SIM_ENGAGE_SQL, [plan.engage_pct / 100, seed]);
    const rates = z.array(EngagedRate).parse((await branchQuery(u, ENGAGED_RATES_SQL)).rows);
    const rate = (st: string, engaged: boolean) => rates.find((x) => x.status === st && x.engaged === engaged)?.p_order ?? 0;
    const evidence: string[] = [];
    if (status !== 'lapsed') {
      evidence.push(`active customers who engage churn ${pct(1 - rate('active', true))} vs ${pct(1 - rate('active', false))}`);
    }
    if (status !== 'active') {
      evidence.push(`lapsed customers who engage return ${pct(f('return_engaged'))} vs ${pct(f('return_not_engaged'))}`);
    }
    r.push({
      label: `Started engaging: ${int(res.rowCount ?? 0)} customers`,
      value: `${plan.engage_pct}% of targeted, not-yet-engaged; measured: ${evidence.join('; ')}`,
      sql: sqls(SIM_ENGAGE_SQL, ENGAGED_RATES_SQL, factSql(['return_engaged', 'return_not_engaged'])),
    });
  }

  if (plan.subscribe_pct > 0) {
    const res = await branchQuery(u, SIM_SUBSCRIBE_SQL, [plan.subscribe_pct / 100, seed]);
    r.push({
      label: `New subscribers: ${int(res.rowCount ?? 0)}`,
      value: `${plan.subscribe_pct}% of targeted active non-subscribers; measured: subscribers churn ${pct(f('churn_subscriber'))} vs ${pct(f('churn_non_subscriber'))} for non-subscribers`,
      sql: sqls(SIM_SUBSCRIBE_SQL, factSql(['churn_subscriber', 'churn_non_subscriber'])),
    });
  }

  if (plan.value_change_pct !== 0) {
    const v = plan.value_change_pct;
    const res = await branchQuery(u, SIM_VALUE_SQL, [v / 100]);
    r.push({
      label: `${v > 0 ? 'Price rise' : 'Discount'} ${signed(v, '%')}: ${int(res.rowCount ?? 0)} customers repriced`,
      value:
        'Assumption: price elasticity 1.0 × income sensitivity (no price tests in the data). ' +
        `Churn risk × (1 ${v > 0 ? '+' : '−'} ${Math.abs(v)}% × sensitivity 0.6-1.3); lapsed return rate moves the opposite way`,
      sql: SIM_VALUE_SQL.trim(),
    });
  }

  r.push({
    label: 'Churn model: measured 6-month rates by segment × recency × engagement',
    value: `out-of-time backtest AUC ${round(f('backtest_auc_active'), 2)} (active) · ${round(f('backtest_auc_lapsed'), 2)} (lapsed)`,
    sql: sqls(RATES_SQL, factSql(['backtest_auc_active', 'backtest_auc_lapsed'])),
  });

  await branchQuery(u, SIM_OUTCOME_SQL, [seed]);
  const out = OutcomeCount.parse((await branchQuery(u, OUTCOME_COUNT_SQL)).rows[0]);
  r.push({
    label: `6 months later: ${int(out.churned)} churned · ${int(out.returned)} returned`,
    value:
      `one draw per customer (${int(out.active)} active, ${int(out.lapsed)} lapsed), the same draw in every universe and the do-nothing baseline (common random numbers). Backtest: active churn predicted ` +
      `${pct(1 - f('backtest_predicted_active'))} vs actual ${pct(1 - f('backtest_actual_active'))}; lapsed return predicted ` +
      `${pct(f('backtest_predicted_lapsed'))} vs actual ${pct(f('backtest_actual_lapsed'))}`,
    sql: sqls(
      SIM_OUTCOME_SQL,
      OUTCOME_COUNT_SQL,
      factSql(['backtest_predicted_active', 'backtest_actual_active', 'backtest_predicted_lapsed', 'backtest_actual_lapsed']),
    ),
  });

  // New customers: organic share unchanged, paid share scales with ROAS-weighted spend (contract formula).
  let baseReturn = 0;
  let newReturn = 0;
  let adSpendChange = 0;
  for (const c of CHANNELS) {
    const spend = f(`ad_spend_6mo_${c}`);
    const roas = f(`roas_${c}`);
    const d = plan.ad_budget_change_pct[c] / 100;
    baseReturn += spend * roas;
    newReturn += spend * (1 + d) * roas;
    adSpendChange += spend * d;
  }
  const m = baseReturn > 0 ? newReturn / baseReturn : 1;
  const new6mo = f('new_customers_6mo');
  const paid = clamp(f('paid_share_new'), 0, 1);
  const n = Math.max(0, Math.round(new6mo * (1 - paid + paid * m)));
  const acquired = await branchQuery(u, SIM_ACQUIRE_SQL, [n, seed]);
  const budgets = CHANNELS.filter((c) => plan.ad_budget_change_pct[c] !== 0)
    .map((c) => `${c} ${signed(plan.ad_budget_change_pct[c], '%')} (ROAS ${round(f(`roas_${c}`), 2)})`)
    .join(', ');
  r.push({
    label: `New customers: ${int(acquired.rowCount ?? 0)}`,
    value:
      `${int(new6mo)} × ((1 − ${round(paid, 3)}) + ${round(paid, 3)} × M ${round(m, 3)}) = ${int(n)}; ` +
      (budgets ? `ad budgets ${budgets}; ad spend ${signed(round(adSpendChange))} over 6 months` : 'ad budgets unchanged'),
    sql: sqls(
      SIM_ACQUIRE_SQL,
      factSql(['new_customers_6mo', 'paid_share_new', ...CHANNELS.flatMap((c) => [`ad_spend_6mo_${c}`, `roas_${c}`])]),
    ),
  });

  return { receipts: r, adSpendChange };
}

// ---- Reactions

const REACTION_SYSTEM = `You write short reactions from Northwind Naturals customers (a direct-to-consumer wellness brand: supplements and natural care products, bought as one-time orders or a subscription) after 6 simulated months of a strategy.
One reaction per customer row, first person, in their own voice, like a review, a text to a friend or a social post. Use their persona (age, job, state, interests, income band) for voice and concrete details. No hashtags.
mv_event is what happened to them:
- engaged: they received the campaign (emails, perks, check-ins, offers) and started engaging with the brand.
- subscribed: they started a Northwind subscription.
- repriced: what they pay changed by the plan's value change (see below); react to that exact change and direction.
- churned: they stopped buying from Northwind during these 6 months.
- returned: a lapsed customer who came back and ordered again.
- new: a new customer who found Northwind through ads or organically.
mv_target = true means the strategy reached them; false means it did not.
what_happened states exactly what happened to that person: follow it literally (direction of any price change, whether they got an offer, whether they stayed).
Each quote must match what actually happened to that person and what the plan actually did: only mention a discount, perk, offer or price rise if the plan has it and they were targeted (never thank someone for a discount they did not get); churned customers do not praise the brand; new customers are not "coming back".`;

function planSummary(plan: Plan) {
  const v = plan.value_change_pct;
  const ads = CHANNELS.filter((c) => plan.ad_budget_change_pct[c] !== 0)
    .map((c) => `${c} ${signed(plan.ad_budget_change_pct[c], '%')}`)
    .join(', ');
  return [
    `Headline: ${plan.headline}`,
    `Targets: ${plan.target_segments.length ? plan.target_segments.join(', ') : 'all segments'}, status ${plan.target_status}`,
    `Campaign engages ${plan.engage_pct}% of targeted customers who were not yet engaged`,
    `Subscription push converts ${plan.subscribe_pct}% of targeted active non-subscribers`,
    v === 0
      ? 'Prices: unchanged (no discount, no price rise)'
      : v > 0
        ? `Prices: targeted customers now pay ${v}% MORE (a price rise)`
        : `Prices: targeted customers get a ${-v}% discount (they pay LESS)`,
    `Ad budgets: ${ads || 'unchanged'}`,
  ].join('\n');
}

/** Plain words for what happened to one sampled customer, so quotes cannot get the direction wrong. */
function whatHappened(row: Record<string, unknown>, plan: Plan): string {
  const v = plan.value_change_pct;
  const reached = row.mv_target === true;
  const price = !reached || v === 0 ? '' : v < 0 ? ` They were offered ${-v}% off (they pay LESS).` : ` Their price went UP ${v}%.`;
  switch (row.mv_event) {
    case 'engaged':
      return `Reached by the campaign and started engaging (opening/clicking emails, perks).${price} Still a customer.`;
    case 'subscribed':
      return `Reached by the campaign and started a subscription.${price}`;
    case 'repriced':
      return `Reached by the strategy.${price} Still a customer.`;
    case 'churned':
      return reached
        ? `Reached by the campaign but stopped buying anyway during these 6 months.${price}`
        : 'Not reached by any campaign; stopped buying during these 6 months.';
    case 'returned':
      return reached
        ? `Had lapsed; reached by the campaign and came back to order again.${price}`
        : 'Had lapsed and came back on their own (no campaign reached them, no offer).';
    case 'new':
      return 'Brand-new customer who just found Northwind (ads or word of mouth). Never received any offer.';
    default:
      return 'Nothing special happened.';
  }
}

async function reactionsFor(u: Universe, plan: Plan): Promise<Reaction[]> {
  const sample = await branchQuery(u, REACTION_SAMPLE_SQL);
  const rows = sample.rows.map((row) => ({ ...row, what_happened: whatHappened(row, plan) }));
  if (rows.length === 0) return [];
  const result = await chatJson(
    Reactions,
    [
      { role: 'system', content: REACTION_SYSTEM },
      {
        role: 'user',
        content: `Strategy: ${u.scenario}\nWhat the plan did:\n${planSummary(plan)}\n\nCustomers:\n${JSON.stringify(rows)}`,
      },
    ],
    { name: 'reactions', temperature: 0.9, maxTokens: 1000 },
  );
  u.timings.llm_reactions = result.ms;
  const eventById = new Map(sample.rows.map((row) => [Number(row.id), typeof row.mv_event === 'string' ? row.mv_event : '']));
  return result.data.reactions.map((x) => ({ ...x, event: eventById.get(x.customer_id) ?? '' }));
}

// ---- Lifecycle

async function runUniverse(u: Universe, ctx: Ctx) {
  try {
    await timed(u, 'fork', () => forkBranch(u.id, BRANCH_TTL_S));
    const ep = await timed(u, 'connect', () => getPrimaryEndpoint(u.branch));
    pools.set(u.id, openBranchPool(ep.endpoint, ep.host));
    u.status = 'simulating';
    const plan = await timed(u, 'plan', () => planFor(u, ctx));
    u.plan = plan;
    const applied = await timed(u, 'apply', () => applyPlan(u, plan, ctx.facts, ctx.seed));
    u.receipts = applied.receipts;
    u.kpis = await timed(u, 'kpis', async () =>
      scored(Kpis.parse((await branchQuery(u, KPI_SQL)).rows[0]), applied.adSpendChange, ctx.baseline),
    );
    u.status = 'ready';
    u.reactions = await timed(u, 'reactions', () => reactionsFor(u, plan));
    u.step = undefined;
  } catch (err) {
    // A failed reactions call leaves a ready universe usable.
    if (u.status !== 'ready') u.status = 'error';
    u.error = err instanceof Error ? err.message : String(err);
    console.error(`[multiverse] ${u.id} failed at ${u.step}:`, err);
  }
}

/** Fork one universe per scenario (max 3) and simulate them in parallel (fire and forget). */
export async function split(scenarios: string[]): Promise<string[]> {
  const list = scenarios.map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) throw new Error('Give at least one scenario');
  if (list.length > MAX_UNIVERSES) throw new Error(`At most ${MAX_UNIVERSES} universes at a time`);

  // The workspace allows only 4 running computes (production + 3 universes), so
  // remove every earlier universe branch first, including ones a restart forgot.
  await Promise.all([...pools.values()].map((p) => p.end().catch(() => undefined)));
  pools.clear();
  universes.clear();
  await cleanup();

  const run = Date.now().toString(36);
  const [profile, facts] = await Promise.all([loadProfile(), loadFacts()]);
  // The do-nothing universe with this run's draws: same customers' luck, no strategy.
  const newBase = Math.round(facts.find((x) => x.key === 'new_customers_6mo')?.value ?? 0);
  const baseline = scored(Kpis.parse((await prodQuery(DO_NOTHING_SQL, [run, newBase])).rows[0]), 0);
  const ctx: Ctx = { profile, facts, baseline, seed: run };
  const created = list.map((scenario, i) => {
    const id = `mv-${run}-${String.fromCharCode(97 + i)}`;
    const u: Universe = {
      id,
      label: `Universe ${String.fromCharCode(65 + i)}`,
      scenario,
      branch: `${PROJECT}/branches/${id}`,
      status: 'forking',
      timings: {},
      receipts: [],
      baseline,
    };
    universes.set(id, u);
    return u;
  });
  for (const u of created) void runUniverse(u, ctx);
  return created.map((u) => u.id);
}

async function dropUniverse(u: Universe) {
  const pool = pools.get(u.id);
  pools.delete(u.id);
  await pool?.end().catch(() => undefined);
  await deleteBranch(u.branch).catch((err: unknown) => console.warn(`[multiverse] delete ${u.id}:`, err));
}

/** Delete every universe except the winner. */
export async function collapse(winnerId: string): Promise<{ collapsed: string[]; ms: number }> {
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

/** Copy the winner's customers into production in one transaction, then settle derived columns. */
export async function promote(id: string): Promise<{ rows: number; restorePoint: string; ms: number }> {
  const u = universes.get(id);
  if (!u || u.status !== 'ready') throw new Error('Universe is not ready');
  const t = Date.now();
  // No backup branch (it would hold one of the 4 compute slots): Lakebase keeps
  // 7 days of history, so reality as of now can be restored with a point-in-time
  // branch (spec.source_branch_time = restorePoint).
  const restorePoint = new Date().toISOString();

  // DATASET.columns excludes the mv_* simulation columns.
  const cols = DATASET.columns;
  const colList = cols.join(', ');
  const table = DATASET.customers;
  const { rows } = await branchQuery(u, `SELECT ${colList} FROM ${table} ORDER BY id`);
  const chunkRows = Math.max(1, Math.floor(MAX_PARAMS / cols.length));

  // A transaction needs one connection, so use a dedicated client on production.
  const prodEp = await getPrimaryEndpoint(PROD_BRANCH);
  const prodPool = openBranchPool(prodEp.endpoint, prodEp.host);
  const client = await prodPool.connect();
  const q = (text: string, params?: unknown[]) => client.query(text, params);
  try {
    await q('BEGIN');
    await q(`DELETE FROM ${table}`);
    for (let i = 0; i < rows.length; i += chunkRows) {
      const params: unknown[] = [];
      const tuples = rows.slice(i, i + chunkRows).map((row) => {
        const ph = cols.map((c) => {
          params.push(row[c]);
          return `$${params.length}`;
        });
        return `(${ph.join(', ')})`;
      });
      await q(`INSERT INTO ${table} (${colList}) VALUES ${tuples.join(', ')}`, params);
    }
    for (const stmt of SETTLE_SQL) await q(stmt);
    // Keep an id sequence (if any) ahead of the copied ids; a no-op without one.
    await q(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT max(id) FROM ${table}))`);
    await q('COMMIT');
  } catch (err) {
    await q('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
    await prodPool.end().catch(() => undefined);
  }
  u.status = 'promoted';
  realityCache = undefined;
  return { rows: rows.length, restorePoint, ms: Date.now() - t };
}

export function state(): Universe[] {
  return [...universes.values()];
}

/** True while any universe holds a branch that is being built or can be promoted. */
export function hasActiveUniverses(): boolean {
  return [...universes.values()].some((u) => u.status === 'forking' || u.status === 'simulating' || u.status === 'ready');
}

/** Delete stray universe branches left by earlier runs or restarts. */
export async function cleanup(): Promise<string[]> {
  const keep = new Set(
    [...universes.values()].filter((u) => !['collapsed', 'promoted'].includes(u.status)).map((u) => u.branch),
  );
  const stray = (await listBranches()).filter(
    (b) => b.includes('/branches/mv-') && !b.includes('/branches/mv-backup-') && !keep.has(b),
  );
  await Promise.all(stray.map((b) => deleteBranch(b).catch(() => undefined)));
  return stray;
}
