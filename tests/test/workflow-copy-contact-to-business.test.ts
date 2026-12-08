// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { key, live, ok, OWNER, rest, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot({ template: await acceptanceTemplate(), engine: true }); }, 180_000);
afterAll(async () => { await h?.close(); });

function onCreated(steps: Step[]) {
  return {
    format: 1, settings: {},
    triggers: [{ id: key('trigger'), kind: 'contact.created', options: {}, filter: null, start: steps[0]?.id }],
    steps: steps.map((step, i) => ({ ...step, next: steps[i + 1]?.id ?? null })),
  };
}

async function matchingContacts(business: string, email: string) {
  const reader = rest(h, OWNER, business);
  return ok<{ contacts: { id: string }[] }>(await reader.call('contacts.list', { filter: { field: 'email', op: 'is', value: email } }), 'read Contacts in ' + business).contacts;
}

async function newContact(email: string, phone?: string) {
  return ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('contacts.create', {
    firstName: 'Mira', lastName: 'Khan', city: 'Salem', email, ...(phone ? { phone } : {}), dnd: ['email'], tags: ['Spring consultations'],
  }), 'Birch creates the triggering Contact');
}

interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string }[];
}

async function enrollment(workflowId: string, recordId: string): Promise<Enrollment | null> {
  await h.engine?.settle();
  const reader = rest(h, OWNER, null);
  const { enrollments } = ok<{ enrollments: { id: string }[] }>(await reader.call('workflows.enrollments.list', { workflowId, recordId }), 'find the run for this Contact');
  if (enrollments.length === 0) return null;
  expect(enrollments).toHaveLength(1);
  return ok<Enrollment>(await reader.call('workflows.enrollments.get', { id: enrollments[0]!.id }), 'read the run');
}

it.each(['source', 'destination'] as const)('rechecks the publisher’s %s business permission when a waiting Copy Contact action runs', async side => {
  const publisher = rest(h, 'Lee', null);
  const owner = rest(h, OWNER, null);
  const email = 'mira-' + side + '@spring-consultations.example';
  const delay = { id: key('hold'), kind: 'wait', for: { amount: 5, unit: 'minutes' } };
  const copy = { id: key('copy'), kind: 'copy-contact', toSubAccountId: h.world.subAccount('Cedar').id };
  const workflow = await live(h, onCreated([delay, copy]), publisher);
  const place = side === 'source' ? 'Birch' : 'Cedar';
  const admin = await h.tenant(place + ' Admin', place);
  const changedRole = await h.roles.create(admin, { name: 'Readiness check ' + side, rights: side === 'source' ? { workflows: ['view'] } : { contacts: ['view'], workflows: ['view'] } });
  try {
    const source = await newContact(email);
    await expect.poll(async () => (await enrollment(workflow.id, source.id))?.waitingOn?.kind, { timeout: 20_000 }).toBe('wait');
    await h.roles.assign(admin, h.world.user('Lee').id, { roleId: changedRole.id! });
    await h.clock.advance(6 * 60_000);
    await expect.poll(async () => {
      const run = await enrollment(workflow.id, source.id);
      return run !== null && run.status !== 'active';
    }, { timeout: 20_000 }).toBe(true);
    const run = await enrollment(workflow.id, source.id);
    expect(run?.log.filter(line => line.stepId === copy.id && line.outcome === 'done')).toEqual([]);
    expect(await matchingContacts('Cedar', email)).toEqual([]);
    expect(await matchingContacts('Birch', email)).toMatchObject([{ id: source.id }]);
    expect(ok(await rest(h, OWNER, 'Birch').call('contacts.get', { id: source.id }), 'read the original after the refused action')).toMatchObject({ city: 'Salem', email });
    await h.roles.assign(admin, h.world.user('Lee').id, { builtIn: 'user' });
    const allowedEmail = 'mira-restored-' + side + '@spring-consultations.example';
    const phone = side === 'source' ? '+12025550171' : '+12025550172';
    const next = await newContact(allowedEmail, phone);
    await expect.poll(async () => (await enrollment(workflow.id, next.id))?.waitingOn?.kind, { timeout: 20_000 }).toBe('wait');
    const origin = rest(h, OWNER, 'Birch');
    const signed = ok<{ id: string }>(await origin.call('consent.record', {
      contactId: next.id, channel: 'sms', purpose: 'marketing', source: 'web-form',
      wording: 'Yes, Birch may text me about upcoming consultations.', doubleOptIn: false,
    }), 'record the genuine opt-in that names Birch');
    await h.clock.advance(6 * 60_000);
    await expect.poll(async () => {
      await h.engine?.settle();
      return (await matchingContacts('Cedar', allowedEmail)).length;
    }, { timeout: 20_000 }).toBe(1);
    const copyId = (await matchingContacts('Cedar', allowedEmail))[0]!.id;
    const cedar = rest(h, OWNER, 'Cedar');
    expect(ok(await cedar.call('contacts.get', { id: copyId }), 'read channel preferences on the copied Contact')).toMatchObject({ dnd: ['email'], phone });
    const ledger = async (business: string, contactId: string) => ok<{ entries: { id: string; kind: string }[] }>(
      await rest(h, OWNER, business).call('consent.list', { contactId }), 'read consent evidence in ' + business,
    ).entries.filter(entry => entry.kind === 'consent');
    expect(await ledger('Birch', next.id)).toEqual(expect.arrayContaining([expect.objectContaining({ id: signed.id })]));
    expect(await ledger('Cedar', copyId)).toEqual([]);
    expect(await matchingContacts('Cedar', email)).toEqual([]);
  } finally {
    await h.roles.assign(admin, h.world.user('Lee').id, { builtIn: 'user' });
    ok(await owner.call('workflows.unpublish', { id: workflow.id }), 'retire this workflow');
  }
}, 90_000);

