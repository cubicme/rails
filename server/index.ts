// Composition root: config -> modules -> HTTP server + engine tick loop.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { apiErrorHandler, createApi } from './api';
import { createBrokerClient } from './brokerClient';
import { loadConfig } from './config';
import { createEngine } from './engine';
import { createLegacyWorkload } from './workload/legacy';
import { createFsm } from './fsm';
import { createHarnessAdapters, createScriptRunner } from './harness/index';
import { createReviewInbox } from './plannotator';
import { createStore } from './store';
import { createTerminalAccess } from './terminal/access';
import { createTerminalHost } from './terminal/host';
import { createTerminalRecords } from './terminal/records';
import { createSupervisedWorkload } from './workload/supervised';

/** How often the terminals of runs are looked at. Each one is checked only when its own time has come (domain/terminal.ts). */
const TERMINAL_SYNC_MS = 2_000;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = loadConfig(path.join(repoRoot, 'config.json'));
const dataDir = path.join(repoRoot, 'data');

const store = createStore(dataDir);
// One broker for both sides: the API validates workflows against its catalog, the engine asks it for runners.
const broker = createBrokerClient(config.broker.url);
const harnesses = createHarnessAdapters();
const scripts = createScriptRunner();
/** PORT in the environment overrides config.json, so a second checkout can run beside the main one. */
const port = Number(process.env.PORT) || config.port;
// Runs live on a tmux server of rails' own, never the user's: a step that stops "the" tmux server
// can then end rails' runs at worst. The default name follows the port, so a second instance gets
// a server of its own. Runs retain this name if the API restarts on another port.
const terminalSocket = config.tmuxSocket ?? `rails-${port}`;
const terminals = createTerminalHost({ file: path.join(dataDir, 'terminal-servers.json') });
// The runs' terminal records, shared by the owner's view of the terminals and the close of interactive agents.
const terminalRecords = createTerminalRecords({ store });
const workload = createSupervisedWorkload({ host: terminals, replacements: terminalRecords });
// Only for steps that were started before attempts had a supervisor.
const legacy = createLegacyWorkload();
const fsm = createFsm();
const reviews = config.plannotatorInbox ? createReviewInbox(repoRoot) : undefined;
// The owner's view of the terminals, with a record of its own. It never writes a run, and the engine never waits for it.
const terminalAccess = createTerminalAccess({ store, records: terminalRecords, host: terminals, workload, terminalSocket });
const runs = createEngine({ reviews, store, broker, harnesses, scripts, workload, terminalSocket, legacy, fsm, config, terminalOpened: (id) => terminalAccess.opened(id) });

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/api', createApi({ store, broker, runs, reviews, terminals: terminalAccess }));
// Catches errors raised before the router, e.g. malformed JSON or an oversized body.
app.use(apiErrorHandler);

/** One engine pass. It may overlap the one before, which can still wait for a broker or a terminal on behalf of one run. */
function tick(): void {
  runs.tick().catch((err) => console.error('[engine] tick failed:', err));
}

const server = app.listen(port, () => {
  console.log(`[rails] API listening on http://localhost:${port}/api, data dir ${dataDir}`);
  // Only tick once the port is ours, so a second instance cannot drive the same runs.
  tick();
  setInterval(tick, config.tickMs);
  // Each run's checks wait for each other only, so a terminal that does not answer holds up no other run and no engine pass.
  const syncTerminals = () => terminalAccess.sync().catch((err) => console.error('[terminal] sync failed:', err));
  void syncTerminals();
  setInterval(() => void syncTerminals(), TERMINAL_SYNC_MS);
  if (reviews) {
    const sync = () => runs.syncReviews().catch((err) => console.error('[plannotator] sync failed:', err));
    void sync();
    setInterval(() => void sync(), 5000);
  }
});

server.on('error', (err) => {
  console.error(`[rails] failed to start on port ${port}:`, err);
  process.exit(1);
});
