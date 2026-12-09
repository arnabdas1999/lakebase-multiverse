# Multiverse engine contract (Northwind data)

Shared interface between the three backend pieces. Each piece owns its files:

| Piece | Owns | Depends on |
|---|---|---|
| Loader + routes | `server/multiverse/loader.ts`, `server/routes/multiverse-routes.ts` | engine exports below |
| Dataset SQL | `server/multiverse/dataset.ts` | Lakebase tables below |
| Engine | `server/multiverse/engine.ts` | dataset exports below |

Do not edit `client/`, `server/lib/*` or another piece's files.

## Lakebase tables (schema `app`, on the `production` branch)

Built in Unity Catalog by `pipelines/northwind/build.sql`, copied into Lakebase by the loader.

**`app.customers`**: one row per customer as of 2026-12-09, PK `id`.

| column | type | notes |
|---|---|---|
| id | int | PK |
| lead_id | text | null for simulated new customers |
| name, gender, state, income_band, home, job_title, interests | text | persona; may be null |
| age | int | may be null |
| segment | text | `New` \| `Subscriber` \| `Repeat` \| `One-time` |
| status | text | `active` (ordered in last 180 days) \| `lapsed` |
| churned | boolean | = (status = 'lapsed') today; in a universe it is the state at the end of the 6-month horizon |
| is_subscriber, email_engaged, email_ok | boolean | |
| orders, days_since_order, days_since_first_order | int | |
| rec_bucket | text | `0-60`, `61-120`, `121-180`, `181-365`, `365+` (days since last order) |
| acq_channel | text | `paid ads`, `TikTok Shop`, `organic`, `direct`, `email`, `subscription`, `other` |
| total_sales, monthly_value, price_sensitivity | numeric | money is on a hidden scale; ratios are real. price_sensitivity 1.3 (<$100K), 1.0, 0.6 (>$250K) |
| churn_risk | numeric | P(no order in next 180 days), active customers only, else null |
| return_rate | numeric | P(order in next 180 days), lapsed customers only, else null |

**`app.churn_rates`**: the churn model. `status, segment, rec_bucket text, engaged boolean, n bigint, returned bigint, p_segment double, p_return double`. `p_return` = measured share who ordered in the next 180 days (shrunk toward the segment rate). Churn risk = 1 - p_return.

**`app.facts`**: `key text, value double, text text, label text`. Keys:
`as_of` (text), `horizon_days`, `new_customers_6mo`, `new_customer_monthly_value`, `paid_share_new`,
`ad_spend_6mo_meta|google|tiktok`, `roas_meta|google|tiktok`, `churn_subscriber`, `churn_non_subscriber`,
`return_engaged`, `return_not_engaged`, `email_click_rate`, `email_human_open_rate`,
`backtest_auc_active|lapsed`, `backtest_predicted_active|lapsed`, `backtest_actual_active|lapsed`.

## Simulation model (6-month horizon)

Every universe plays out the next 6 months for **every** customer: an active customer churns if their own random draw < `churn_risk`; a lapsed customer returns if their draw < `return_rate`. Strategies change those probabilities for the customers they target before the draw, then new customers arrive.

Levers (chosen by the LLM per scenario):

| lever | range | effect | grounding |
|---|---|---|---|
| `target_segments` | subset of 4 segments, [] = all | who is targeted | |
| `target_status` | `active` \| `lapsed` \| `all` | churn prevention vs win-back | |
| `engage_pct` | 0-100 | that % of targeted, not-yet-engaged customers start engaging; their rate becomes the measured **engaged** rate for their bucket (never worse than before) | `churn_rates` engaged vs not |
| `subscribe_pct` | 0-40 | that % of targeted **active** non-subscribers subscribe; segment → `Subscriber`, churn risk becomes the measured subscriber rate for their bucket (never worse) | `churn_rates` Subscriber rows |
| `value_change_pct` | -50..50 | targeted customers' monthly_value × (1+v). Active: churn_risk × (1 + v·price_sensitivity), clamped 0.01-0.99. Lapsed: return_rate × (1 - v·price_sensitivity), clamped 0-0.95 | **assumption** (no price tests in the data), labelled as such |
| `ad_budget_change_pct` | `{meta, google, tiktok}` each -100..200 | new customers = round(new_customers_6mo × ((1 - paid_share_new) + paid_share_new × M)), M = Σ spend_p(1+Δp)·roas_p / Σ spend_p·roas_p. Ad spend change = Σ spend_p·Δp | `facts` ad spend, ROAS, paid share |

