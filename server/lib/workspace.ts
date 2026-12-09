// One authenticated Databricks client for the app. In Databricks Apps it picks up
// the service principal's DATABRICKS_CLIENT_ID / DATABRICKS_CLIENT_SECRET.
import { getWorkspaceClient } from '@databricks/lakebase';

export const workspace = getWorkspaceClient({});

export function callApi(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  payload?: unknown,
  query?: Record<string, string>,
): Promise<unknown> {
  return workspace.apiClient.request({
    path,
    method,
    query,
    headers: new Headers({ Accept: 'application/json', 'Content-Type': 'application/json' }),
    raw: false,
    payload,
  });
}
