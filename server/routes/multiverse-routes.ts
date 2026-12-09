import { z } from 'zod';
import { Application, Response } from 'express';
import {
  cleanup,
  collapse,
  hasActiveUniverses,
  initEngine,
  promote,
  realityState,
  split,
  state,
  type ProdQuery,
} from '../multiverse/engine';
import { ensureLoaded, loadFromUnityCatalog } from '../multiverse/loader';

interface AppKitWithLakebase {
  lakebase: { query: ProdQuery };
  server: { extend(fn: (app: Application) => void): void };
}

const DATASET_NAME = 'Northwind Naturals';

// Max 3: the workspace allows 4 running computes (production + 3 universes).
const SplitBody = z.object({ scenarios: z.array(z.string().trim().min(3).max(300)).min(1).max(3) });
const IdBody = z.object({ id: z.string().min(1) });

function fail(res: Response, err: unknown, status = 500) {
  const message = err instanceof Error ? err.message : String(err);
  console.error('[multiverse]', message);
  res.status(status).json({ error: message });
}

export async function setupMultiverseRoutes(appkit: AppKitWithLakebase) {
  const query: ProdQuery = (text, params) => appkit.lakebase.query(text, params);
  initEngine(query);
  try {
    await ensureLoaded(query);
  } catch (err) {
    console.warn('[multiverse] Unity Catalog load skipped:', err instanceof Error ? err.message : err);
  }

  appkit.server.extend((app) => {
    app.get('/api/mv/state', async (_req, res) => {
      try {
        res.json({ dataset: DATASET_NAME, reality: await realityState(), universes: state() });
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

    // Rebuild reality from Unity Catalog. Universes are forks of production, so reloading
    // under them would make their comparisons meaningless.
    app.post('/api/mv/reload', async (_req, res) => {
      if (hasActiveUniverses()) {
        return fail(res, new Error('Collapse or clean up the open universes before reloading reality'), 409);
      }
      try {
        res.json(await loadFromUnityCatalog(query));
      } catch (err) {
        fail(res, err);
      }
    });
  });
}
