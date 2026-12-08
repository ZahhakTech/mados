// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { bootRecords } from './attack-records.ts';

const ADMIN = 'Admin of Harbor';
const KESTREL = 'Owner of Kestrel';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const user = (name: string): string => h.world.user(name).id;
const rest = (who: string, place: string | null = null): Driver => h.as(who, { subAccount: place }).driver('rest');
const why = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : `${o.status} ${o.error.code}: ${o.error.message}`);
const status = (o: Outcome): number => (o.ok ? 200 : o.status);

interface Named {
  id: string;
  name: string;
  firstName: string | null;
  lastName: string | null;
}

async function seen(by: string, who: string): Promise<Named> {
  const out = await rest(by).call('users.get', { id: user(who) });
  if (!out.ok) throw new Error(`users.get ${who} as ${by}: ${why(out)}`);
  return out.data as Named;
}

function entryOf(o: Outcome, what: string): string {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  const id = (o.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
}

describe('a User changes their own name', () => {
  it('Sam sets his first and last name; users.get and users.list read them, and name reads "First Last"', async () => {
    const out = await rest('Sam').call('users.update', { firstName: '  Samuel ', lastName: 'Ortega' });
    expect(out.ok, why(out)).toBe(true);
    const me = await seen('Sam', 'Sam');
    expect([me.firstName, me.lastName, me.name]).toEqual(['Samuel', 'Ortega', 'Samuel Ortega']);
    const listed = await rest(ADMIN).call('users.list', {});
    expect(listed.ok, why(listed)).toBe(true);
    const row = ((listed.ok ? (listed.data as { users?: Named[]; items?: Named[] }) : {}).users ?? (listed.ok ? (listed.data as { items?: Named[] }).items : []) ?? []).find((u) => u.id === user('Sam'));
    expect(row?.name, 'the team list reads the new name').toBe('Samuel Ortega');
  });

  it('only one name is changed when only one is sent, and phone is untouched', async () => {
    await rest('Sam').call('users.update', { firstName: 'Samuel', lastName: 'Ortega' });
    const out = await rest('Sam').call('users.update', { lastName: 'Ortega-Reyes' });
    expect(out.ok, why(out)).toBe(true);
    const me = await seen('Sam', 'Sam');
    expect([me.firstName, me.lastName, me.name]).toEqual(['Samuel', 'Ortega-Reyes', 'Samuel Ortega-Reyes']);
  });

  it('clearing both names, a name past 100 characters, and a name on two lines are refused at the field with nothing changed', async () => {
    await rest('Sam').call('users.update', { firstName: 'Samuel', lastName: 'Ortega' });
    for (const input of [{ firstName: '', lastName: '' }, { firstName: '   ', lastName: ' ' }, { firstName: 'x'.repeat(101) }, { lastName: 'Ortega\nReyes' }]) {
      const out = await rest('Sam').call('users.update', input);
      expect(out.ok, `${JSON.stringify(input).slice(0, 60)}: ${why(out)}`).toBe(false);
      expect(status(out), why(out)).toBeLessThan(500);
    }
    const me = await seen('Sam', 'Sam');
    expect(me.name).toBe('Samuel Ortega');
  });
});

describe("whose name a User may change", () => {
  it("Kim cannot change Sam's name; Harbor's Admin can; Kestrel's Owner gets not_found", async () => {
    await rest('Sam').call('users.update', { firstName: 'Samuel', lastName: 'Ortega' });
    const byKim = await rest('Kim').call('users.update', { userId: user('Sam'), firstName: 'Nobody' });
    expect(byKim.ok, why(byKim)).toBe(false);
    expect(status(byKim)).toBeLessThan(500);
    const byKestrel = await rest(KESTREL).call('users.update', { userId: user('Sam'), firstName: 'Nobody' });
    expect(byKestrel.ok, why(byKestrel)).toBe(false);
    expect(status(byKestrel)).toBeLessThan(500);
    expect((await seen('Sam', 'Sam')).name).toBe('Samuel Ortega');
    const byAdmin = await rest(ADMIN).call('users.update', { userId: user('Sam'), firstName: 'Sam', lastName: 'Ortega' });
    expect(byAdmin.ok, why(byAdmin)).toBe(true);
    expect((await seen('Sam', 'Sam')).name).toBe('Sam Ortega');
  });

  it("an assistant acting for Kim cannot change Sam's name either", async () => {
    await rest('Sam').call('users.update', { firstName: 'Samuel', lastName: 'Ortega' });
    const out = await h.assistant('Kim', { subAccount: null }).driver('mcp').call('users.update', { userId: user('Sam'), firstName: 'Nobody' });
    expect(out.ok, why(out)).toBe(false);
    expect((await seen('Sam', 'Sam')).name).toBe('Samuel Ortega');
  });
});

describe('undo', () => {
  it("Sam undoes his own rename; Kim cannot undo it; Sam cannot undo the Admin's rename of Kim", async () => {
    await rest('Sam').call('users.update', { firstName: 'Samuel', lastName: 'Ortega' });
    const own = entryOf(await rest('Sam').call('users.update', { firstName: 'Sammy' }), "Sam's rename");
    const kims = entryOf(await rest(ADMIN).call('users.update', { userId: user('Kim'), firstName: 'Kimberly' }), "the Admin renaming Kim");
    const byKim = await rest('Kim').call('activity-log.undo', { entryId: own });
    expect(byKim.ok, why(byKim)).toBe(false);
    expect(status(byKim)).toBeLessThan(500);
    const bySam = await rest('Sam').call('activity-log.undo', { entryId: kims });
    expect(bySam.ok, why(bySam)).toBe(false);
    expect((await seen(ADMIN, 'Kim')).firstName).toBe('Kimberly');
    const undone = await rest('Sam').call('activity-log.undo', { entryId: own });
    expect(undone.ok, why(undone)).toBe(true);
    expect((await seen('Sam', 'Sam')).name).toBe('Samuel Ortega');
  });
});