## dataset.ts exports

```ts
export const DATASET: {
  customers: 'app.customers'; rates: 'app.churn_rates'; facts: 'app.facts';
  segments: readonly ['New', 'Subscriber', 'Repeat', 'One-time'];
  columns: readonly string[];        // every app.customers column, id first (used by promote)
  personaColumns: readonly string[]; // shown to the reactions LLM
};
export const Kpis: z.ZodObject<...>;  // { customers, active, churn_pct, returned, new_customers, revenue, avg_value } all numbers
//   revenue = monthly revenue run-rate = Σ monthly_value of customers not churned
//   churn_pct = % of customers active at the start (status='active', not new) who churned
export const KPI_SQL: string;         // end state of a table (universe branch, or production today)
export const BASELINE_SQL: string;    // production, no params: EXPECTED do-nothing outcome after 6 months, same shape as Kpis
export const SegmentProfile: z.ZodObject<...>; // { segment, status, n, rate, avg_value, engaged_share }; rate = avg churn_risk (active) or return_rate (lapsed)
export const PROFILE_SQL: string;
export const Fact: z.ZodObject<...>;  // { key, value, text, label }  (text may be null -> '')
export const FACTS_SQL: string;
export const RATES_SQL: string;       // readable churn model rows, for receipts
// Simulation, run in this order on a universe branch:
export const SIM_PREP_SQL: string;      // add mv_event text, mv_target boolean default false (IF NOT EXISTS)
export const SIM_MARK_SQL: string;      // $1 text[] segments ([] = all), $2 text status ('active'|'lapsed'|'all'); sets mv_target; rowCount = targeted
export const SIM_ENGAGE_SQL: string;    // $1 fraction 0..1; rowCount = customers newly engaged; mv_event 'engaged'
export const SIM_SUBSCRIBE_SQL: string; // $1 fraction 0..1; rowCount = new subscribers; mv_event 'subscribed'
export const SIM_VALUE_SQL: string;     // $1 v fraction -0.5..0.5; rowCount = repriced; mv_event 'repriced' (if none yet)
export const SIM_OUTCOME_SQL: string;   // no params; per-customer draw; mv_event 'churned' / 'returned'
export const SIM_ACQUIRE_SQL: string;   // $1 int n; clones recent customers (days_since_first_order <= 180) as new active customers, mv_event 'new'
export const REACTION_SAMPLE_SQL: string; // up to 2 rows per mv_event (prefer mv_target), max 8; columns id, mv_event, mv_target, personaColumns
export const SETTLE_SQL: readonly string[]; // run on production after promote: status/rec_bucket from churned, fill missing churn_risk/return_rate from app.churn_rates
```

Every per-customer random draw uses its own `random()` in a CTE (`WITH d AS (SELECT id, random() AS r FROM app.customers)`) joined by id, so Postgres cannot evaluate it once per group.

## engine.ts exports (used by routes)

```ts
export type ProdQuery = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export function initEngine(query: ProdQuery): void;
export function realityState(): Promise<{ today: Kpis; projection: UniverseKpis; profile: SegmentProfile[]; facts: Fact[] }>;
export function split(scenarios: string[]): Promise<string[]>;
export function collapse(id: string): Promise<{ collapsed: string[]; ms: number }>;
export function promote(id: string): Promise<{ rows: number; restorePoint: string; ms: number }>;
export function state(): Universe[];
export function cleanup(): Promise<string[]>;
export function hasActiveUniverses(): boolean;
// UniverseKpis = Kpis & { ad_spend_change: number; net_6mo: number; score: number }
//   net_6mo = 6 × revenue − ad_spend_change. score = Δnet_6mo/|baseline net| + Δactive/baseline active (vs projection; 0 for the projection)
```

## loader.ts exports

```ts
export function loadFromUnityCatalog(query: ProdQuery): Promise<{ tables: Record<string, number>; ms: number }>;
export function ensureLoaded(query: ProdQuery): Promise<boolean>; // loads if app.facts is missing; true if it loaded
```

Routes: `GET /api/mv/state` → `{ dataset: 'Northwind Naturals', reality: await realityState(), universes: state() }`; `POST /api/mv/split|collapse|promote|cleanup` as before; `POST /api/mv/reload` reloads reality from Unity Catalog (409 while universes exist). The old demo table, `seedDemo` and `/api/mv/reset-demo` are removed.
