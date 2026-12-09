import { createApp, analytics, lakebase, server } from '@databricks/appkit';
import { setupSampleLakebaseRoutes } from './routes/lakebase/todo-routes';
import { setupDbCheckRoute } from './routes/lakebase/db-check-routes';
import { setupMultiverseRoutes } from './routes/multiverse-routes';

createApp({
  plugins: [
    analytics(),
    lakebase(),
    server(),
  ],
  async onPluginsReady(appkit) {
    setupDbCheckRoute(appkit);
    await setupMultiverseRoutes(appkit);
    await setupSampleLakebaseRoutes(appkit);
  },
}).catch(console.error);
