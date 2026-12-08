// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const HIDDEN = ['email', 'phone', 'dateOfBirth'] as const;
const KEYS = ['email', 'emails', 'phone', 'phones', 'dateOfBirth'];
const rest = (who: string) => h.as(who, { subAccount: 'Acme' }).driver('rest');
const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const data = <T,>(o: Outcome, what: string): T => {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
};
const leaks = (answer: unknown, values: readonly string[], hidden: readonly string[] = KEYS) => {
  const text = JSON.stringify(answer);
  const keys = answer !== null && typeof answer === 'object' ? hidden.filter((k) => k in (answer as Record<string, unknown>)) : [];
  return { keys, values: values.filter((v) => text.includes(v)) };
};

describe("a Role that hides a Contact's email, phone and date of birth", () => {
  it('regression: get, list and an update\'s answer show none of them, an export of those columns and an update naming them are refused', async () => {
    const stamp = randomUUID().slice(0, 8);
    const email = `hidden-${stamp}@private.example`;
    const phone = `+1415555${String(Math.floor(Math.random() * 9000) + 1000)}`;
    const dob = '1980-04-17';
    const c = data<{ id: string; version: number }>(await rest('Acme Admin').call('contacts.create', { firstName: `Hidden ${stamp}`, email, phone, dateOfBirth: dob }), 'the Admin adds the Contact');
    const values = [email, phone.slice(2), dob];
    const seen = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS }, hiddenFields: HIDDEN }, async () => {
      const kim = rest('Kim');
      const got = data<Record<string, unknown>>(await kim.call('contacts.get', { id: c.id }), 'Kim reads the Contact');
      const listed = data<{ contacts: Record<string, unknown>[] }>(await kim.call('contacts.list', { filter: { field: 'firstName', op: 'is', value: `Hidden ${stamp}` } }), 'Kim lists it').contacts.find((x) => x['id'] === c.id);
      const updated = data<Record<string, unknown>>(await kim.call('contacts.update', { id: c.id, city: 'Lyon' }), "Kim changes the Contact's city");
      const exported = await kim.call('contacts.export.start', { selection: { ids: [c.id] }, columns: ['firstName', 'email'] });
      const writes = await kim.call('contacts.update', { id: c.id, email: `changed-${stamp}@private.example` });
      return { get: leaks(got, values), list: leaks(listed ?? null, values), update: leaks(updated, values), export: code(exported), writeEmail: code(writes) };
    });
    const none = { keys: [], values: [] };
    expect(seen).toEqual({ get: none, list: none, update: none, export: 'invalid_input', writeEmail: 'invalid_input' });
  });
});

describe('a replayed Contact write', () => {
  it('regression: answers as missing once the Contact left the caller\'s sight, and leaves out a field their Role hides since', async () => {
    const stamp = randomUUID().slice(0, 8);
    const email = `replayed-${stamp}@private.example`;
    const kimId = h.world.user('Kim').id;
    const c = data<{ id: string }>(await rest('Acme Admin').call('contacts.create', { firstName: `Replayed ${stamp}`, email, ownerId: kimId }), 'the Admin adds a Contact Kim owns');
    const kim = rest('Kim');
    const first = `replay-${stamp}-a`;
    const second = `replay-${stamp}-b`;
    data(await kim.call('contacts.update', { id: c.id, city: 'Lyon' }, { operationId: first }), 'Kim changes the city');
    data(await kim.call('contacts.update', { id: c.id, city: 'Nice' }, { operationId: second }), 'and again');
    const hidden = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS }, hiddenFields: ['email'] }, async () => {
      const replay = await kim.call('contacts.update', { id: c.id, city: 'Lyon' }, { operationId: first });
      return replay.ok ? leaks(replay.data, [email], ['email', 'emails']) : code(replay);
    });
    data(await rest('Acme Admin').call('records.owner.set', { recordId: c.id, ownerId: null }), 'the Admin takes the Contact off Kim');
    const unseen = await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS }, onlyAssigned: true }, async () => code(await kim.call('contacts.update', { id: c.id, city: 'Nice' }, { operationId: second })));
    expect({ hidden, unseen }).toEqual({ hidden: { keys: [], values: [] }, unseen: 'not_found' });
  });
});
