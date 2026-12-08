// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterEach, expect, it, vi } from 'vitest';

const firstSession = { token: 'old', host: 'brand.example', userId: 'sample-a', userName: 'A', subAccounts: [], via: 'oidc' };
type Session = typeof firstSession;
type Client = { callNamed(name: string, input: object): Promise<unknown> };
const { createToolClient } = await import(new URL('../../apps/web/src/api/tools.ts', import.meta.url).href) as {
  createToolClient: (options: { baseUrl: string; subAccountId: null; session(): Session | null; renew(): Promise<Session | null> }) => Client;
};
afterEach(() => vi.unstubAllGlobals());

function setup(delayedRenewal?: () => Promise<Session | null>) {
  let session: Session | null = firstSession;
  const held: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
  const requests: { path: string; method: string; token: string | null }[] = [];
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    const token = new Headers(options.headers).get('authorization');
    const path = new URL(url).pathname;
    requests.push({ path, method: options.method ?? 'GET', token });
    if (token !== 'Bearer old') return Promise.resolve(Response.json({ data: path }));
    const waiting = Promise.withResolvers<Response>();
    held.push(waiting);
    return waiting.promise;
  });
  const renew = vi.fn(() => {
    if (delayedRenewal) return delayedRenewal();
    if (session) session = { ...session, token: 'renewed' };
    return Promise.resolve(session);
  });
  const client = createToolClient({ baseUrl: 'https://brand.example/api', subAccountId: null, session: () => session, renew });
  const refuse = (index: number) => {
    const request = held[index];
    if (!request) throw new Error('Expected a pending request using the old session');
    request.resolve(Response.json({ error: { code: 'unauthenticated', message: 'Expired token' } }, {
      status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
    }));
  };
  return { client, renew, requests, refuse, changeSession: (next: Session | null) => { session = next; } };
}

it('regression: two pending reads both recover with one renewal when the second refusal arrives late', async () => {
  const { client, renew, requests, refuse } = setup();
  const first = client.callNamed('contacts.list', {});
  const second = client.callNamed('tasks.list', {});
  expect(requests.map((r) => r.token)).toEqual(['Bearer old', 'Bearer old']);
  refuse(0);
  await expect(first).resolves.toBe('/api/contacts/list');
  refuse(1);
  await expect(second).resolves.toBe('/api/tasks/list');
  expect(renew).toHaveBeenCalledTimes(1);
  expect(requests.slice(2)).toEqual([
    { path: '/api/contacts/list', method: 'GET', token: 'Bearer renewed' },
    { path: '/api/tasks/list', method: 'GET', token: 'Bearer renewed' },
  ]);
});

it.each([
  ['signed out', null],
  ['signed in as another user', { ...firstSession, token: 'next-user', userId: 'sample-b' }],
] as const)('regression: a late credential refusal after the user has %s cannot replay a write', async (_transition, next) => {
  const { client, renew, requests, refuse, changeSession } = setup();
  const write = client.callNamed('contacts.update', { id: 'fixture', firstName: 'Draft' });
  changeSession(next);
  refuse(0);
  await expect(write).rejects.toMatchObject({ code: 'unauthenticated' });
  expect(renew).not.toHaveBeenCalled();
  expect(requests).toEqual([{ path: '/api/contacts/update', method: 'POST', token: 'Bearer old' }]);
});

it.each([
  ['sign-out', null],
  ['a different sign-in', { ...firstSession, token: 'next-user', userId: 'sample-b' }],
] as const)('regression: a pending write cannot replay if %s occurs while renewal is in progress', async (_transition, next) => {
  const started = Promise.withResolvers<void>();
  const renewal = Promise.withResolvers<Session>();
  const { client, requests, refuse, changeSession } = setup(() => {
    started.resolve();
    return renewal.promise;
  });
  const write = client.callNamed('contacts.update', { id: 'fixture', firstName: 'Draft' });
  refuse(0);
  await started.promise;
  changeSession(next);
  renewal.resolve(next ?? { ...firstSession, token: 'old-user-renewed' });
  await expect(write).rejects.toMatchObject({ code: 'unauthenticated' });
  expect(requests).toEqual([{ path: '/api/contacts/update', method: 'POST', token: 'Bearer old' }]);
});
