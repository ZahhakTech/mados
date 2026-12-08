// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import http from 'node:http';

const n = (key: string, fallback: number) => Number(process.env[key] ?? fallback);
const SLOW_RATE = n('SLOW_RATE', 0);
const SLOW_MS = n('SLOW_MS', 4_000);
const ERR_RATE = n('ERR_RATE', 0);
const REJECT_RATE = n('REJECT_RATE', 0);
const DROP_RATE = n('DROP_RATE', 0);

const received = new Map<string, number[]>();
let total = 0;

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://provider');
  if (req.method === 'POST' && url.pathname === '/send') {
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      const { ref } = JSON.parse(body) as { ref: string };
      if (Math.random() < DROP_RATE) {
        req.socket.destroy();
        return;
      }
      const r = Math.random();
      if (r < REJECT_RATE) {
        res.writeHead(400).end('{"error":"invalid number"}');
        return;
      }
      received.set(ref, [...(received.get(ref) ?? []), Date.now()]);
      total++;
      if (r < REJECT_RATE + ERR_RATE) {
        res.writeHead(500).end('{"error":"internal"}');
        return;
      }
      const delay = r < REJECT_RATE + ERR_RATE + SLOW_RATE ? SLOW_MS : 5 + Math.random() * 20;
      setTimeout(() => {
        if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(`{"id":"m${total}"}`);
      }, delay);
    });
    return;
  }
  if (url.pathname === '/lookup') {
    const ref = url.searchParams.get('ref') ?? '';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ found: received.has(ref) }));
    return;
  }
  if (url.pathname === '/dump') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Object.fromEntries(received)));
    return;
  }
  if (url.pathname === '/reset' && req.method === 'POST') {
    received.clear();
    res.writeHead(204).end();
    return;
  }
  res.writeHead(404).end();
});
server.keepAliveTimeout = 600_000;
server.headersTimeout = 610_000;
server.requestTimeout = 0;
server.listen(n('PORT', 8080), '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ provider: 'listening' })}\n`));
