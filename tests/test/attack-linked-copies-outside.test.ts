// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { userId } from './attack-calendars.ts';
import { ok, OWNER, rest } from './attack-account.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 120_000);
afterAll(async () => { await h?.close(); });

it('regression: a connection is written in the call\'s own transaction after the provider answers, while another holds the client its first transaction gave back', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const { url } = ok<{ url: string }>(await owner.call('calendars.connections.approval', { provider: 'google', kind: 'calendar' }), 'open the approval');
  const { code, state } = await h.fakes.calendarApis.google.approve(url, userId(h, OWNER));
  const errorsBefore = h.unexpectedErrors.length;
  h.fakes.calendarApis.network.slow('oauth2.googleapis.com', 600);
  const connecting = owner.call('calendars.connections.connect', { provider: 'google', kind: 'calendar', code, state });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const taken = await h.pools.app.connect();
  const outcome = await connecting.finally(() => taken.release());
  h.fakes.calendarApis.network.slow('oauth2.googleapis.com', 0);
  expect(h.unexpectedErrors.slice(errorsBefore).map((e) => `${e.tool}: ${e.error instanceof Error ? e.error.message : String(e.error)}`)).toEqual([]);
  const made = ok<{ id: string; provider: string; status: string }>(outcome, 'connect the calendar');
  const { connections } = ok<{ connections: { id: string; provider: string; status: string }[] }>(await owner.call('calendars.connections.list', {}), 'list connections');
  expect(connections.filter((c) => c.provider === 'google').map((c) => ({ id: c.id, status: c.status }))).toEqual([{ id: made.id, status: 'connected' }]);
});
