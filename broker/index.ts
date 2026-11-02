// Composition root of the broker: broker.json -> usage sources, assignment store, service -> HTTP.
// The server binds 127.0.0.1 only and has no CORS: its clients are on this machine (rails, and the
// web UI through the Vite proxy at /broker). Nothing here logs a credential or a usage body.

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createBroker } from './application/broker';
import type { Clock, UsageSource } from './application/ports';
import { loadBrokerConfig } from './config';
import { createAssignmentStore } from './infra/assignments';
import { brokerErrorHandler, createBrokerRouter } from './infra/http';
import { createUsageReader } from './infra/usage/cache';
import { createClaudeOauthUsage } from './infra/usage/claudeOauth';
import { createCodexUsage } from './infra/usage/codex';
import { createKeychain } from './infra/usage/keychain';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = loadBrokerConfig(path.join(repoRoot, 'broker.json'));
const clock: Clock = { now: () => new Date() };

// One usage source per account, in the config's order. Every Claude login shares one keychain.
const keychain = createKeychain();
const sources: Record<string, UsageSource> = {};
for (const account of config.accounts) {
  const usage = account.usage;
  sources[account.id] =
    usage.kind === 'claude-oauth'
      ? createClaudeOauthUsage({ keychain, ...(usage.configDir !== undefined ? { configDir: usage.configDir } : {}) })
      : createCodexUsage(usage.authFile !== undefined ? { authFile: usage.authFile } : {});
}

const broker = createBroker({
  config,
  usage: createUsageReader(sources, { ttlMs: config.usageTtlMs, timeoutMs: config.usageTimeoutMs, clock }),
  assignments: createAssignmentStore(path.join(config.dataDir, 'broker.sqlite')),
  clock,
  ids: { next: () => randomUUID() },
});

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use('/broker', createBrokerRouter(broker));
// Catches errors raised before the router, e.g. malformed JSON or an oversized body.
app.use(brokerErrorHandler);

/** BROKER_PORT in the environment overrides broker.json, so a second checkout can run beside the main one. */
const port = Number(process.env.BROKER_PORT) || config.port;

const server = app.listen(port, '127.0.0.1', () => {
  console.log(`[broker] listening on http://127.0.0.1:${port}/broker, data ${config.dataDir}`);
});

server.on('error', (err) => {
  console.error(`[broker] failed to start on port ${port}:`, err);
  process.exit(1);
});
