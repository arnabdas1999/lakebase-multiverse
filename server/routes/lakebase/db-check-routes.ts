import { z } from 'zod';
import { Application } from 'express';

const DbCheckRow = z.object({
  database: z.string(),
  user: z.string(),
  version: z.string(),
});

interface AppKitWithLakebase {
  lakebase: {
    query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

const DB_CHECK_SQL = `
  SELECT current_database() AS database,
         current_user       AS "user",
         version()          AS version
`;

export function setupDbCheckRoute(appkit: AppKitWithLakebase) {
  appkit.server.extend((app) => {
    app.get('/api/db-check', async (_req, res) => {
      const started = Date.now();
      try {
        const { rows } = await appkit.lakebase.query(DB_CHECK_SQL);
        const row = DbCheckRow.parse(rows[0]);
        res.json({ ok: true, ...row, latencyMs: Date.now() - started });
      } catch (err) {
        console.error('[db-check] Lakebase query failed:', err);
        res.status(500).json({ ok: false, error: 'Lakebase query failed' });
      }
    });
  });
}
