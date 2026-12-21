// The tab, served by Vite in middleware mode on the same listener as the API (design D1). Hot reload is
// off: a reload triggered by a lost socket would discard a staged draft.

import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export interface Ui {
  middleware: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
  close(): Promise<void>;
}

export async function createUi(): Promise<Ui> {
  const vite = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, 'vite.config.ts'),
    // Inside the package's own ignored folder, so a start never writes into an ancestor node_modules.
    cacheDir: path.join(ROOT, 'node_modules', '.vite'),
    appType: 'spa',
    clearScreen: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  return { middleware: vite.middlewares, close: () => vite.close() };
}
