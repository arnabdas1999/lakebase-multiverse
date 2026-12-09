import { z } from 'zod';
import { Application, Response } from 'express';
import { DATASET, DEMO_SEED_SQL, DEMO_TABLE_SQL } from '../multiverse/dataset';
import { cleanup, collapse, initEngine, promote, realityKpis, realityProfile, split, state, type ProdQuery } from '../multiverse/engine';

interface AppKitWithLakebase {
  lakebase: { query: ProdQuery };
  server: { extend(fn: (app: Application) => void): void };
}

// Max 3: the workspace allows 4 running computes (production + 3 universes).
const SplitBody = z.object({ scenarios: z.array(z.string().trim().min(3).max(300)).min(1).max(3) });
const IdBody = z.object({ id: z.string().min(1) });

function fail(res: Response, err: unknown, status = 500) {
  const message = err instanceof Error ? err.message : String(err);
  console.error('[multiverse]', message);
  res.status(status).json({ error: message });
}

async function seedDemo(query: ProdQuery, force: boolean) {
  await query('CREATE SCHEMA IF NOT EXISTS app');
  if (force) await query(`DROP TABLE IF EXISTS ${DATASET.table}`);
  await query(DEMO_TABLE_SQL);
  const { rows } = await query(`SELECT count(*)::int AS n FROM ${DATASET.table}`);
  if (z.number().parse(rows[0]?.n) === 0) await query(DEMO_SEED_SQL);
}

export async function setupMultiverseRoutes(appkit: AppKitWithLakebase) {
  const query: ProdQuery = (text, params) => appkit.lakebase.query(text, params);
  initEngine(query);
  try {
    await seedDemo(query, false);
  } catch (err) {
    console.warn('[multiverse] demo seed skipped:', err instanceof Error ? err.message : err);
  }

  appkit.server.extend((app) => {
    app.get('/api/mv/state', async (_req, res) => {
      try {
        const [kpis, profile] = await Promise.all([realityKpis(), realityProfile()]);
        res.json({ dataset: DATASET.table, reality: { kpis, profile }, universes: state() });
      } catch (err) {
        fail(res, err);
      }
    });

    app.post('/api/mv/split', async (req, res) => {
      const body = SplitBody.safeParse(req.body);
      if (!body.success) return fail(res, new Error('Give 1-3 scenarios of 3-300 characters'), 400);
      try {
        res.json({ ids: await split(body.data.scenarios) });
      } catch (err) {
        fail(res, err);
      }
    });

    app.post('/api/mv/collapse', async (req, res) => {
      const body = IdBody.safeParse(req.body);
      if (!body.success) return fail(res, new Error('id is required'), 400);
      try {
        res.json(await collapse(body.data.id));
      } catch (err) {
        fail(res, err);
      }
    });

    app.post('/api/mv/promote', async (req, res) => {
      const body = IdBody.safeParse(req.body);
      if (!body.success) return fail(res, new Error('id is required'), 400);
      try {
        res.json(await promote(body.data.id));
      } catch (err) {
        fail(res, err);
      }
    });

    app.post('/api/mv/cleanup', async (_req, res) => {
      try {
        res.json({ deleted: await cleanup() });
      } catch (err) {
        fail(res, err);
      }
    });

    // Demo data only: rebuild the stand-in table. Disable once real data is loaded.
    app.post('/api/mv/reset-demo', async (_req, res) => {
      if (DATASET.table !== 'app.customers') return fail(res, new Error('Reset only applies to the demo table'), 400);
      try {
        await seedDemo(query, true);
        res.json({ ok: true });
      } catch (err) {
        fail(res, err);
      }
    });
  });
}
