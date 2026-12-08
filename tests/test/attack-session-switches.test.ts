// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';

const OWNER = 'Owner of Harbor';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);

describe("a User's own session in a client whose Contacts are switched off", () => {
  it('regression: session.get answers in a client whose Contacts module is switched off, while the Contacts reads there are refused', async () => {
    const account = h.as(OWNER, { subAccount: null }).driver('rest');
    const acme = h.world.subAccount('Acme').id;
    const switched = await account.call('clients.features.set', { target: { subAccountId: acme }, features: { contacts: false } });
    expect(switched.ok, `switching Contacts off in Acme: ${said(switched)}`).toBe(true);
    try {
      const sam = h.as('Sam', { subAccount: 'Acme' }).driver('rest');
      const listed = await sam.call('contacts.list', {});
      expect(listed.ok ? 'ok' : listed.error.code, `guard: contacts.list in Acme with Contacts off: ${said(listed)}`).toBe('forbidden');
      const session = await sam.call('session.get', {});
      expect(said(session), "Sam's own session in Acme").toBe('ok');
    } finally {
      await account.call('clients.features.set', { target: { subAccountId: acme }, features: { contacts: true } });
    }
  });
});
