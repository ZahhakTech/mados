// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdtempSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');
let server: Server;
let port = 0;

beforeAll(async () => {
  const web = mkdtempSync(join(tmpdir(), 'mados-web-'));
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>app</title>');
  const { startHttp } = (await import(join(ROOT, 'apps/api/src/http.ts'))) as { startHttp: (options: Record<string, unknown>) => Promise<Server> };
  server = await startHttp({
    port: 0,
    role: 'api',
    version: 'test',
    fetch: () => Promise.resolve(new Response('not found', { status: 404 })),
    webRoot: web,
    database: { query: () => Promise.resolve({ rows: [] }) },
  });
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((done) => server?.close(done));
});

function framedBy(path: string): Promise<{ status: number; ancestors: string }> {
  return new Promise((done, fail) => {
    const asked = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { host: 'app.harbor.example', accept: 'text/html' } }, (response) => {
      response.resume();
      const csp = String(response.headers['content-security-policy'] ?? '');
      done({ status: response.statusCode ?? 0, ancestors: /frame-ancestors ([^;]*)/.exec(csp)?.[1]?.trim() ?? '(none)' });
    });
    asked.on('error', fail);
    asked.end();
  });
}

describe('framing the web app', () => {
  it('lets any https page frame a booking page, and no other page of the app, however its path is written', async () => {
    const booking = ['/book', '/book/new-patient-exam', '/book/new-patient-exam/2026-11-16'];
    const others = ['/', '/settings', '/contacts', '/bookings', '/booking', '/book-keeping', '/bookx/new-patient-exam', '/book/../settings', '/book/%2e%2e/settings', '/book/..%2f..%2fsettings/../../settings', '/BOOK/x'];
    const seen: Record<string, string> = {};
    for (const path of [...booking, ...others]) {
      const page = await framedBy(path);
      seen[path] = `${page.status} ${page.ancestors}`;
    }
    expect(seen).toEqual({
      ...Object.fromEntries(booking.map((path) => [path, '200 https: http://localhost:* http://*.localhost:*'])),
      ...Object.fromEntries(others.map((path) => [path, "200 'self'"])),
    });
  });
});
