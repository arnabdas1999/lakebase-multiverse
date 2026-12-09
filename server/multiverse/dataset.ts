// Everything dataset-specific lives here. To switch to Minerva's data, change
// DATASET (table + column mapping) and, if needed, the SQL helpers below.
import { z } from 'zod';

export const DATASET = {
  table: 'app.customers',
  id: 'id',
  segment: 'city', // grouping column used for targeting and baselines
  value: 'monthly_spend', // revenue per customer per month
  churn: 'churned', // boolean
  income: 'income', // used to weight price sensitivity per customer
  // Columns copied when promoting a universe to reality (excludes id).
  copyColumns: ['name', 'age', 'city', 'income', 'monthly_spend', 'tenure_months', 'churned'],
  // Columns shown to the persona generator.
  personaColumns: ['name', 'age', 'city', 'income', 'monthly_spend', 'tenure_months', 'churned'],
} as const;

const T = DATASET.table;
const SEG = DATASET.segment;
const VAL = DATASET.value;
const CH = DATASET.churn;
const INC = DATASET.income;

/** Stand-in dataset so the app works before the real data arrives. */
export const DEMO_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${T} (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    age INT NOT NULL,
    city TEXT NOT NULL,
    income INT NOT NULL,
    monthly_spend NUMERIC(10,2) NOT NULL,
    tenure_months INT NOT NULL,
    churned BOOLEAN NOT NULL DEFAULT false
  )`;

export const DEMO_SEED_SQL = `
  INSERT INTO ${T} (name, age, city, income, monthly_spend, tenure_months, churned)
  SELECT
    (ARRAY['Ava','Liam','Mia','Noah','Zoe','Ethan','Priya','Arjun','Sofia','Kenji','Omar','Lena'])[1 + floor(random()*12)::int]
      || ' ' || (ARRAY['Patel','Kim','Garcia','Smith','Chen','Okafor','Rossi','Nguyen'])[1 + floor(random()*8)::int],
    18 + floor(random()*60)::int,
    (ARRAY['NYC','LA','Chicago','Austin','Seattle','Miami'])[1 + floor(random()*6)::int],
    inc,
    round((inc / 1000.0 * 0.8 + random() * 60)::numeric, 2),
    1 + floor(random()*60)::int,
    random() < (0.06 + 0.12 * (1 - inc / 200000.0))
  FROM (SELECT 25000 + floor(random()*175000)::int AS inc FROM generate_series(1, 2000)) s`;

export const KPI_SQL = `
  SELECT
    count(*)::int AS customers,
    (count(*) FILTER (WHERE NOT ${CH}))::int AS active,
    round(avg(${CH}::int)::numeric * 100, 1)::float AS churn_pct,
    round(coalesce(sum(${VAL}) FILTER (WHERE NOT ${CH}), 0)::numeric, 0)::float AS revenue,
    round(coalesce(avg(${VAL}) FILTER (WHERE NOT ${CH}), 0)::numeric, 2)::float AS avg_value
  FROM ${T}`;

export const Kpis = z.object({
  customers: z.number(),
  active: z.number(),
  churn_pct: z.number(),
  revenue: z.number(),
  avg_value: z.number(),
});
export type Kpis = z.infer<typeof Kpis>;

/** Per-segment baselines measured from the data: these ground the simulation. */
export const PROFILE_SQL = `
  SELECT
    ${SEG}::text AS segment,
    count(*)::int AS n,
    round(avg(${CH}::int)::numeric, 3)::float AS churn_rate,
    round(avg(${VAL})::numeric, 2)::float AS avg_value,
    round(avg(${INC}))::int AS avg_income
  FROM ${T}
  GROUP BY 1
  ORDER BY 1`;

export const SegmentProfile = z.object({
  segment: z.string(),
  n: z.number(),
  churn_rate: z.number(),
  avg_value: z.number(),
  avg_income: z.number(),
});
export type SegmentProfile = z.infer<typeof SegmentProfile>;

// ---- Simulation SQL (run on a universe branch). $1 = target segments (text[], empty = all).
const TARGET = `(cardinality($1::text[]) = 0 OR c.${SEG}::text = ANY($1::text[]))`;

export const SIM_PREP_SQL = `ALTER TABLE ${T} ADD COLUMN IF NOT EXISTS mv_event TEXT`;

/** $2 = multiplier on value for active targeted customers. */
export const SIM_REPRICE_SQL = `
  UPDATE ${T} c SET ${VAL} = round(c.${VAL} * $2, 2), mv_event = 'repriced'
  WHERE NOT c.${CH} AND ${TARGET}`;

/**
 * Per-customer churn draw. Probability = segment's observed churn rate x churn
 * pressure, plus price sensitivity that is higher for customers earning less
 * than their segment's average. $2 = churn pressure (0..1), $3 = value change (fraction, >= 0).
 */
// Each customer gets their own random draw in a CTE (volatile, so materialized
// once per row). Without it, Postgres can evaluate random() once per segment,
// which flips whole segments at a time.
const DRAW = `WITH d AS (SELECT ${DATASET.id} AS id, random() AS r FROM ${T})`;

export const SIM_CHURN_SQL = `
  ${DRAW}
  UPDATE ${T} c SET ${CH} = true, mv_event = 'churned'
  FROM (${PROFILE_SQL}) s, d
  WHERE d.id = c.${DATASET.id} AND c.${SEG}::text = s.segment AND NOT c.${CH} AND ${TARGET}
    AND d.r < least(0.9, s.churn_rate * $2 * 3
        + $3 * 0.25 * (s.avg_income::float / greatest(c.${INC}, 1)))`;

/** Win back churned customers. $2 = pull (0..1). Easier where the segment churns less. */
export const SIM_WINBACK_SQL = `
  ${DRAW}
  UPDATE ${T} c SET ${CH} = false, mv_event = 'won_back'
  FROM (${PROFILE_SQL}) s, d
  WHERE d.id = c.${DATASET.id} AND c.${SEG}::text = s.segment AND c.${CH} AND ${TARGET}
    AND d.r < least(0.6, $2 * (1 - s.churn_rate) * 0.5)`;

/** New customers cloned from look-alike active customers. $2 = how many. */
export const SIM_ACQUIRE_SQL = `
  INSERT INTO ${T} (name, age, city, income, monthly_spend, tenure_months, churned, mv_event)
  SELECT c.name, c.age, c.city, c.income, c.monthly_spend, 0, false, 'new'
  FROM ${T} c WHERE NOT c.${CH} AND ${TARGET}
  ORDER BY random() LIMIT $2`;

export const ACTIVE_TARGET_COUNT_SQL = `SELECT count(*)::int AS n FROM ${T} c WHERE NOT c.${CH} AND ${TARGET}`;

/** Customers the simulation touched, for grounded reactions. */
export const REACTION_SAMPLE_SQL = `
  SELECT ${DATASET.id} AS id, mv_event, ${DATASET.personaColumns.join(', ')}
  FROM (
    SELECT *, row_number() OVER (PARTITION BY mv_event ORDER BY random()) AS rn
    FROM ${T} WHERE mv_event IS NOT NULL
  ) x
  WHERE rn <= 2
  LIMIT 6`;
