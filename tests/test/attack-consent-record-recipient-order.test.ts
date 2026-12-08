// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

async function waitForRecordWaiters(h: Harness, holder: number, count: number) {
  await expect.poll(async () => {
    const result = await h.pools.admin.query<{ waiting: number }>(
      `WITH RECURSIVE queue(pid) AS (
         SELECT $1::integer UNION
         SELECT other.pid FROM pg_stat_activity other JOIN queue ON queue.pid = ANY(pg_blocking_pids(other.pid))
          WHERE other.datname = current_database()
       ) SELECT (count(*) - 1)::integer AS waiting FROM queue`,
      [holder],
    );
    return result.rows[0]?.waiting;
  }, { timeout: 15_000 }).toBeGreaterThanOrEqual(count);
}

it('records genuine double opt-in evidence and sends one confirmation to the edited Contact destination', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const staff = rest(h, 'Sam');
    const oldEmail = 'previous-consent@example.com';
    const newEmail = 'current-consent@example.com';
    const person = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Jordan', email: oldEmail }), 'Sam creates their Contact');
    ok(await rest(h, 'Owner of Harbor', null).call('consent-settings.update', { doubleOptIn: { email: { value: true } } }), 'enable email double opt-in');
    const businesses = ok<{ sendingBusinesses: { name: string; subAccountIds: string[] }[] }>(await staff.call('sending-businesses.list', {}), 'read the sending business');
    const business = businesses.sendingBusinesses.find(item => item.subAccountIds.includes(h.world.subAccount('Acme').id));
    expect(business).toBeDefined();
    const input = { contactId: person.id, channel: 'email', purpose: 'marketing', source: 'web-form',
      wording: 'Yes, email me your monthly announcements.', wordingVersion: 'form-version-one' };
    const operationId = randomUUID();
    const mark = h.fakes.email.sent.length;
    const hold = await h.pools.admin.connect();
    let editing: Promise<Outcome> | undefined;
    let recording: Promise<Outcome>;
    try {
      await hold.query('BEGIN');
      const locked = await hold.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM records WHERE id=$1 FOR UPDATE', [person.id]);
      const holder = locked.rows[0]!.pid;
      editing = staff.call('contacts.update', { id: person.id, email: newEmail });
      await waitForRecordWaiters(h, holder, 1);
      recording = staff.call('consent.record', input, { operationId });
      await waitForRecordWaiters(h, holder, 2);
    } finally {
      await hold.query('ROLLBACK');
      hold.release();
      if (editing !== undefined) ok(await editing, 'Sam saves the corrected email');
    }
    const entry = ok<{ id: string; destination: { email: string }; awaitingConfirmation: boolean; evidence: { confirmation: { requestWording: string } } }>(await recording, 'Sam records the actual consent');
    expect(entry.destination.email).toBe(newEmail);
    expect(entry.awaitingConfirmation).toBe(true);
    expect(entry.evidence.confirmation.requestWording).toBeTruthy();
    expect(ok(await staff.call('consent.record', input, { operationId }), 'repeat the same submission')).toMatchObject({ id: entry.id });
    await h.engine!.settle();
    const mails = h.fakes.email.sent.slice(mark).filter(mail => mail.to.includes(newEmail) || mail.to.includes(oldEmail));
    expect(mails.map(mail => mail.to)).toEqual([[newEmail]]);
    expect(mails[0]?.subject).toBe(`${business!.name}: confirm you want to hear from us`);
    expect(mails[0]?.text).toContain(entry.evidence.confirmation.requestWording);
    const found = ok<{ entries: { id: string; destination: { email: string } }[] }>(await staff.call('consent.list', { contactId: person.id }), 'read the recorded evidence');
    expect(found.entries.filter(value => value.id === entry.id).map(value => value.destination.email)).toEqual([newEmail]);
  } finally { await h.close(); }
}, 120_000);
