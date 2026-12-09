// Copies the Northwind tables from Unity Catalog into Lakebase (schema `app`,
// production branch). Reads with the SQL Statement Execution API as the app's
// service principal, writes into `<name>_load` tables, then swaps all three in
// one transaction so readers never see a half-loaded reality.
import { z } from 'zod';
import { callApi } from '../lib/workspace';
import type { ProdQuery } from '../multiverse/engine';

const SOURCES = [
  { uc: 'workspace.northwind.mv_customers', name: 'customers', pk: 'id' },
  { uc: 'workspace.northwind.mv_churn_rates', name: 'churn_rates', pk: null },
  { uc: 'workspace.northwind.mv_facts', name: 'facts', pk: 'key' },
] as const;

const MAX_PARAMS = 60_000;
const POLL_MS = 1_000;
const POLL_TIMEOUT_MS = 180_000;

const Column = z.object({
  name: z.string(),
  type_name: z.string().optional(),
  type_precision: z.number().optional(),
  type_scale: z.number().optional(),
});
type Column = z.infer<typeof Column>;

const Chunk = z.object({
  data_array: z.array(z.array(z.string().nullable())).optional(),
  next_chunk_internal_link: z.string().optional(),
});

const Statement = z.object({
  statement_id: z.string(),
  status: z.object({
    state: z.string(),
    error: z.object({ message: z.string().optional() }).loose().optional(),
  }),
  manifest: z.object({ schema: z.object({ columns: z.array(Column).optional() }).optional() }).optional(),
  result: Chunk.optional(),
});
type Statement = z.infer<typeof Statement>;

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

function pgType(col: Column): string {
  switch ((col.type_name ?? '').toUpperCase()) {
    case 'STRING':
      return 'text';
    case 'INT':
    case 'SHORT':
    case 'BYTE':
      return 'integer';
    case 'LONG':
      return 'bigint';
    case 'DOUBLE':
    case 'FLOAT':
      return 'double precision';
    case 'DECIMAL':
      return col.type_precision !== undefined && col.type_scale !== undefined
        ? `numeric(${col.type_precision},${col.type_scale})`
        : 'numeric';
    case 'BOOLEAN':
      return 'boolean';
    case 'DATE':
      return 'date';
    case 'TIMESTAMP':
    case 'TIMESTAMP_NTZ':
      return 'timestamptz';
    default:
      return 'text';
  }
}

/** GET an internal link such as `/api/2.0/sql/statements/x/result/chunks/1?row_offset=10`. */
function getLink(link: string): Promise<unknown> {
  const url = new URL(link, 'http://placeholder');
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => {
    query[k] = v;
  });
  return callApi('GET', url.pathname, undefined, Object.keys(query).length ? query : undefined);
}

async function runStatement(statement: string): Promise<Statement> {
  const warehouseId = process.env.DATABRICKS_WAREHOUSE_ID;
  if (!warehouseId) throw new Error('DATABRICKS_WAREHOUSE_ID is not set');
  let res = Statement.parse(
    await callApi('POST', '/api/2.0/sql/statements', {
      warehouse_id: warehouseId,
      statement,
      wait_timeout: '30s',
      on_wait_timeout: 'CONTINUE',
      disposition: 'INLINE',
      format: 'JSON_ARRAY',
    }),
  );
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (res.status.state === 'PENDING' || res.status.state === 'RUNNING') {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${statement}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
    res = Statement.parse(await callApi('GET', `/api/2.0/sql/statements/${res.statement_id}`));
  }
  if (res.status.state !== 'SUCCEEDED') {
    throw new Error(`${statement} ${res.status.state}: ${res.status.error?.message ?? 'no error message'}`);
  }
  return res;
}

async function readTable(uc: string): Promise<{ columns: Column[]; rows: (string | null)[][] }> {
  const res = await runStatement(`SELECT * FROM ${uc}`);
  const columns = res.manifest?.schema?.columns ?? [];
  if (columns.length === 0) throw new Error(`${uc}: no columns in result manifest`);
  const rows: (string | null)[][] = [...(res.result?.data_array ?? [])];
  let next = res.result?.next_chunk_internal_link;
  while (next) {
    const chunk = Chunk.parse(await getLink(next));
    rows.push(...(chunk.data_array ?? []));
    next = chunk.next_chunk_internal_link;
  }
  return { columns, rows };
}

async function writeLoadTable(query: ProdQuery, name: string, columns: Column[], rows: (string | null)[][]) {
  const table = `app.${ident(`${name}_load`)}`;
  await query(`DROP TABLE IF EXISTS ${table}`);
  await query(`CREATE TABLE ${table} (${columns.map((c) => `${ident(c.name)} ${pgType(c)}`).join(', ')})`);
  const colList = columns.map((c) => ident(c.name)).join(', ');
  const perChunk = Math.max(1, Math.floor(MAX_PARAMS / columns.length));
  for (let start = 0; start < rows.length; start += perChunk) {
    const batch = rows.slice(start, start + perChunk);
    const params: (string | null)[] = [];
    const tuples = batch.map((row) => {
      const slots = columns.map((_, i) => {
        params.push(row[i] ?? null);
        return `$${params.length}`;
      });
      return `(${slots.join(', ')})`;
    });
    await query(`INSERT INTO ${table} (${colList}) VALUES ${tuples.join(', ')}`, params);
  }
}

export async function loadFromUnityCatalog(query: ProdQuery): Promise<{ tables: Record<string, number>; ms: number }> {
  const started = Date.now();
  const tables: Record<string, number> = {};
  await query('CREATE SCHEMA IF NOT EXISTS app');
  for (const src of SOURCES) {
    console.log(`[loader] reading ${src.uc}`);
    const { columns, rows } = await readTable(src.uc);
    console.log(`[loader] ${src.uc}: ${rows.length} rows, ${columns.length} columns; writing app.${src.name}_load`);
    await writeLoadTable(query, src.name, columns, rows);
    tables[`app.${src.name}`] = rows.length;
  }
  // One parameterless multi-statement query: simple protocol, one connection. Postgres runs a
  // multi-statement simple query as a single implicit transaction, so the swap is atomic and a
  // failure rolls back cleanly (an explicit BEGIN would leave the pooled connection in an
  // aborted transaction on error).
  const swap = [
    ...SOURCES.flatMap((s) => [
      `DROP TABLE IF EXISTS app.${ident(s.name)}`,
      `ALTER TABLE app.${ident(`${s.name}_load`)} RENAME TO ${ident(s.name)}`,
    ]),
    ...SOURCES.flatMap((s) => (s.pk ? [`ALTER TABLE app.${ident(s.name)} ADD PRIMARY KEY (${ident(s.pk)})`] : [])),
  ].join(';\n');
  console.log('[loader] swapping load tables into place');
  await query(`${swap};`);
  const ms = Date.now() - started;
  console.log(`[loader] done in ${ms} ms`, tables);
  return { tables, ms };
}

/** Loads from Unity Catalog only if app.facts is missing. True if it loaded. */
export async function ensureLoaded(query: ProdQuery): Promise<boolean> {
  const { rows } = await query(`SELECT to_regclass('app.facts') IS NOT NULL AS present`);
  if (rows[0]?.present === true) {
    console.log('[loader] app.facts present; skipping load');
    return false;
  }
  console.log('[loader] app.facts missing; loading from Unity Catalog');
  await loadFromUnityCatalog(query);
  return true;
}
