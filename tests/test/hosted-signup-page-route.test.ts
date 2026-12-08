// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFile } from 'node:fs/promises';
import { get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const web = resolve(root, 'apps/web');
const database = new pg.Pool();
let server: Server;
let origin: string;
let document: string;

beforeAll(async () => {
  document = await readFile(resolve(web, 'index.html'), 'utf8');
  const { startHttp } = (await import(resolve(root, 'apps/api/src/http.ts'))) as { startHttp: (options: Record<string, unknown>) => Promise<Server> };
  server = await startHttp({
    port: 0,
    role: 'api',
    version: 'test',
    database,
    webRoot: web,
    fetch: (request: Request) => Promise.resolve(Response.json({ error: { code: 'unknown_tool', path: new URL(request.url).pathname } }, { status: 404 })),
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  await database.end();
});

it.each(['/sign-up', '/sign-up/', '/sign-up?plan=studio'])('serves the signup document at %s for a default GET', async (path) => {
  const response = await fetch(origin + path);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/html/);
  expect(await response.text()).toBe(document);
});

it('serves the sign-up page when a link opener sends no Accept header at all', async () => {
  const response = await new Promise<{ status: number | undefined; type: string | undefined; varies: string | undefined }>((done, fail) => {
    get(origin + '/sign-up', (reply) => {
      reply.resume();
      done({ status: reply.statusCode, type: reply.headers['content-type'], varies: reply.headers.vary });
    }).on('error', fail);
  });
  expect(response.status).toBe(200);
  expect(response.type).toMatch(/^text\/html/);
  expect(response.varies?.toLowerCase().split(/, */)).toContain('accept');
});

it.each([
  ['/api/sign-up', '*/*', '/sign-up'],
  ['/api/sign-up', 'text/html', '/sign-up'],
  ['/sign-up', 'application/json', '/sign-up'],
  ['/unknown-tool', '*/*', '/unknown-tool'],
])('keeps %s with Accept %s on the API', async (path, accept, handlerPath) => {
  const response = await fetch(origin + path, { headers: { accept } });
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toMatch(/^application\/json/);
  expect(await response.json()).toEqual({ error: { code: 'unknown_tool', path: handlerPath } });
});
