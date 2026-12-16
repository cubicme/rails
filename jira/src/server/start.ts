// Listen on loopback and attach the app. The port is read after listening, so a port of 0 (a test) gives
// the app the real port its Host and Origin guards compare against.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type AppParts } from './app';

export interface Dashboard {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

export interface StartParts extends AppParts {
  /** Answers a request that is not for the API (the Vite middleware). Absent: such a request is a 404. */
  ui?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
}

export async function startDashboard(parts: StartParts): Promise<Dashboard> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(parts.config.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const { ui } = parts;
  const app = createApp({ ...parts, config: { ...parts.config, port } });
  server.on('request', (req, res) => app(req, res, ui && (() => ui(req, res))));
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
