// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { email, importCsv, ok, rest } from './attack-contacts.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 600_000);
afterAll(async () => {
  await h?.close();
});

it('regression: one new email twice in a file, in other capitals, makes one Contact that the second row updates', async () => {
  const address = email('twice');
  const job = await importCsv(rest(h), `firstName,email,city\nAva,${address},Rome\nDee,${address.toUpperCase()},Oslo\n`, { firstName: 'firstName', email: 'email', city: 'city' }, 'add-update');
  const found = ok<{ contacts: { id: string }[] }>(await rest(h).call('contacts.list', { filter: { field: 'email', op: 'is', value: address } }), 'listing Contacts with that email');
  expect({ added: job.added, updated: job.updated, contacts: found.contacts.length }, JSON.stringify(job)).toEqual({ added: 1, updated: 1, contacts: 1 });
}, 3 * 60_000);
