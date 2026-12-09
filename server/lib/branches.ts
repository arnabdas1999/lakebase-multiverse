// Lakebase branch lifecycle via the Postgres REST API, run as the app's
// service principal. SDK 0.17 has no `postgres` service, so this calls
// /api/2.0/postgres/* through the workspace client's authenticated apiClient.
import { z } from 'zod';
import type pg from 'pg';
import { createLakebasePool } from '@databricks/lakebase';
import { callApi, workspace } from './workspace';

export const PROJECT = 'projects/hackathon-db';
export const PROD_BRANCH = `${PROJECT}/branches/production`;
const DATABASE = 'databricks_postgres';

const Operation = z.object({
  name: z.string(),
  done: z.boolean().optional(),
  error: z.object({ message: z.string().optional() }).passthrough().optional(),
});

const EndpointList = z.object({
  endpoints: z
    .array(
      z.object({
        name: z.string(),
        status: z
          .object({
            current_state: z.string().optional(),
            hosts: z.object({ host: z.string() }).partial().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

function api(method: 'GET' | 'POST' | 'DELETE', path: string, payload?: unknown, query?: Record<string, string>) {
  return callApi(method, `/api/2.0/postgres/${path}`, payload, query);
}

async function waitForOperation(op: z.infer<typeof Operation>, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let current = op;
  while (!current.done) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${current.name}`);
    await new Promise((r) => setTimeout(r, 500));
    current = Operation.parse(await api('GET', current.name));
  }
  if (current.error) throw new Error(current.error.message ?? 'Operation failed');
  return current;
}

function assertDeletable(branchName: string) {
  if (branchName === PROD_BRANCH || !branchName.startsWith(`${PROJECT}/branches/`)) {
    throw new Error(`Refusing to delete ${branchName}`);
  }
}

/** Copy-on-write fork of production. ttlSeconds caps how long a forgotten branch lives. */
export async function forkBranch(branchId: string, ttlSeconds = 3600) {
  const op = Operation.parse(
    await api(
      'POST',
      `${PROJECT}/branches`,
      { spec: { source_branch: PROD_BRANCH, ttl: `${ttlSeconds}s` } },
      { branch_id: branchId },
    ),
  );
  await waitForOperation(op);
  return `${PROJECT}/branches/${branchId}`;
}

/** The branch's read-write endpoint (created with the branch). */
export async function getPrimaryEndpoint(branchName: string) {
  const list = EndpointList.parse(await api('GET', `${branchName}/endpoints`));
  const ep = list.endpoints?.[0];
  const host = ep?.status?.hosts?.host;
  if (!ep || !host) throw new Error(`No endpoint with a host on ${branchName}`);
  return { endpoint: ep.name, host, state: ep.status?.current_state };
}

/** A pg pool on the given branch endpoint, authenticated as the app's service principal. */
export function openBranchPool(endpoint: string, host: string): pg.Pool {
  return createLakebasePool({
    workspaceClient: workspace,
    endpoint,
    host,
    database: DATABASE,
    user: process.env.DATABRICKS_CLIENT_ID,
    max: 2,
  });
}

const BranchList = z.object({ branches: z.array(z.object({ name: z.string() })).optional() });

/** Full resource names of all branches in the project. */
export async function listBranches(): Promise<string[]> {
  const list = BranchList.parse(await api('GET', `${PROJECT}/branches`));
  return (list.branches ?? []).map((b) => b.name);
}

/** Remove a branch's compute but keep its data (frees one of the workspace's active-compute slots). */
export async function deleteEndpoint(endpointName: string) {
  if (endpointName.startsWith(`${PROD_BRANCH}/`)) throw new Error('Refusing to delete the production endpoint');
  const op = Operation.parse(await api('DELETE', endpointName));
  await waitForOperation(op);
}

export async function deleteBranch(branchName: string) {
  assertDeletable(branchName);
  const op = Operation.parse(await api('DELETE', branchName));
  await waitForOperation(op);
}
