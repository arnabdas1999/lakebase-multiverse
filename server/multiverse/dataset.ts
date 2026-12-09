// Everything dataset-specific lives here: the Northwind tables, the KPIs and
// the simulation SQL. See docs/engine-contract.md for the shared interface.
//
// The SQL strings are also shown to judges as "receipts", so they are kept
// readable (see `sql` below, which strips the source indentation).
//
// Types: node-postgres returns NUMERIC/BIGINT as strings, so every number that
// a zod schema parses is cast to ::float or ::int in SQL.
import { z } from 'zod';

const CUSTOMERS = 'app.customers';
const RATES = 'app.churn_rates';
const FACTS = 'app.facts';

/** Every app.customers column, id first, in table order. Single source of truth for promote and SIM_ACQUIRE. */
const CUSTOMER_COLUMNS = [
  'id',
  'lead_id',
  'name',
  'age',
  'gender',
  'state',
  'income_band',
  'home',
  'job_title',
  'interests',
  'segment',
  'status',
  'churned',
  'is_subscriber',
  'orders',
  'days_since_order',
  'days_since_first_order',
  'rec_bucket',
  'email_engaged',
  'email_ok',
  'acq_channel',
  'total_sales',
  'monthly_value',
  'price_sensitivity',
  'churn_risk',
  'return_rate',
] as const;
type CustomerColumn = (typeof CUSTOMER_COLUMNS)[number];

const PERSONA_COLUMNS = [
  'name',
  'age',
  'gender',
  'state',
  'income_band',
  'home',
  'job_title',
  'interests',
  'segment',
  'status',
  'is_subscriber',
  'orders',
  'days_since_order',
  'monthly_value',
  'acq_channel',
  'email_engaged',
  'churned',
] as const satisfies readonly CustomerColumn[];

export const DATASET = {
  customers: 'app.customers',
  rates: 'app.churn_rates',
  facts: 'app.facts',
  segments: ['New', 'Subscriber', 'Repeat', 'One-time'],
  columns: CUSTOMER_COLUMNS,
  personaColumns: PERSONA_COLUMNS,
} as const;

/** Strips the common leading indentation and surrounding blank lines, so receipts read cleanly. */
function sql(strings: TemplateStringsArray, ...values: unknown[]): string {
  const text = strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''), '');
  const lines = text.replace(/^\s*\n/, '').replace(/\s+$/, '').split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  return lines.map((l) => l.slice(indent)).join('\n');
}

/**
 * Measured 6-month return rate for a customer's bucket in app.churn_rates, as a
 * correlated scalar subquery on the row aliased `c`. NULL when the bucket does
 * not exist (e.g. no lapsed New customers), so callers always coalesce.
 */
function bucketRate(status: string, segment: string, engaged: string, recBucket = 'c.rec_bucket'): string {
  return (
    `(SELECT k.p_return FROM ${RATES} k WHERE k.status = ${status} AND k.segment = ${segment}` +
    ` AND k.rec_bucket = ${recBucket} AND k.engaged = ${engaged})`
  );
}

/** Status-level return rate (all buckets pooled), the last-resort fallback. */
const STATUS_RATE = `(SELECT sum(k.returned)::float / nullif(sum(k.n), 0) FROM ${RATES} k WHERE k.status = c.status)`;

/**
 * One uniform draw in [0, 1) per customer, from md5(id, run seed, step).
 * Common random numbers: within a run, a customer gets the SAME draw in every
 * universe and in the do-nothing baseline, so differences between universes come
 * from the strategy, not from luck. `seed` is the SQL parameter holding the run seed.
 */
const unitHash = (key: string) => `(('x' || substr(md5(${key}), 1, 8))::bit(32)::bigint / 4294967296.0)::float8`;
const draw = (step: string, seed: string) =>
  `WITH d AS (SELECT id, ${unitHash(`id::text || ':' || ${seed}::text || ':${step}'`)} AS r FROM ${CUSTOMERS})`;
/** Order in which recent customers are cloned as new customers (seeded, so identical across universes). */
const acquireOrder = (seed: string) => `md5(r.id::text || ':' || g::text || ':' || ${seed}::text || ':acquire')`;

// ---------------------------------------------------------------------------
// KPIs