it('publishes Copy Contact from the agency canvas and keeps one independent Contact in the named business', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: null });
  const account = rest(h, OWNER, null);
  const name = 'Send new enquiries to Cedar';
  const email = 'mira-canvas@spring-consultations.example';
  const destination = rest(h, OWNER, 'Cedar');
  ok(await destination.call('contacts.settings.update', { duplicates: 'allowed' }), 'let duplicate Contacts surface if the workflow creates more than one');
  let id: string | undefined;
  try {
    await page.goto(browser.origin + '/agency');
    await page.getByRole('link', { name: 'Workflows', exact: true }).click({ timeout: 12_000 });
    await page.getByTestId('create-workflow').click();
    await page.getByTestId('new-workflow-dialog').locator('input').fill(name);
    await page.getByTestId('new-workflow-dialog-submit').click();
    await page.getByTestId('workflow-editor').waitFor();
    id = new URL(page.url()).pathname.split('/').pop();
    if (!id) throw new Error('No workflow opened.');
    const read = async () => ok<{ status: string; subAccountId: string | null; draft: { triggers: { kind: string }[]; steps: Step[] } }>(await account.call('workflows.get', { id }), 'the Account scope reads the saved workflow');
    expect((await read()).subAccountId).toBeNull();
    await page.getByTestId('add-trigger').click();
    await page.getByTestId('trigger-picker-search').fill('Contact created');
    await page.getByTestId('trigger-choice-contact-created').click();
    await expect.poll(async () => (await read()).draft.triggers.map(t => t.kind)).toEqual(['contact.created']);
    await page.getByTestId('trigger-panel').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByTestId('add-step-end').first().click();
    await page.getByTestId('add-step-search').fill('Copy Contact');
    await page.getByTestId('add-step-copy-contact').click();
    const panel = page.getByTestId('step-panel');
    await panel.getByRole('combobox', { name: /destination business/i }).click();
    await page.getByRole('option', { name: 'Cedar', exact: true }).click();
    const cedar = h.world.subAccount('Cedar').id;
    await expect.poll(async () => (await read()).draft.steps).toMatchObject([{ kind: 'copy-contact', toSubAccountId: cedar }]);
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByTestId('publish').click();
    await expect.poll(async () => {
      if (await page.getByTestId('publish-anyway').isVisible()) await page.getByTestId('publish-anyway').click();
      return (await read()).status;
    }, { timeout: 15_000 }).toBe('published');
    const original = await newContact(email);
    await expect.poll(async () => {
      await h.engine?.settle();
      return (await matchingContacts('Cedar', email)).length;
    }, { timeout: 20_000 }).toBe(1);
    const copyId = (await matchingContacts('Cedar', email))[0]!.id;
    expect(copyId).not.toBe(original.id);
    const copied = ok<{ firstName: string; email: string; city: string; dnd: string[]; tags: { name: string }[] }>(await destination.call('contacts.get', { id: copyId }), 'read the new Cedar Contact independently');
    expect(copied).toMatchObject({ firstName: 'Mira', email, city: 'Salem' });
    expect(copied.tags.map(tag => tag.name)).toContain('Spring consultations');
    expect(copied.dnd).toContain('email');
    ok(await destination.call('contacts.update', { id: copyId, city: 'Eugene' }), 'Cedar edits its own copy');
    await h.engine?.settle();
    expect(await matchingContacts('Birch', email)).toMatchObject([{ id: original.id }]);
    expect(ok(await rest(h, OWNER, 'Birch').call('contacts.get', { id: original.id }), 'independently reopen the original Contact')).toMatchObject({ city: 'Salem', email, dnd: ['email'] });
    expect(await matchingContacts('Cedar', email)).toMatchObject([{ id: copyId }]);
    expect(await matchingContacts('Acme', email)).toEqual([]);
  } finally {
    await page.context().close();
    if (id) await account.call('workflows.unpublish', { id });
  }
}, 120_000);
