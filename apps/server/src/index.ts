import type { FastifyInstance } from 'fastify';
import { buildSideraApp } from './app.js';
import {
  createSideraComposition,
  type SideraComposition,
  type SideraServerOptions
} from './composition.js';

export type { SideraComposition, SideraServerOptions } from './composition.js';

export interface SideraListenOptions {
  readonly host?: string;
  readonly port?: number;
}

export interface SideraListenResult {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface SideraServerInstance {
  readonly app: FastifyInstance;
  readonly composition: SideraComposition;
  listen(options?: SideraListenOptions): Promise<SideraListenResult>;
  close(): Promise<void>;
}

export async function createSideraServer(
  options: SideraServerOptions
): Promise<SideraServerInstance> {
  const composition = await createSideraComposition(options);
  let app: FastifyInstance;
  try {
    const built = await buildSideraApp({
      composition,
      ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {})
    });
    app = built.app;
  } catch (err) {
    await composition.dispose();
    throw err;
  }

  let closed = false;

  return {
    app,
    composition,

    async listen(listenOptions: SideraListenOptions = {}): Promise<SideraListenResult> {
      const host = listenOptions.host ?? '127.0.0.1';
      const port = listenOptions.port ?? 4520;
      await app.listen({ host, port });
      const address = app.server.address();
      const actualPort =
        typeof address === 'object' && address !== null ? address.port : port;
      const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      return {
        host,
        port: actualPort,
        url: `http://${urlHost}:${actualPort}`
      };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await composition.dispose();
      } finally {
        try {
          await app.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
    }
  };
}
