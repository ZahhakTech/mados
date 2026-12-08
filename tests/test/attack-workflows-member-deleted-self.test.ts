// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { Driver } from '../src/drivers.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const SLOW = 6 * 60_000;
const TAG = newId().slice(-5).toLowerCase();

interface Kit {
  admin: string;
  password: string;
  settle(): Promise<void>;
  openPortal(): Promise<void>;
  member(name: string): Promise<{ contactId: string; email: string; d: Driver }>;
  portalSlug(): Promise<string>;
  visitor(): Driver;
  deletionCode(email: string, mark: number): string;
}

let h: Harness;
let Ms: Kit;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  Ms = await attackCheck<Kit>('workflows-member-deleted-self.ts', 'the portal kit', { h, expect: acceptanceExpect });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-member-deleted-self.${++tests}`;
});

const owner = () => rest(h, OWNER);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function calm(): Promise<void> {
  await Ms.settle();
  await pause(1_500);
  await Ms.settle();
}

async function runs(workflowId: string, contactId: string): Promise<unknown[]> {
  const { rows } = await h.pools.admin.query<{ started: { input?: Record<string, unknown> } | null }>(
    'SELECT log->0 AS started FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2 AND NOT test AND deleted_at IS NULL ORDER BY started_at, id',
    [workflowId, contactId],
  );
  return rows.map((r) => r.started?.input?.['how'] ?? `no how in ${JSON.stringify(r.started?.input ?? null).slice(0, 200)}`);
}

async function runsAfter(workflowId: string, contactId: string, ms = 30_000): Promise<unknown[]> {
  const until = Date.now() + ms;
  while ((await runs(workflowId, contactId)).length === 0 && Date.now() < until) {
    await h.engine?.settle();
    await pause(250);
  }
  await calm();
  await pause(1_500);
  await calm();
  return runs(workflowId, contactId);
}

async function told(contactId: string, since: number): Promise<{ events: Record<string, number>; tries: string[] }> {
  const events = await h.pools.admin.query<{ event_type: string; n: number }>(
    "SELECT event_type, count(*)::int AS n FROM outbox_events WHERE event_type IN ('memberships.member.removed', 'memberships.member.deleted-self') AND data->>'contactId' = $1 GROUP BY event_type ORDER BY event_type",
    [contactId],
  );
  return { events: Object.fromEntries(events.rows.map((r) => [r.event_type.replace('memberships.member.', ''), r.n])), tries: (await tries()).slice(since) };
}

async function tries(): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ matched: string | null; reason: string | null }>(
    "SELECT data->>'matched' AS matched, data->>'reason' AS reason FROM outbox_events WHERE event_type = 'workflows.trigger.tried' AND data->>'workflowId' = $1 ORDER BY created_at, event_id",
    [removed],
  );
  return rows.map((r) => (r.matched === 'true' ? 'matched' : `not matched: ${r.reason ?? ''}`));
}

let removed = '';
beforeAll(async () => {
  await Ms.openPortal();
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`left the portal ${TAG}`], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind: 'member.removed', options: {}, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Member removed ${TAG}`, type: 'marketing', from }), "making 'Member removed'");
  ok(await owner().call('workflows.publish', { id: made.id }), "publishing 'Member removed'");
  removed = made.id;
}, 10 * 60_000);

describe('member.removed, by who ended the portal account', () => {
  it('a Member deleting her own portal account, signed in with her password, starts it once, handed how = deleted-self', async () => {
    const ada = await Ms.member('Ada Lovelace');
    const before = await runs(removed, ada.contactId);
    const since = (await tries()).length;
    ok(await ada.d.call('memberships.members.delete-self', { password: Ms.password }), 'Ada deleting her portal account');
    expect({ before, after: await runsAfter(removed, ada.contactId), told: await told(ada.contactId, since) }).toEqual({ before: [], after: ['deleted-self'], told: { events: { 'deleted-self': 1 }, tries: ['matched'] } });
  }, SLOW);

  it("a Member deleting her own portal account signed out, from the Brand's deletion link with the code emailed to her, starts it once, handed how = deleted-self", async () => {
    const cy = await Ms.member('Cy');
    const portal = await Ms.portalSlug();
    const email = cy.email;
    const mark = h.fakes.email.sent.length;
    ok(await Ms.visitor().call('memberships.auth.delete-code', { portal, email }), 'Cy asking for a deletion code');
    await Ms.settle();
    const code = Ms.deletionCode(email, mark);
    const before = await runs(removed, cy.contactId);
    const since = (await tries()).length;
    ok(await Ms.visitor().call('memberships.members.delete-self', { portal, email, code }), 'Cy confirming the deletion with the code');
    expect({ code: code !== '', before, after: await runsAfter(removed, cy.contactId), told: await told(cy.contactId, since) }).toEqual({ code: true, before: [], after: ['deleted-self'], told: { events: { 'deleted-self': 1 }, tries: ['matched'] } });
  }, SLOW);

  it('staff removing a Member from the portal still starts it once, handed how = removed', async () => {
    const bob = await Ms.member('Bob');
    const before = await runs(removed, bob.contactId);
    const since = (await tries()).length;
    ok(await rest(h, Ms.admin).call('memberships.members.remove', { contactIds: [bob.contactId] }), 'removing Bob from the portal');
    expect({ before, after: await runsAfter(removed, bob.contactId), told: await told(bob.contactId, since) }).toEqual({ before: [], after: ['removed'], told: { events: { removed: 1 }, tries: ['matched'] } });
  }, SLOW);
});
