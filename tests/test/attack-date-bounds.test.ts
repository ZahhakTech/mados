// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { inputJsonSchema } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ADMIN, OWNER, ok, rest, roomCalendar, said, unique } from './attack-calendars.ts';
import { asAssigned } from './attack-contacts.ts';
import { DATES, MODULES, hoursPaths, moduleOf, namesField, resolve, setAt, sweep, type Json, type Sweep } from './attack-date-bounds.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER);

let swept: Sweep | null = null;
const theSweep = async () => (swept ??= await sweep(h));

describe('dates and instants outside 1900 to 2999', () => {
  it('never fail inside, and in every covered module a date or instant field refuses them all, naming the field', async () => {
    const s = await theSweep();
    const uncovered = MODULES.filter((m) => !['memberships', 'phone', 'sites', 'platform'].includes(m) && !s.refused.has(m));
    expect({ inside: s.inside, uncovered }, `refused per module: ${JSON.stringify(Object.fromEntries(s.refused)).slice(0, 2000)}`).toEqual({ inside: [], uncovered: [] });
  }, 20 * 60_000);

  it("business hours' dates that differ refuse a year outside 1900 to 2999 naming the date, in Phone, Sites and the platform's settings", async () => {
    const refusedIn = new Map<string, string[]>();
    const wrong: string[] = [];
    for (const tool of h.registry.tools) {
      const module = moduleOf(tool);
      if (!['phone', 'sites', 'platform'].includes(module)) continue;
      const root = inputJsonSchema(tool);
      const example = ((tool as unknown as { examples?: Json[] }).examples ?? [])[0] ?? {};
      for (const at of hoursPaths(resolve(root, root), root)) {
        const field = at.join('.');
        let all = true;
        for (const date of DATES) {
          const input = setAt(example, at, (base) => ({ ...(base ?? { timeZone: 'America/Los_Angeles', weekly: [] }), exceptions: [{ date, windows: [] }] }));
          const out = await owner().call(tool.name, input);
          const named = !out.ok && out.error.code === 'invalid_input' && (out.error.fields ?? []).some((f) => f.path.startsWith(`${field}.exceptions`));
          if (named) continue;
          all = false;
          if (out.ok || out.error.code === 'internal' || out.error.code === 'invalid_input') wrong.push(`${tool.name} ${field}.exceptions date ${date}: ${said(out).slice(0, 160)}`);
        }
        if (all) refusedIn.set(module, [...(refusedIn.get(module) ?? []), `${tool.name}.${field}`]);
      }
    }
    expect({ wrong, modules: [...refusedIn.keys()].sort() }, JSON.stringify(Object.fromEntries(refusedIn))).toEqual({ wrong: [], modules: ['phone', 'platform', 'sites'] });
  }, 5 * 60_000);

  it("a Contact's date custom field refuses '0202-11-23', naming the field", async () => {
    const field = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: unique('Next recall'), type: 'date' }), 'a date field');
    const contact = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Rosa', lastName: 'Delgado' }), 'Rosa');
    const answers = [];
    for (const date of DATES) {
      const out = await owner().call('contacts.update', { id: contact.id, fields: { [field.key]: date } });
      answers.push(namesField(out, `fields.${field.key}`) || namesField(out, field.key) ? 'refused naming it' : said(out).slice(0, 200));
    }
    const fine = await owner().call('contacts.update', { id: contact.id, fields: { [field.key]: '2027-03-01' } });
    expect({ answers, fine: fine.ok }).toEqual({ answers: DATES.map(() => 'refused naming it'), fine: true });
  }, 120_000);
});

it("regression: a Task due in the year 202, stored before the bound, still reads back by get and in the list", async () => {
  const task = ok<{ id: string }>(await owner().call('tasks.create', { title: 'Call Rosa Delgado about her recall', dueAt: '2027-01-15T10:00:00.000Z' }), 'a Task');
  await h.pools.admin.query("UPDATE tasks SET due_at = '0202-11-23T10:00:00Z' WHERE id = $1", [task.id]);
  const got = await owner().call('tasks.get', { id: task.id });
  const listed = await owner().call('tasks.list', {});
  const dueAt = got.ok ? (got.data as { dueAt: string | null }).dueAt : null;
  const inList = listed.ok && JSON.stringify(listed.data).includes(task.id);
  expect({ get: got.ok ? 'ok' : got.error.code, dueAt: dueAt?.slice(0, 4) ?? null, list: listed.ok ? 'ok' : listed.error.code, inList }).toEqual({ get: 'ok', dueAt: '0202', list: 'ok', inList: true });
}, 120_000);

interface Listed {
  contacts: { id: string; email?: string | null; emails?: unknown; firstName?: string }[];
  cursor: string | null;
}

