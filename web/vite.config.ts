import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `npm run dev:web` runs from the repo root, so the root is set explicitly to this directory.
const webDir = fileURLToPath(new URL('.', import.meta.url));
const repoDir = fileURLToPath(new URL('..', import.meta.url));

// WEB_PORT and API_PORT let a second checkout run beside the main one.
const webPort = Number(process.env.WEB_PORT) || 5173;
const apiPort = Number(process.env.API_PORT) || 3001;

export default defineConfig({
  root: webDir,
  plugins: [react()],
  server: {
    port: webPort,
    proxy: {
      '/api': `http://localhost:${apiPort}`,
    },
    // The web app imports ../shared, which lives outside the Vite root.
    fs: { allow: [repoDir] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
