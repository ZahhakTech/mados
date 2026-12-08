// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';

const peers = new WeakMap<Request, string>();

export function peerAddress(request: Request): string | undefined {
  return peers.get(request);
}

async function body(message: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export function serve(port: number, handler: (request: Request) => Response | Promise<Response>): Promise<Server> {
  const server = createServer((message, reply) => {
    void (async () => {
      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(message.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(key, item);
          else if (value !== undefined) headers.set(key, value);
        }
        const method = message.method ?? 'GET';
        const payload = method === 'GET' || method === 'HEAD' ? undefined : await body(message);
        const request = new Request(`http://${message.headers.host ?? 'localhost'}${message.url ?? '/'}`, {
          method,
          headers,
          ...(payload === undefined ? {} : { body: new Uint8Array(payload) }),
        });
        if (message.socket.remoteAddress) peers.set(request, message.socket.remoteAddress);
        const response = await handler(request);
        reply.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        reply.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        reply.writeHead(500, { 'content-type': 'text/plain' });
        reply.end(String(error));
      }
    })();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

export function worktreePort(name: 'PORT_API' | 'PORT_FAKES', fallback: number): number {
  const fromEnv = process.env[name];
  if (fromEnv) return Number(fromEnv);
  try {
    const text = readFileSync(path.join(workspaceRoot(), '.env.worktree'), 'utf8');
    const match = new RegExp(`^${name}=(\\d+)$`, 'm').exec(text);
    if (match?.[1]) return Number(match[1]);
  } catch {
  }
  return fallback;
}