export const Kpis = z.object({
  customers: z.number(),
  active: z.number(),
  churn_pct: z.number(),
  returned: z.number(),
  new_customers: z.number(),
  revenue: z.number(),
  avg_value: z.number(),
});
export type Kpis = z.infer<typeof Kpis>;

/**
 * End state of a universe branch (after the simulation, so mv_event exists).
 * churn_pct: share of customers active at the start (not simulated new ones) who churned.
 * revenue: monthly revenue run-rate of customers still active at the end.
 */
export const KPI_SQL = sql`
  SELECT
    count(*)::int AS customers,
    (count(*) FILTER (WHERE NOT churned))::int AS active,
    coalesce(round((
      100.0 * count(*) FILTER (WHERE status = 'active' AND churned AND mv_event IS DISTINCT FROM 'new')
        / nullif(count(*) FILTER (WHERE status = 'active' AND mv_event IS DISTINCT FROM 'new'), 0))::numeric,
      1), 0)::float AS churn_pct,
    (count(*) FILTER (WHERE status = 'lapsed' AND NOT churned))::int AS returned,
    (count(*) FILTER (WHERE mv_event = 'new'))::int AS new_customers,
    round(coalesce(sum(monthly_value) FILTER (WHERE NOT churned), 0)::numeric)::float AS revenue,
    round(coalesce(avg(monthly_value) FILTER (WHERE NOT churned), 0)::numeric, 2)::float AS avg_value
  FROM ${CUSTOMERS}`;

/**
 * Production today. Production has no mv_event column (SIM_PREP only runs on
 * universe branches), and nothing has happened yet, so churn_pct, returned and
 * new_customers are 0. Same columns as KPI_SQL.
 */
export const TODAY_KPI_SQL = sql`
  SELECT
    count(*)::int AS customers,
    (count(*) FILTER (WHERE NOT churned))::int AS active,
    0::float AS churn_pct,
    0::int AS returned,
    0::int AS new_customers,
    round(coalesce(sum(monthly_value) FILTER (WHERE NOT churned), 0)::numeric)::float AS revenue,
    round(coalesce(avg(monthly_value) FILTER (WHERE NOT churned), 0)::numeric, 2)::float AS avg_value
  FROM ${CUSTOMERS}`;

/**
 * Production, no draws: the EXPECTED do-nothing outcome after 6 months.
 * Each active customer stays with probability 1 - churn_risk, each lapsed one
 * returns with probability return_rate, and new customers keep arriving at the
 * last 6 months' pace. Same columns as KPI_SQL.
 */
export const BASELINE_SQL = sql`
  WITH f AS (
    SELECT
      coalesce(max(value) FILTER (WHERE key = 'new_customers_6mo'), 0) AS new_n,
      coalesce(max(value) FILTER (WHERE key = 'new_customer_monthly_value'), 0) AS new_value
    FROM ${FACTS}
  ), c AS (
    SELECT
      count(*) AS n,
      coalesce(sum(1 - churn_risk) FILTER (WHERE status = 'active'), 0) AS stay,  -- expected active who stay
      coalesce(sum(return_rate) FILTER (WHERE status = 'lapsed'), 0) AS ret,      -- expected lapsed who return
      coalesce(avg(churn_risk) FILTER (WHERE status = 'active'), 0) AS risk,
      coalesce(sum((1 - churn_risk) * monthly_value) FILTER (WHERE status = 'active'), 0)
        + coalesce(sum(return_rate * monthly_value) FILTER (WHERE status = 'lapsed'), 0) AS rev
    FROM ${CUSTOMERS}
  ), e AS (
    SELECT
      c.n + f.new_n AS customers,
      c.stay + c.ret + f.new_n AS active,
      100 * c.risk AS churn_pct,
      c.ret AS returned,
      f.new_n AS new_customers,
      c.rev + f.new_n * f.new_value AS revenue
    FROM c, f
  )
  SELECT
    round(customers::numeric)::int AS customers,
    round(active::numeric)::int AS active,
    round(churn_pct::numeric, 1)::float AS churn_pct,
    round(returned::numeric)::int AS returned,
    round(new_customers::numeric)::int AS new_customers,
    round(revenue::numeric)::float AS revenue,
    round(coalesce(revenue / nullif(active, 0), 0)::numeric, 2)::float AS avg_value
  FROM e`;

