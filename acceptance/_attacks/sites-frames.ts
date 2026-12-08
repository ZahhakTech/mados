// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { browse, startServer } from './web-root.ts';

function ancestors(headers: Record<string, string>): string[] | null {
  const policy = headers['content-security-policy'] ?? '';
  const directive = policy.split(';').map((d) => d.trim()).find((d) => d.startsWith('frame-ancestors'));
  return directive === undefined ? null : directive.split(/\s+/).slice(1);
}

function frameRefused(headers: Record<string, string>): boolean {
  const xfo = (headers['x-frame-options'] ?? '').toUpperCase();
  const sources = ancestors(headers);
  return xfo === 'DENY' || xfo === 'SAMEORIGIN' || (sources !== null && sources.every((s) => s === "'self'" || s === "'none'"));
}

const checks: AttackChecks = {
  'only booking pages may be framed by other sites': async ({ h, expect, given }) => {
    const booking = new URL(given?.['booking'] ?? '');
    const sub = given?.['subAccountId'] ?? '';
    const host = booking.host;
    const webRoot = mkdtempSync(path.join(tmpdir(), 'mados-frames-root-'));
    mkdirSync(path.join(webRoot, 'assets'));
    writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><html><head><title>frames</title></head><body><div id="root">mados-frames-index</div></body></html>');
    writeFileSync(path.join(webRoot, 'assets', 'app.js'), "console.log('frames');");
    const server = await startServer(h, webRoot);
    try {
      const framed = await browse(server.port, booking.href);
      expect.ok(framed.status === 200 && framed.body.includes('mados-frames-index'), `the booking page is the web app's page (${framed.status}: ${framed.body.slice(0, 200)})`);
      const sources = ancestors(framed.headers) ?? [];
      expect.ok(sources.includes('https:') && framed.headers['x-frame-options'] === undefined, `the booking page may be framed by any https page (${JSON.stringify(framed.headers)})`);
      const policy = framed.headers['content-security-policy'] ?? '';
      expect.ok(policy.includes("script-src 'self'") && policy.includes("object-src 'none'"), `the booking page keeps the web app's own script rules (${policy})`);

      const app = [
        '/',
        '/sign-in',
        '/sign-in/external',
        '/contacts',
        `/s/${sub}`,
        `/s/${sub}/settings`,
        `/s/${sub}/calendars`,
        '/bookings',
        '/booking/x',
        '/book-now',
        '/bookx/c-abc',
        `/checkouts/${crypto.randomUUID()}`,
        '/invoices/abcdefabcdefabcdef',
        '/portal/x',
        '/book/../contacts',
        '/book/%2e%2e/contacts',
      ];
      const framable: string[] = [];
      for (const address of app) {
        const got = await browse(server.port, `https://${host}${address}`);
        if (!got.type.startsWith('text/html')) continue;
        if (!frameRefused(got.headers)) framable.push(`${address} (${got.status}, frame-ancestors ${JSON.stringify(ancestors(got.headers))}, x-frame-options ${got.headers['x-frame-options'] ?? 'none'})`);
      }
      expect.equal(framable, [], 'no other page of the Brand host may be framed by another site');
    } finally {
      server.child.kill('SIGTERM');
      rmSync(webRoot, { recursive: true, force: true });
    }
  },
};

export default checks;
