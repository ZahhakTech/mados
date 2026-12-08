// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, done, rest, userId, OWNER } from '../_support/crm.ts';
import { c, doc } from '../builder/helpers.ts';
import { allDay, calendar, freshDay, oneUser, workHours } from '../_support/calendars.ts';
import { bookAt } from '../calendars/helpers-setup.ts';
import { draft, paymentAccount, savedCard, usd } from '../_support/payments.ts';
import { live, manual, wait, enrol } from '../_support/workflows.ts';
import { freshPhone, sms } from '../_support/messaging.ts';
import { member } from '../_support/memberships.ts';
import type { Driver } from '../../tests/src/drivers.ts';

const run = randomUUID().slice(0, 6);
let n = 0;
const unique = (word: string) => `${word}.${run}${++n}@example.com`;
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const portals = new Map<string, Driver>();

const checks: AttackChecks = {
  async 'one of everything on the Contact to be merged away'({ h, expect }) {
    const owner = rest(h, OWNER);
    const sam = rest(h, 'Sam');
    const tag = 'vip';
    const keepEmail = unique('margaret.hamilton');
    const goneEmail = unique('m.hamilton.lee');
    const keep = await done(expect, owner, C.ContactCreate, { firstName: 'Margaret', lastName: 'Hamilton', email: keepEmail, phone: freshPhone() }, 'the Contact kept');
    const fieldMade = await owner.call('custom-fields.create', { kind: 'contact', name: 'Referral source', type: 'text' });
    const field = expect.done<{ id: string; key: string }>(fieldMade, 'a text field');
    const gone = await done(
      expect,
      owner,
      C.ContactCreate,
      { firstName: 'Margaret', lastName: 'Hamilton-Lee', email: goneEmail, phone: freshPhone(), tags: [tag], fields: { [field.key]: 'Trade fair in Lyon' } },
      'the Contact merged away',
    );

    const message = await sms(h, expect, gone.id, 'Your quote for the kitchen refit is ready.');
    const conversationId = message.conversationId;

    const pipeline = expect.done<{ id: string; stages: { id: string }[] }>(
      await owner.call('pipelines.create', { name: 'Kitchen refits', stages: [{ name: 'New' }, { name: 'Quoted' }] }),
      'a pipeline',
    );
    const opportunity = expect.done<{ id: string }>(
      await owner.call('opportunities.create', { name: 'Kitchen refit', pipelineId: pipeline.id, stageId: pipeline.stages[0]?.id, contactId: gone.id }),
      'an Opportunity',
    );

    await workHours(h, expect, 'Sam', allDay('Europe/London'));
    const cal = await calendar(h, expect, 'Site survey', { timeZone: 'Europe/London', assignment: oneUser(h, 'Sam') });
    const booking = await bookAt(h, expect, cal.id, { contactId: gone.id }, freshDay(), '10:00', 'Europe/London');

    const invoice = await draft(h, expect, gone.id);

    const form = expect.done<{ id: string }>(
      await sam.call('sites.forms.create', { name: 'Quote request', fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, { key: 'notes', label: 'Notes', type: 'text' }] }),
      'a form',
    );
    expect.done(await sam.call('sites.forms.update', { id: form.id, publish: true }), 'publishing the form');
    const submitted = expect.done<{ submissionId: string }>(
      await h.anonymous('Harbor Digital', 'Acme').driver('rest').call('sites.forms.submit', { formId: form.id, answers: { email: goneEmail, notes: 'Two-storey house' } }),
      'a submission by the Contact merged away',
    );
    const { rows } = await h.pools.admin.query<{ contact_id: string | null }>('SELECT contact_id FROM sites_submissions WHERE id = $1', [submitted.submissionId]);
    expect.equal(rows[0]?.contact_id, gone.id, 'the submission is the Contact merged away');

    const note = expect.done<{ id: string }>(await owner.call('records.notes.create', { recordIds: [gone.id], body: 'Prefers calls after 5pm' }), 'a note');
    const task = expect.done<{ id: string }>(await owner.call('tasks.create', { title: 'Send the survey report', recordIds: [gone.id], assigneeIds: [userId(h, 'Sam')] }), 'a Task');

    const workflow = await live(h, expect, 'Nurture', manual([wait(5, 'days')]));
    const enrollment = await enrol(h, expect, workflow.id, gone.id);

    const card = await savedCard(h, expect, gone.id);
    const estimate = expect.done<{ id: string }>(
      await owner.call('payments.estimates.create', { contactIds: [gone.id], lines: [{ description: 'Kitchen survey', unitAmount: usd(150), quantity: 1 }], expiresOn: inDays(30) }),
      'a draft estimate',
    );
    const review = expect.done<{ id: string }>(await sam.call('reviews.create', { rating: 5, body: 'Tidy work and on time.', author: 'Margaret H.', contactId: gone.id }), 'a review added by hand');

    expect.done(await owner.call('contacts.dnd.set', { id: gone.id, channels: ['sms'], on: true }), 'Do Not Disturb on SMS');
    expect.done(await owner.call('consent.withdraw', { destination: { email: goneEmail }, channel: 'email', method: 'staff-request' }), 'an email opt-out');

    return {
      cardId: card.id,
      estimateId: estimate.id,
      reviewId: review.id,
      keepId: keep.id,
      goneId: gone.id,
      keepEmail,
      goneEmail,
      goneFirstPhone: gone.phone ?? '',
      tag,
      fieldKey: field.key,
      conversationId,
      pipelineId: pipeline.id,
      opportunityId: opportunity.id,
      bookingId: booking.id,
      invoiceId: invoice.id,
      submissionId: submitted.submissionId,
      noteId: note.id,
      taskId: task.id,
      workflowId: workflow.id,
      enrollmentId: enrollment.id,
    };
  },

  async 'a Member and a Contact who is no Member'({ h, expect }) {
    const m = await member(h, expect, 'Ada Lovelace', { extra: { firstName: 'Grace', lastName: 'Hopper', email: unique('grace.hopper') } });
    const other = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Grace', lastName: 'B. Hopper', email: unique('grace.b') }, 'a Contact who is no Member');
    portals.set(m.contact.id, m.d);
    return { memberId: m.contact.id, otherId: other.id };
  },

  async 'a Contact to be merged away holding what cannot follow it'({ h, expect, given }) {
    const owner = rest(h, OWNER);
    const kind = given?.['kind'] ?? '';
    const keep = await done(expect, owner, C.ContactCreate, { firstName: 'Edmund', lastName: 'Fairfax', email: unique('edmund.fairfax') }, 'the Contact kept');
    const gone = await done(expect, owner, C.ContactCreate, { firstName: 'Edmund', lastName: 'Fairfax-Hale', email: unique('e.fairfax.hale') }, 'the Contact merged away');
    await paymentAccount(h, expect);
    if (kind === 'card-link') {
      expect.done(await owner.call('payments.card-links.create', { contactId: gone.id, channels: [] }), 'a card link waiting for its card');
    } else if (kind === 'document') {
      const body = [c('heading', { text: 'Service agreement for {{contact.first_name}}' }), c('text', { text: 'The work starts on the first Monday after signing.' }), c('signature', { signer: 'Client' })];
      const template = expect.done<{ id: string }>(
        await rest(h, ADMIN).call('payments.documents.templates.create', { title: `Service agreement ${run}${++n}`, body: { ...doc('print', body), kind: 'print' } }),
        'a document template',
      );
      expect.done(await owner.call('payments.documents.create', { templateId: template.id, recipients: [{ contactId: gone.id, role: 'signer', order: 1 }] }), 'a document for the Contact merged away');
    } else if (kind === 'estimate') {
      const made = expect.done<{ id: string }>(
        await owner.call('payments.estimates.create', { contactIds: [gone.id], lines: [{ description: 'Loft conversion', unitAmount: usd(900), quantity: 1 }], expiresOn: inDays(30) }),
        'an estimate',
      );
      expect.done(await owner.call('payments.estimates.send', { id: made.id, channels: ['email'] }), 'sending it');
    } else throw new Error(`no blocker of kind ${kind}`);
    return { keepId: keep.id, goneId: gone.id };
  },

  async 'two Contacts running through one workflow'({ h, expect }) {
    const owner = rest(h, OWNER);
    const keep = await done(expect, owner, C.ContactCreate, { firstName: 'Harriet', lastName: 'Lyle', email: unique('harriet.lyle') }, 'the Contact kept');
    const gone = await done(expect, owner, C.ContactCreate, { firstName: 'Harriet', lastName: 'Lyle-Grant', email: unique('h.lyle.grant') }, 'the Contact merged away');
    const workflow = await live(h, expect, 'Winter check-in', manual([wait(5, 'days')]));
    const kept = await enrol(h, expect, workflow.id, keep.id);
    const merged = await enrol(h, expect, workflow.id, gone.id);
    return { keepId: keep.id, goneId: gone.id, keptEnrollment: kept.id, mergedEnrollment: merged.id };
  },

  async 'the Member still opens the portal'({ h, given }) {
    void h;
    const d = portals.get(given?.['memberId'] ?? '');
    if (!d) throw new Error('no portal session for that Member');
    return d.call('memberships.portal.home', {});
  },
};

export default checks;