// ---------------------------------------------------------------------------
// Profile, facts and the churn model (grounding for the LLM and receipts)

export const SegmentProfile = z.object({
  segment: z.string(),
  status: z.string(),
  n: z.number(),
  rate: z.number(),
  avg_value: z.number(),
  engaged_share: z.number(),
});
export type SegmentProfile = z.infer<typeof SegmentProfile>;

/** rate = avg churn_risk for active customers, avg return_rate for lapsed ones. */
export const PROFILE_SQL = sql`
  SELECT
    segment,
    status,
    count(*)::int AS n,
    round(coalesce(avg(CASE WHEN status = 'active' THEN churn_risk ELSE return_rate END), 0)::numeric, 3)::float AS rate,
    round(coalesce(avg(monthly_value), 0)::numeric, 2)::float AS avg_value,
    round(avg(email_engaged::int)::numeric, 3)::float AS engaged_share
  FROM ${CUSTOMERS}
  GROUP BY segment, status
  ORDER BY status, array_position(ARRAY['New', 'Subscriber', 'Repeat', 'One-time'], segment)`;

export const Fact = z.object({
  key: z.string(),
  value: z.number(),
  text: z
    .string()
    .nullish()
    .transform((v) => v ?? ''),
  label: z
    .string()
    .nullish()
    .transform((v) => v ?? ''),
});
export type Fact = z.infer<typeof Fact>;

export const FACTS_SQL = sql`
  SELECT key, coalesce(value, 0)::float AS value, coalesce(text, '') AS text, coalesce(label, '') AS label
  FROM ${FACTS}
  ORDER BY key`;

/** The churn model: measured share of each bucket who ordered in the next 180 days. */
export const RATES_SQL = sql`
  SELECT status, segment, rec_bucket, engaged, n::int AS n, returned::int AS returned,
    round(p_return::numeric, 3)::float AS p_return
  FROM ${RATES}
  ORDER BY status, segment, rec_bucket, engaged`;

// ---------------------------------------------------------------------------
// Simulation, run in this order on a universe branch.

/** Bookkeeping columns, universe branches only (never promoted). */
export const SIM_PREP_SQL = sql`
  ALTER TABLE ${CUSTOMERS}
    ADD COLUMN IF NOT EXISTS mv_event text,
    ADD COLUMN IF NOT EXISTS mv_target boolean NOT NULL DEFAULT false`;

/** $1 text[] segments ([] = all), $2 'active' | 'lapsed' | 'all'. rowCount = targeted customers. */
export const SIM_MARK_SQL = sql`
  UPDATE ${CUSTOMERS} SET mv_target = true
  WHERE (cardinality($1::text[]) = 0 OR segment = ANY($1::text[]))
    AND ($2::text = 'all' OR status = $2::text)`;

/**
 * $1 fraction 0..1 of targeted, not-yet-engaged customers who start engaging ($2 = run seed)
 * with email. Their rate becomes the measured engaged rate for their bucket,
 * never worse than before. rowCount = newly engaged.
 */
export const SIM_ENGAGE_SQL = sql`
  ${draw('engage', '$2')}
  UPDATE ${CUSTOMERS} c SET
    email_engaged = true,
    mv_event = 'engaged',
    churn_risk = CASE WHEN c.status = 'active'
      THEN least(c.churn_risk, 1 - coalesce(${bucketRate('c.status', 'c.segment', 'true')}, 1 - c.churn_risk))
      ELSE c.churn_risk END,
    return_rate = CASE WHEN c.status = 'lapsed'
      THEN greatest(c.return_rate, coalesce(${bucketRate('c.status', 'c.segment', 'true')}, c.return_rate))
      ELSE c.return_rate END
  FROM d
  WHERE d.id = c.id AND c.mv_target AND NOT c.email_engaged AND d.r < $1::float8`;

/**
 * $1 fraction 0..1 of targeted active non-subscribers who subscribe ($2 = run seed). Their churn
 * risk becomes the measured Subscriber rate for their bucket, never worse.
 * rowCount = new subscribers.
 */
