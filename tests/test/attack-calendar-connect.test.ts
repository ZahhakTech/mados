// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';

const PROVIDER = 'fake-calendar';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const as = (who: string, subAccount: string): Driver => h.as(who, { subAccount }).driver('rest');

async function approval(d: Driver): Promise<{ code: string; state: string }> {
  const asked = await d.call('calendars.connections.approval', { provider: PROVIDER, kind: 'calendar' });
  if (!asked.ok) throw new Error(`opening the approval screen: ${JSON.stringify(asked.error)}`);
  const { url, state } = asked.data as { url: string; state: string };
  return { code: new URL(url).searchParams.get('code') ?? '', state };
}

const codeFor = (who: string): string => h.fakes.calendar.signIn(h.world.user(who).id).code;

const answer = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code} on ${(o.error.fields ?? []).map((f) => f.path).join(', ')}`);

async function connected(d: Driver): Promise<number> {
  const listed = await d.call('calendars.connections.list', {});
  if (!listed.ok) throw new Error(`listing connections: ${JSON.stringify(listed.error)}`);
  return (listed.data as { connections: unknown[] }).connections.length;
}

describe("a calendar connection's approval state", () => {
  it('regression: a code with no state is refused on "state", and nothing is connected', async () => {
    const sam = as('Sam', 'Acme');
    const before = await connected(sam);
    const out = await sam.call('calendars.connections.connect', { provider: PROVIDER, kind: 'calendar', code: codeFor('Sam') });
    expect({ answer: answer(out), connected: await connected(sam) }).toEqual({ answer: 'invalid_input on state', connected: before });
  });

  it('regression: a state made in another Sub-account is refused on "state", and nothing is connected there', async () => {
    const { state } = await approval(as('Owner of Harbor', 'Birch'));
    const owner = as('Owner of Harbor', 'Acme');
    const before = await connected(owner);
    const out = await owner.call('calendars.connections.connect', { provider: PROVIDER, kind: 'calendar', code: codeFor('Owner of Harbor'), state });
    expect({ answer: answer(out), connected: await connected(owner) }).toEqual({ answer: 'invalid_input on state', connected: before });
  });

  it('regression: a state made for another User is refused on "state", and nothing is connected', async () => {
    const { state } = await approval(as('Kim', 'Acme'));
    const sam = as('Sam', 'Acme');
    const before = await connected(sam);
    const out = await sam.call('calendars.connections.connect', { provider: PROVIDER, kind: 'calendar', code: codeFor('Sam'), state });
    expect({ answer: answer(out), connected: await connected(sam) }).toEqual({ answer: 'invalid_input on state', connected: before });
  });

  it("regression: the caller's own state with the code its screen handed back connects", async () => {
    const sam = as('Sam', 'Acme');
    const before = await connected(sam);
    const { code, state } = await approval(sam);
    const out = await sam.call('calendars.connections.connect', { provider: PROVIDER, kind: 'calendar', code, state });
    expect({ answer: answer(out), connected: await connected(sam) }).toEqual({ answer: 'ok', connected: before + 1 });
    if (out.ok) await sam.call('calendars.connections.disconnect', { id: (out.data as { id: string }).id });
  });
});
