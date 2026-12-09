import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { Button, Card, CardContent, CardHeader, CardTitle, Skeleton } from '@databricks/appkit-ui/react';
import { RefreshCw } from 'lucide-react';

const DbCheckSchema = z.object({
  ok: z.literal(true),
  database: z.string(),
  user: z.string(),
  version: z.string(),
  latencyMs: z.number(),
});

type DbCheck = z.infer<typeof DbCheckSchema>;

type State =
  | { status: 'loading' }
  | { status: 'ok'; data: DbCheck }
  | { status: 'error'; message: string };

export function DbCheckCard() {
  const [state, setState] = useState<State>({ status: 'loading' });

  const run = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      const res = await fetch('/api/db-check');
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const parsed = DbCheckSchema.safeParse(await res.json());
      if (!parsed.success) throw new Error('Unexpected response from /api/db-check');
      setState({ status: 'ok', data: parsed.data });
    } catch (err) {
      setState({ status: 'error', message: err instanceof Error ? err.message : 'Unknown error' });
    }
  }, []);

  useEffect(() => {
    void run();
  }, [run]);

  return (
    <Card className="shadow-lg">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle>Lakebase connection</CardTitle>
        <Button variant="ghost" size="icon" onClick={() => void run()} disabled={state.status === 'loading'}>
          <RefreshCw className={`h-4 w-4 ${state.status === 'loading' ? 'animate-spin' : ''}`} />
          <span className="sr-only">Re-run check</span>
        </Button>
      </CardHeader>
      <CardContent>
        {state.status === 'loading' && (
          <div className="space-y-2">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-full" />
          </div>
        )}
        {state.status === 'error' && (
          <p className="text-sm text-destructive" data-testid="db-check-error">
            Could not reach Lakebase: {state.message}
          </p>
        )}
        {state.status === 'ok' && (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm" data-testid="db-check-result">
            <dt className="text-muted-foreground">Database</dt>
            <dd className="font-mono">{state.data.database}</dd>
            <dt className="text-muted-foreground">User</dt>
            <dd className="font-mono break-all">{state.data.user}</dd>
            <dt className="text-muted-foreground">Version</dt>
            <dd className="font-mono break-words">{state.data.version}</dd>
            <dt className="text-muted-foreground">Latency</dt>
            <dd className="font-mono">{state.data.latencyMs} ms</dd>
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
