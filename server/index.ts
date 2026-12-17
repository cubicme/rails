// Composition root: config -> modules -> HTTP server + engine tick loop.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { apiErrorHandler, createApi } from './api';
import { createBrokerClient } from './brokerClient';
import { loadConfig } from './config';
import { createEngine } from './engine';
import { createExecutor } from './executor';
import { createFsm } from './fsm';
import { createHarnessAdapters, createScriptRunner } from './harness/index';
import { createReviewInbox } from './plannotator';
import { createStore } from './store';
import { createTerminalHost } from './terminal/host';
import { createSupervisedWorkload } from './workload/supervised';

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
const workload = createSupervisedWorkload({ host: terminals });
// Only for steps that were started before attempts had a supervisor.
const executor = createExecutor({ socketName: terminalSocket });
const fsm = createFsm();
const reviews = config.plannotatorInbox ? createReviewInbox(repoRoot) : undefined;
const runs = createEngine({ reviews, store, broker, harnesses, scripts, workload, terminalSocket, executor, fsm, config });

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/api', createApi({ store, broker, runs, reviews }));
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
