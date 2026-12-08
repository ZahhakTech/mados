// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 600_000);
afterAll(async () => { await h?.close(); });

interface Contact {
  id: string;
  firstName?: string | null;
  city?: string | null;
  email?: string | null;
  emails?: { value: string; label: string | null; primary: boolean }[];
  fields: Record<string, unknown>;
  dnd?: string[];
  tags: { name: string }[];
}
const from = () => rest(h, OWNER, 'Birch');
const to = () => rest(h, OWNER, 'Cedar');
const args = (id: string) => ({ id, fromSubAccountId: h.world.subAccount('Birch').id, toSubAccountId: h.world.subAccount('Cedar').id });

it('copies the visible fields and tags once, keeps secondary addresses and email opt-out, and preserves an existing destination Contact on a duplicate', async () => {
  const token = randomUUID();
  const email = 'amara.' + token + '@cedar.example';
  const other = 'work.' + token + '@cedar.example';
  const field = { kind: 'contact', name: 'Visit preference ' + token.slice(0, 8), type: 'text' };
  const sourceKey = ok<{ key: string }>(await from().call('custom-fields.create', field), 'adding the source field').key;
  const destKey = ok<{ key: string }>(await to().call('custom-fields.create', field), 'adding its destination counterpart').key;
  const sourceOnly = ok<{ key: string }>(await from().call('custom-fields.create', { ...field, name: 'Reception desk ' + token.slice(0, 8) }), 'adding a field only Birch holds').key;
  const contact = ok<Contact>(await from().call('contacts.create', { firstName: 'Amara', city: 'Salem', email, tags: ['Returning patient'], fields: { [sourceKey]: 'Mornings', [sourceOnly]: 'North wing' } }), 'adding Amara in Birch');
  ok(await from().call('contacts.update', { id: contact.id, emails: [{ value: email, primary: true }, { value: other, label: 'Work', primary: false }] }), 'adding a second email address');
  ok(await from().call('contacts.dnd.set', { id: contact.id, channels: ['email'], on: true }), 'Amara opts out of email');
  ok(await to().call('contacts.settings.update', { duplicates: 'not-allowed' }), 'Cedar refuses duplicates');
  const account = rest(h, OWNER, null);
  const operationId = randomUUID();
  const added = ok<{ id: string }>(await account.call('contacts.copy', args(contact.id), { operationId }), 'copying Amara');
  expect(added.id).not.toBe(contact.id);
  expect(ok<{ id: string }>(await account.call('contacts.copy', args(contact.id), { operationId }), 'replaying the copy').id).toBe(added.id);
  const dest = ok<Contact>(await to().call('contacts.get', { id: added.id }), 'reading Amara in Cedar');
  expect(dest).toMatchObject({ firstName: 'Amara', city: 'Salem', email, fields: { [destKey]: 'Mornings' } });
  expect(dest.fields).not.toHaveProperty(sourceOnly);
  expect(dest.tags.map(t => t.name)).toContain('Returning patient');
  expect(dest.emails).toContainEqual(expect.objectContaining({ value: other, label: 'Work', primary: false }));
  expect(dest.dnd).toContain('email');
  ok(await to().call('contacts.update', { id: added.id, city: 'Albany' }), 'Cedar edits its copy');
  const refused = await account.call('contacts.copy', args(contact.id));
  expect(refused.ok ? 'ok' : refused.error.code).toBe('invalid_input');
  expect(ok<Contact>(await to().call('contacts.get', { id: added.id }), 'the existing Cedar copy').city).toBe('Albany');
  expect(ok<Contact>(await from().call('contacts.get', { id: contact.id }), 'Birch still has its own Contact').city).toBe('Salem');
});

async function withLeeRole(place: 'Birch' | 'Cedar', actions: ('view' | 'create' | 'edit')[], hiddenFields: string[], run: () => Promise<void>) {
  const admin = await h.tenant(place + ' Admin', place);
  const role = await h.roles.create(admin, { name: 'Copy desk ' + randomUUID().slice(0, 8), rights: { contacts: actions }, hiddenFields });
  const lee = h.world.user('Lee').id;
  await h.roles.assign(admin, lee, { roleId: role.id ?? '' });
  try { await run(); } finally { await h.roles.assign(admin, lee, { builtIn: 'user' }); }
}

it('copies only source fields the caller may see and requires view in Birch and create in Cedar', async () => {
  const source = ok<Contact>(await from().call('contacts.create', { firstName: 'Nora', city: 'Keizer' }), 'Birch adds Nora');
  const copy = () => rest(h, 'Lee', null).call('contacts.copy', args(source.id));
  await withLeeRole('Birch', ['view'], ['city'], async () => {
    const saved = ok<{ id: string }>(await copy(), "Lee copies the fields in view");
    const dest = ok<Contact>(await to().call('contacts.get', { id: saved.id }), 'Cedar reads its copy');
    expect(dest.firstName).toBe('Nora');
    expect(dest.city ?? null).toBeNull();
  });
  for (const place of ['Birch', 'Cedar'] as const) {
    await withLeeRole(place, place === 'Birch' ? [] : ['view'], [], async () => {
      const refused = await copy();
      expect(refused.ok ? 'ok' : refused.error.code).toMatch(/^(forbidden|not_found)$/);
    });
  }
});

it('restricts both ends of a copy to the staff member’s Account', async () => {
  const source = ok<Contact>(await from().call('contacts.create', { firstName: 'Mei' }), 'Birch adds Mei');
  const account = rest(h, OWNER, null);
  const foreign = h.world.subAccount('Juniper').id;
  const input = args(source.id);
  for (const ends of [{ ...input, fromSubAccountId: foreign }, { ...input, toSubAccountId: foreign }]) {
    const result = await account.call('contacts.copy', ends);
    expect(result.ok ? 'ok' : result.error.code).toMatch(/^(not_found|forbidden|invalid_input)$/);
  }
  expect(ok<Contact>(await from().call('contacts.get', { id: source.id }), 'Birch retains its Contact').firstName).toBe('Mei');
});
