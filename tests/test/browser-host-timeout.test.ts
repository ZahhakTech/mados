// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { errors, type BrowserContext, type Route } from '@playwright/test';
import { expect, it, vi } from 'vitest';
import { serveHost } from '../src/browser.ts';

async function hostHandler() {
  const register = vi.fn<BrowserContext['route']>();
  await serveHost({ route: register } as unknown as BrowserContext, 'clinic.example', 'http://127.0.0.1:3000');
  const handler = register.mock.calls[0]![1];
  return async (route: Route): Promise<void> => { await handler(route, route.request()); };
}

function request(method: string, path: string, state: 'open' | 'closed' | 'detached') {
  const url = 'https://clinic.example' + path + '?ticket=private-query';
  const fetch = vi.fn().mockRejectedValue(new errors.TimeoutError(
    'route.fetch: Timeout 30000ms exceeded.\nCall log:\n' + method + ' ' + url + '\nx-fixture: private-header',
  ));
  const abort = vi.fn();
  const fulfill = vi.fn();
  const route = {
    request: () => ({
      url: () => url,
      method: () => method,
      headers: () => ({ 'x-fixture': 'private-header' }),
      frame: () => ({ isDetached: () => state === 'detached', page: () => ({ isClosed: () => state === 'closed' }) }),
    }),
    fetch, abort, fulfill,
  };
  return { route: route as unknown as Route, fetch, abort, fulfill };
}

it('finishes an abandoned read and reports a live read or an abandoned write without request values', async () => {
  const handle = await hostHandler();
  for (const [method, state] of [['GET', 'closed'], ['HEAD', 'detached']] as const) {
    const abandoned = request(method, '/dismissed', state);
    await handle(abandoned.route);
    expect(abandoned.fetch).toHaveBeenCalledTimes(1);
    expect(abandoned.abort).not.toHaveBeenCalled();
  }
  for (const [method, path, state] of [['GET', '/live-get', 'open'], ['POST', '/closed-post', 'closed']] as const) {
    const stalled = request(method, path, state);
    const error: unknown = await Promise.resolve(handle(stalled.route)).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(errors.TimeoutError);
    if (!(error instanceof Error)) throw new Error('Expected the Playwright timeout');
    expect(error.message).toBe(`${method} ${path}: route.fetch: Timeout 30000ms exceeded.`);
    expect([error.stack, error.message, error.cause, JSON.stringify(error)].join(' ')).not.toMatch(/private-query|private-header/);
    expect(stalled.fetch).toHaveBeenCalledTimes(1);
    if (state === 'open') expect(stalled.abort).toHaveBeenCalledWith('timedout');
    else expect(stalled.abort).not.toHaveBeenCalled();
  }
  const next = request('GET', '/alive', 'open');
  const success = { status: () => 200 };
  next.fetch.mockResolvedValueOnce(success);
  await handle(next.route);
  expect(next.fulfill).toHaveBeenCalledWith({ response: success });
});