export const SIM_SUBSCRIBE_SQL = sql`
  ${draw('subscribe', '$2')}
  UPDATE ${CUSTOMERS} c SET
    is_subscriber = true,
    segment = 'Subscriber',
    mv_event = 'subscribed',
    churn_risk = least(c.churn_risk,
      1 - coalesce(${bucketRate("'active'", "'Subscriber'", 'c.email_engaged')}, 1 - c.churn_risk))
  FROM d
  WHERE d.id = c.id AND c.mv_target AND c.status = 'active' AND NOT c.is_subscriber AND d.r < $1::float8`;

/**
 * $1 = value change v (-0.5..0.5) for targeted customers. ASSUMPTION (no price
 * tests in the data): churn risk scales by (1 + v * price_sensitivity), return
 * rate by (1 - v * price_sensitivity). rowCount = repriced customers.
 */
export const SIM_VALUE_SQL = sql`
  UPDATE ${CUSTOMERS} c SET
    monthly_value = round((c.monthly_value * (1 + $1::float8))::numeric, 2),
    churn_risk = CASE WHEN c.status = 'active'
      THEN least(0.99, greatest(0.01, c.churn_risk * (1 + $1::float8 * c.price_sensitivity)))
      ELSE c.churn_risk END,
    return_rate = CASE WHEN c.status = 'lapsed'
      THEN least(0.95, greatest(0, c.return_rate * (1 - $1::float8 * c.price_sensitivity)))
      ELSE c.return_rate END,
    mv_event = coalesce(c.mv_event, 'repriced')
  WHERE c.mv_target`;

/**
 * The next 6 months, one draw per customer: an active customer churns if
 * r < churn_risk; a lapsed customer returns if r < return_rate. $1 = run seed.
 */
export const SIM_OUTCOME_SQL = sql`
  ${draw('outcome', '$1')}
  UPDATE ${CUSTOMERS} c SET
    churned = CASE WHEN c.status = 'active'
      THEN coalesce(d.r < c.churn_risk, false)
      ELSE NOT coalesce(d.r < c.return_rate, false) END,
    mv_event = CASE
      WHEN c.status = 'active' AND d.r < c.churn_risk THEN 'churned'
      WHEN c.status = 'lapsed' AND d.r < c.return_rate THEN 'returned'
      ELSE c.mv_event END
  FROM d
  WHERE d.id = c.id`;

/** How SIM_ACQUIRE fills each column of a new customer; columns not listed are copied from the clone `c`. */
const NEW_CUSTOMER: Partial<Record<CustomerColumn, string>> = {
  id: `(SELECT max(id) FROM ${CUSTOMERS}) + row_number() OVER ()`,
  lead_id: 'NULL::text',
  segment: `'New'`,
  status: `'active'`,
  churned: 'false',
  is_subscriber: 'false',
  orders: '1',
  days_since_order: '0',
  days_since_first_order: '0',
  rec_bucket: `'0-60'`,
  total_sales: 'c.monthly_value',
  churn_risk: `coalesce(${bucketRate("'active'", "'New'", 'c.email_engaged', "'0-60'")}, c.churn_risk)`,
  return_rate: 'NULL::numeric',
};

/**
 * $1 int n new customers, cloned (with replacement) from customers whose first
 * order was in the last 180 days, as new active customers with the measured
 * New 0-60 day churn risk. $2 = run seed (same clones in every universe).
 */
export const SIM_ACQUIRE_SQL = sql`
  INSERT INTO ${CUSTOMERS} (${CUSTOMER_COLUMNS.join(', ')}, mv_event, mv_target)
  SELECT
    ${CUSTOMER_COLUMNS.map((col) => NEW_CUSTOMER[col] ?? `c.${col}`).join(',\n    ')},
    'new',
    false
  FROM (
    -- recent customers, each available up to 8 times (sampling with replacement)
    SELECT r.* FROM ${CUSTOMERS} r CROSS JOIN generate_series(1, 8) g
    WHERE r.days_since_first_order <= 180
    ORDER BY ${acquireOrder('$2')}
    LIMIT $1::int
  ) c`;

/**
 * The do-nothing universe for a run, computed read-only on production with the
 * SAME draws (seed $1) and the SAME n new customers ($2) as the universes, so a
 * universe's difference from it is the effect of its strategy alone.
 * Same columns as KPI_SQL.
 */
