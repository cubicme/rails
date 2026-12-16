// The dashboard process: the real parts, composed once (`npm run dev`). One view store serves the whole
// process, because two store objects on one folder lose overlapping writes.

import { parseConfig, ConfigError } from './config';
import { getRailsList, startRun } from './rails';
import { createTwgReader } from './twg';
import { createViewStore } from './viewStore';
import { startDashboard } from './start';
import { createUi } from './ui';

try {
  const config = parseConfig(process.env);
  const ui = await createUi();
  const dashboard = await startDashboard({
    config,
    reader: createTwgReader(config),
    views: createViewStore(config.dataDir),
    rails: { list: (name, signal) => getRailsList(config.railsApiUrl, name, { signal }), start: (input) => startRun(config, input) },
    // One JSON line per request. The entry has fixed fields only (app.ts).
    log: (entry) => console.log(JSON.stringify(entry)),
    ui: (req, res) => ui.middleware(req, res, () => res.writeHead(404).end()),
  });
  console.log(JSON.stringify({ listening: `http://127.0.0.1:${dashboard.port}/jira/`, twg: config.twg.path ? 'found' : 'missing' }));
  const stop = () => void Promise.all([dashboard.close(), ui.close()]).finally(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (err) {
  // A bad setting names its variable only; any other startup error prints its class, not its text.
  console.error(err instanceof ConfigError ? `config: ${err.message}` : `start failed: ${(err as Error).name}`);
  process.exit(1);
}
