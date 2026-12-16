import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `npm run dev:web` runs from the repo root, so the root is set explicitly to this directory.
const webDir = fileURLToPath(new URL('.', import.meta.url));
const repoDir = fileURLToPath(new URL('..', import.meta.url));

// WEB_PORT, API_PORT and BROKER_PORT let a second checkout run beside the main one.
const webPort = Number(process.env.WEB_PORT) || 5173;
const apiPort = Number(process.env.API_PORT) || 3001;
// The broker (broker/index.ts) binds 127.0.0.1 only; the web reads it through this proxy.
const brokerPort = Number(process.env.BROKER_PORT) || 3002;
// The Jira dashboard (jira/) is a separate app. It binds 127.0.0.1 only, and `localhost` can resolve
// to ::1 here, so the proxy names the IPv4 address. Rails runs the same when it is not started.
const jiraPort = Number(process.env.JIRA_PORT) || 3101;

export default defineConfig({
  root: webDir,
  plugins: [react()],
  server: {
    port: webPort,
    proxy: {
      '/api': `http://localhost:${apiPort}`,
      '/broker': `http://localhost:${brokerPort}`,
      '/jira': `http://127.0.0.1:${jiraPort}`,
    },
    // The web app imports ../shared, which lives outside the Vite root.
    fs: { allow: [repoDir] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