describe('contacts.list by ids', () => {
  const person = async (firstName: string, lastName: string, subAccount = 'Acme') =>
    ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName, lastName, email: `${firstName.toLowerCase()}.${newId().slice(-8)}@example.com` }), `adding ${firstName}`).id;

  it('answers in the order asked with duplicates dropped, leaving out another Sub-account and the trash', async () => {
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const elena = await person('Elena', 'Ortiz');
    const gone = await person('Dana', 'Whitfield');
    ok(await owner().call('contacts.delete', { id: gone }), 'trashing Dana');
    const birch = await person('Rosa', 'Delgado', 'Birch');
    const out = ok<Listed>(await owner().call('contacts.list', { ids: [elena, rosa, elena, birch, gone, marcus, rosa] }), 'listing by ids');
    expect({ ids: out.contacts.map((c) => c.id), cursor: out.cursor }).toEqual({ ids: [elena, rosa, marcus], cursor: null });
  }, 120_000);

  it('501 ids is refused on ids, and ids with a cursor is refused', async () => {
    const many = Array.from({ length: 501 }, () => crypto.randomUUID());
    const tooMany = await owner().call('contacts.list', { ids: many });
    const withCursor = await owner().call('contacts.list', { ids: [crypto.randomUUID()], cursor: '25' });
    expect({ tooMany: namesField(tooMany, 'ids'), withCursor: withCursor.ok ? 'ok' : withCursor.error.code }, `${said(tooMany).slice(0, 200)} | ${said(withCursor).slice(0, 200)}`).toEqual({ tooMany: true, withCursor: 'invalid_input' });
  }, 120_000);

  it('"assigned to me only" gets only its own Contacts by ids, as its list does', async () => {
    const birch = rest(h, 'Birch Admin', 'Birch');
    const mine = await person('Marcus', 'Bell', 'Birch');
    const theirs = await person('Elena', 'Ortiz', 'Birch');
    ok(await birch.call('records.owner.set', { recordId: mine, ownerId: h.world.user('Lee').id }), 'Marcus to Lee');
    ok(await birch.call('records.owner.set', { recordId: theirs, ownerId: h.world.user('Birch Admin').id }), "Elena to Birch's Admin");
    const got = await asAssigned(h, 'Lee', async () => ok<Listed>(await rest(h, 'Lee', 'Birch').call('contacts.list', { ids: [theirs, mine] }), 'Lee lists by ids'));
    expect(got.contacts.map((c) => c.id)).toEqual([mine]);
  }, 120_000);

  it("a Role hiding Contacts' email gets them by ids without it", async () => {
    const rosa = await person('Rosa', 'Delgado');
    const email = ok<{ email?: string; emails?: { address: string }[] }>(await owner().call('contacts.get', { id: rosa }), 'Rosa');
    const address = email.email ?? email.emails?.[0]?.address ?? '';
    const ownerTenant = await h.tenant(OWNER, null);
    const roleId = (await h.roles.create(ownerTenant, { name: unique('Front desk'), rights: { contacts: ['view'] }, hiddenFields: ['email'] })).id;
    if (!roleId) throw new Error('no Role id');
    await h.roles.assign(ownerTenant, h.world.user('Sam').id, { roleId });
    try {
      const byIds = await rest(h, 'Sam').call('contacts.list', { ids: [rosa] });
      const got = ok<Listed>(byIds, 'Sam lists Rosa by id');
      expect({ found: got.contacts.map((c) => c.id), leaks: JSON.stringify(byIds).includes(address) }).toEqual({ found: [rosa], leaks: false });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Sam').id, { builtIn: 'user' });
    }
  }, 120_000);

  it("the Calendars appointment list shows each appointment's Contact by name, read in one call", async () => {
    const { cal } = await roomCalendar(h, { name: 'Bayside Dental hygiene', timeZone: 'UTC' }, 'UTC');
    const people = [await person('Rosa', 'Delgado'), await person('Marcus', 'Bell'), await person('Elena', 'Ortiz')];
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    for (const [i, contactId] of people.entries()) ok(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId, start: `${day}T1${i}:00:00.000Z` }), 'a booking');
    const browser = await h.browser();
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
    const calls: string[] = [];
    page.on('request', (r) => {
      const text = `${r.url()} ${r.postData() ?? ''}`;
      if (text.includes('contacts.list')) calls.push('list');
      if (text.includes('contacts.get')) calls.push('get');
    });
    await page.goto(browser.path('Acme', 'calendars/list'));
    await page.getByTestId('appointment-list').waitFor({ state: 'visible', timeout: 20_000 });
    await page.waitForTimeout(3_000);
    const body = await page.getByTestId('appointment-list').innerText();
    const shown = ['Rosa Delgado', 'Marcus Bell', 'Elena Ortiz'].filter((n) => body.includes(n));
    expect({ shown, gets: calls.filter((c) => c === 'get').length }, `calls ${JSON.stringify(calls)}; list: ${body.slice(0, 600)}`).toEqual({ shown: ['Rosa Delgado', 'Marcus Bell', 'Elena Ortiz'], gets: 0 });
  }, 5 * 60_000);
});
