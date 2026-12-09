import { z } from 'zod';

export const Kpis = z.object({
  customers: z.number(),
  active: z.number(),
  churn_pct: z.number(),
  revenue: z.number(),
  avg_value: z.number(),
});
export type Kpis = z.infer<typeof Kpis>;

const Plan = z.object({
  headline: z.string(),
  rationale: z.string(),
  target_segments: z.array(z.string()),
  value_change_pct: z.number(),
  churn_pressure: z.number(),
  acquisition_pct: z.number(),
});

const Universe = z.object({
  id: z.string(),
  label: z.string(),
  scenario: z.string(),
  branch: z.string(),
  status: z.enum(['forking', 'simulating', 'ready', 'error', 'collapsed', 'promoted']),
  step: z.string().optional(),
  error: z.string().optional(),
  timings: z.record(z.string(), z.number()),
  plan: Plan.optional(),
  receipts: z.array(z.object({ label: z.string(), value: z.string(), sql: z.string().optional() })),
  kpis: Kpis.optional(),
  reactions: z
    .array(
      z.object({
        customer_id: z.number(),
        name: z.string(),
        quote: z.string(),
        sentiment: z.enum(['positive', 'neutral', 'negative']),
        event: z.string(),
      }),
    )
    .optional(),
});
export type Universe = z.infer<typeof Universe>;

const State = z.object({
  dataset: z.string(),
  reality: z.object({
    kpis: Kpis,
    profile: z.array(
      z.object({ segment: z.string(), n: z.number(), churn_rate: z.number(), avg_value: z.number(), avg_income: z.number() }),
    ),
  }),
  universes: z.array(Universe),
});
export type State = z.infer<typeof State>;

async function call(path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...init });
  const body: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const parsed = z.object({ error: z.string() }).safeParse(body);
    throw new Error(parsed.success ? parsed.data.error : `Request failed (${res.status})`);
  }
  return body;
}

export const api = {
  state: async () => State.parse(await call('/api/mv/state')),
  split: (scenarios: string[]) => call('/api/mv/split', { method: 'POST', body: JSON.stringify({ scenarios }) }),
  collapse: async (id: string) =>
    z.object({ collapsed: z.array(z.string()), ms: z.number() }).parse(
      await call('/api/mv/collapse', { method: 'POST', body: JSON.stringify({ id }) }),
    ),
  promote: async (id: string) =>
    z.object({ rows: z.number(), restorePoint: z.string(), ms: z.number() }).parse(
      await call('/api/mv/promote', { method: 'POST', body: JSON.stringify({ id }) }),
    ),
  resetDemo: () => call('/api/mv/reset-demo', { method: 'POST' }),
};
