// Composition root: config -> modules -> HTTP server + engine tick loop.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { createCatalog } from './agents/catalog';
import { createAgentRegistry, createScriptRunner } from './agents/index';
import { createAllocator } from './allocator';
import { apiErrorHandler, createApi } from './api';
import { loadConfig } from './config';
import { createEngine } from './engine';
import { createExecutor } from './executor';
import { createFsm } from './fsm';
import { createStore } from './store';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = loadConfig(path.join(repoRoot, 'config.json'));
const dataDir = path.join(repoRoot, 'data');

const store = createStore(dataDir);
const allocator = createAllocator(config, dataDir);
// One catalog for both sides: the API validates workflows against it, the engine resolves step settings.
const catalog = createCatalog(config);
const agents = createAgentRegistry(config);
const scripts = createScriptRunner();
const executor = createExecutor();
const fsm = createFsm();
const runs = createEngine({ store, allocator, catalog, agents, scripts, executor, fsm, config });

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/api', createApi({ store, allocator, catalog, runs }));
// Catches errors raised before the router, e.g. malformed JSON or an oversized body.
app.use(apiErrorHandler);

let ticking = false;

/** One engine pass. Skipped while the previous pass is still running. */
async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await runs.tick();
  } catch (err) {
    console.error('[engine] tick failed:', err);
  } finally {
    ticking = false;
  }
}

/** PORT in the environment overrides config.json, so a second checkout can run beside the main one. */
const port = Number(process.env.PORT) || config.port;

const server = app.listen(port, () => {
  console.log(`[rails] API listening on http://localhost:${port}/api, data dir ${dataDir}`);
  // Only tick once the port is ours, so a second instance cannot drive the same runs.
  void tick();
  setInterval(() => void tick(), config.tickMs);
});

server.on('error', (err) => {
  console.error(`[rails] failed to start on port ${port}:`, err);
  process.exit(1);
});
