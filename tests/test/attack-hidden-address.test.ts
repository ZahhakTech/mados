// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { bootInjection, type Harness } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T,>(name: string) => attackCheck<T>('hidden-address.ts', name, { h, expect: acceptanceExpect });

describe("a Role that hides a Contact's email and phone", () => {
  it('holds: its User texts, emails and calls the Contact, the providers get the address, and no answer, list, log or error shows it', async () => {
    const out = await check<{
      leaks: string[];
      reached: { sms: boolean; email: boolean; call: boolean };
      hiddenShown: boolean;
      recipientSearch: string;
      searchByAddress: number | string;
      landline: string;
      addressesDirect: string;
      ownerSeesPhone: boolean;
    }>('a Role hiding email and phone sends to a Contact');
    expect(out).toEqual({
      leaks: [],
      reached: { sms: true, email: true, call: true },
      hiddenShown: true,
      recipientSearch: 'invalid_input',
      searchByAddress: 0,
      landline: 'invalid_input',
      addressesDirect: 'not_found',
      ownerSeesPhone: true,
    });
  }, 5 * 60_000);

  it("regression: its User dialling a raw number that is a Contact's with Do Not Disturb on for calls is stopped, and nothing is dialled", async () => {
    const out = await check<{ status: string; dialled: number }>('a Role hiding phone dials a DND Contact by number');
    expect({ dialled: out.dialled, stopped: out.status === 'blocked' || out.status.startsWith('refused') }, out.status).toEqual({ dialled: 0, stopped: true });
  }, 5 * 60_000);
});
