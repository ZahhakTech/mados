// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

async function queued(h: Harness, holder: number, count: number) {
  await expect.poll(async () => {
    const result = await h.pools.admin.query<{ waiting: number }>(
      `WITH RECURSIVE waiting(pid) AS (
         SELECT $1::integer UNION
         SELECT activity.pid FROM pg_stat_activity activity JOIN waiting ON waiting.pid = ANY(pg_blocking_pids(activity.pid))
         WHERE activity.datname = current_database()
       ) SELECT (count(*)-1)::integer AS waiting FROM waiting`, [holder],
    );
    return result.rows[0]?.waiting;
  }, { timeout: 10_000 }).toBeGreaterThanOrEqual(count);
}

it('sends and records a video testimonial request using the Contact details saved by the preceding editor', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const staff = rest(h, 'Sam');
    const before = 'avery.workshop@example.com';
    const after = 'rowan.workshop@example.com';
    const contact = ok<{ id: string }>(await staff.call('contacts.create', { firstName: 'Avery', lastName: 'Hart', email: before }), 'create workshop participant');
    const subject = 'Share your workshop experience';
    const ask = { contactId: contact.id, channel: 'email', subject, message: 'Hello {{contact.first_name}} {{contact.last_name}}, please record your workshop feedback. {{link}}' };
    const operationId = randomUUID();
    const gate = await h.pools.admin.connect();
    let edit: Promise<Outcome> | undefined;
    let request: Promise<Outcome> | undefined;
    try {
      await gate.query('BEGIN');
      const { rows } = await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM records WHERE id=$1 FOR UPDATE', [contact.id]);
      const holder = rows[0]!.pid;
      edit = staff.call('contacts.update', { id: contact.id, firstName: 'Rowan', lastName: 'Hill', email: after });
      await queued(h, holder, 1);
      request = staff.call('testimonials.request', ask, { operationId });
      await queued(h, holder, 2);
    } finally {
      try { await gate.query('ROLLBACK'); } finally { gate.release(); }
      await Promise.all([edit, request]);
    }

    ok(await edit, 'save the new participant details');
    const sent = ok<{ status: string; testimonial: { id: string }; url: string }>(await request, 'ask for a testimonial');
    expect(sent.status).toBe('sent');
    const replay = ok<{ testimonial: { id: string } }>(await staff.call('testimonials.request', ask, { operationId }), 'read the same request on retry');
    expect(replay.testimonial.id).toBe(sent.testimonial.id);
    await h.engine!.settle();
    const saved = ok<{ author: string }>(await staff.call('testimonials.get', { id: sent.testimonial.id }), 'read the saved testimonial');
    const emails = h.fakes.email.sent.filter(email => email.subject === subject);
    expect({ author: saved.author, messages: emails.map(email => ({ to: email.to, currentGreeting: email.text?.includes('Hello Rowan Hill,'), recordingLink: email.text?.includes(sent.url) })) })
      .toEqual({ author: 'Rowan H.', messages: [{ to: [after], currentGreeting: true, recordingLink: true }] });
  } finally { await h.close(); }
}, 120_000);
