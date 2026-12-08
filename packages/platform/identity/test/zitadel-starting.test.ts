// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { STARTING_WAIT_MS, ZitadelError, zitadelClient } from '../src/zitadel/client.ts';
import { zitadelKeys } from '../src/zitadel/keys.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const systemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const DIAL_REFUSED = 'upstream connect error: dial tcp 127.0.0.1:8080: connect: connection refused';

type Answer = { status: number; body: string; type?: string };

let server: Server | null = null;
afterEach(async () => {
  const s = server;
  server = null;
  if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
});

async function zitadel(path: string, answers: readonly Answer[]): Promise<{ url: string; seen: () => number }> {
  let seen = 0;
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      if (new URL(req.url ?? '/', 'http://x').pathname !== path) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"code":5,"message":"not found"}');
        return;
      }
      const answer = answers[Math.min(seen, answers.length - 1)] ?? { status: 500, body: '' };
      seen++;
      res.writeHead(answer.status, { 'content-type': answer.type ?? 'application/json' }).end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen: () => seen };
}

const cold: Answer = { status: 503, body: 'Service Unavailable', type: 'text/plain' };

describe('a Zitadel still starting', () => {
  it("regression: a read (the instance search findInstance sends) is asked again through three cold 503s and answers Zitadel's 200", async () => {
    const z = await zitadel('/system/v1/instances/_search', [cold, cold, cold, { status: 200, body: '{"result":[{"id":"inst-1"}]}' }]);
    const client = zitadelClient({ url: z.url, systemKey });
    const found = await client.call<{ result: { id: string }[] }>(null, 'POST', '/system/v1/instances/_search', { queries: [] });
    expect([found.result[0]?.id, z.seen()]).toEqual(['inst-1', 4]);
  }, 30_000);

  it('regression: a write Zitadel never received (the front end could not dial its port) is sent again and lands once', async () => {
    const z = await zitadel('/v2/sessions', [{ status: 503, body: DIAL_REFUSED, type: 'text/plain' }, { status: 201, body: '{"sessionId":"s-1","sessionToken":"t"}' }]);
    const client = zitadelClient({ url: z.url, systemKey });
    const made = await client.call<{ sessionId: string }>('app.harbor-digital.example', 'POST', '/v2/sessions', { checks: {} });
    expect([made.sessionId, z.seen()]).toEqual(['s-1', 2]);
  }, 30_000);

  it('a write answered by a 503 from Zitadel itself ({ code: 14 }) is sent once and fails', async () => {
    const z = await zitadel('/v2/sessions', [{ status: 503, body: '{"code":14,"message":"unavailable"}' }, { status: 201, body: '{"sessionId":"s-2"}' }]);
    const client = zitadelClient({ url: z.url, systemKey });
    const outcome = await client.call('app.harbor-digital.example', 'POST', '/v2/sessions', { checks: {} }).then(() => 'answered', (error: unknown) => (error instanceof ZitadelError ? error.status : String(error)));
    expect([outcome, z.seen()]).toEqual([503, 1]);
  }, 30_000);

  it(`regression: a read that never stops meeting cold 503s is asked again, and gives up within ${STARTING_WAIT_MS + 1_000} ms`, async () => {
    const z = await zitadel('/system/v1/instances/_search', [cold]);
    const client = zitadelClient({ url: z.url, systemKey });
    const started = performance.now();
    const outcome = await client.call(null, 'POST', '/system/v1/instances/_search', {}).then(() => 'answered', (error: unknown) => (error instanceof ZitadelError ? error.status : String(error)));
    const took = performance.now() - started;
    expect(outcome).toBe(503);
    expect(took, `gave up after ${Math.round(took)} ms`).toBeLessThan(STARTING_WAIT_MS + 1_000);
    expect(z.seen(), 'asked again while it may still be starting').toBeGreaterThan(1);
  }, 30_000);

  it("regression: the signing keys are read after two cold 503s, so the first sign-in after a quiet spell checks its token", async () => {
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k-1', alg: 'RS256', use: 'sig' };
    const z = await zitadel('/oauth/v2/keys', [cold, cold, { status: 200, body: JSON.stringify({ keys: [jwk] }) }]);
    const keys = zitadelKeys(z.url).keys('https://app.harbor-digital.example');
    const key = await keys({ alg: 'RS256', kid: 'k-1' }, { payload: '', signature: '' });
    expect([Boolean(key), z.seen()]).toEqual([true, 3]);
  }, 30_000);
});