export const DO_NOTHING_SQL = sql`
  ${draw('outcome', '$1')},
  o AS (
    SELECT c.status, c.monthly_value,
      CASE WHEN c.status = 'active' THEN coalesce(d.r < c.churn_risk, false)
           ELSE NOT coalesce(d.r < c.return_rate, false) END AS churned_end
    FROM ${CUSTOMERS} c JOIN d ON d.id = c.id
  ),
  n AS (
    SELECT r.monthly_value FROM ${CUSTOMERS} r CROSS JOIN generate_series(1, 8) g
    WHERE r.days_since_first_order <= 180
    ORDER BY ${acquireOrder('$1')}
    LIMIT $2::int
  ),
  t AS (
    SELECT
      count(*) + (SELECT count(*) FROM n) AS customers,
      count(*) FILTER (WHERE NOT churned_end) + (SELECT count(*) FROM n) AS active,
      100.0 * count(*) FILTER (WHERE status = 'active' AND churned_end)
        / nullif(count(*) FILTER (WHERE status = 'active'), 0) AS churn_pct,
      count(*) FILTER (WHERE status = 'lapsed' AND NOT churned_end) AS returned,
      (SELECT count(*) FROM n) AS new_customers,
      coalesce(sum(monthly_value) FILTER (WHERE NOT churned_end), 0)
        + (SELECT coalesce(sum(monthly_value), 0) FROM n) AS revenue
    FROM o
  )
  SELECT
    customers::int AS customers,
    active::int AS active,
    round(coalesce(churn_pct, 0)::numeric, 1)::float AS churn_pct,
    returned::int AS returned,
    new_customers::int AS new_customers,
    round(revenue::numeric)::float AS revenue,
    round(coalesce(revenue / nullif(active, 0), 0)::numeric, 2)::float AS avg_value
  FROM t`;

/** Numeric persona columns come back as strings from node-postgres; cast them. */
const PERSONA_SELECT = PERSONA_COLUMNS.map((col) => (col === 'monthly_value' ? `${col}::float AS ${col}` : col)).join(
  ', ',
);

/** Up to 2 customers per event (targeted ones first), at most 8, for grounded reactions. */
export const REACTION_SAMPLE_SQL = sql`
  SELECT id, mv_event, mv_target, ${PERSONA_SELECT}
  FROM (
    SELECT *, row_number() OVER (PARTITION BY mv_event ORDER BY mv_target DESC, random()) AS rn
    FROM ${CUSTOMERS}
    WHERE mv_event IS NOT NULL
  ) x
  WHERE rn <= 2
  ORDER BY rn, mv_event  -- one of each event first, then seconds
  LIMIT 8`;

// ---------------------------------------------------------------------------
// Settle: run in order on production after promote copies a universe in.
// Production has no mv_event / mv_target columns.

export const SETTLE_SQL: readonly string[] = [
  // 1. Status follows the 6-month outcome: churned customers are now lapsed
  //    (last order ~181 days ago), returned ones are active (just ordered).
  sql`
    UPDATE ${CUSTOMERS} SET
      status = CASE WHEN churned THEN 'lapsed' ELSE 'active' END,
      rec_bucket = CASE WHEN churned THEN '181-365' ELSE '0-60' END,
      days_since_order = CASE WHEN churned THEN 181 ELSE 0 END
    WHERE (status = 'lapsed') IS DISTINCT FROM churned`,
  // 2. Active customers carry a churn_risk, lapsed ones a return_rate: keep the
  //    existing value, else the bucket's measured rate, else the status-level rate.
  sql`
    UPDATE ${CUSTOMERS} c SET
      churn_risk = CASE WHEN c.status = 'active'
        THEN coalesce(c.churn_risk, 1 - ${bucketRate('c.status', 'c.segment', 'c.email_engaged')}, 1 - ${STATUS_RATE})
        END,
      return_rate = CASE WHEN c.status = 'lapsed'
        THEN coalesce(c.return_rate, ${bucketRate('c.status', 'c.segment', 'c.email_engaged')}, ${STATUS_RATE})
        END
    WHERE (c.status = 'active' AND (c.churn_risk IS NULL OR c.return_rate IS NOT NULL))
       OR (c.status = 'lapsed' AND (c.return_rate IS NULL OR c.churn_risk IS NOT NULL))`,
];
