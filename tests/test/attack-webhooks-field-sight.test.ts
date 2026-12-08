// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { allDay, roomCalendar } from './attack-calendars.ts';
import { OWNER, asRole, bootRecords, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ dispatch: true });
  ok(await rest(h, 'Acme Admin').call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: allDay('UTC') }), "setting Sam's hours");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tag = () => Math.random().toString(36).slice(2, 8);
const owner = (): Driver => rest(h, OWNER);
const kim = (): Driver => rest(h, 'Kim');
const kimId = () => h.world.user('Kim').id;

const RIGHTS = { apps: ROLE_ACTIONS, contacts: ROLE_ACTIONS, opportunities: ROLE_ACTIONS, calendars: ROLE_ACTIONS, notes: ROLE_ACTIONS };

async function bodies(hook: string, enough: (all: string[]) => boolean): Promise<string[]> {
  const until = Date.now() + 40_000;
  for (;;) {
    await h.dispatch?.settle();
    const all = h.fakes.hooks.received(hook).map((r) => r.body);
    if (enough(all) || Date.now() > until) return all;
    await sleep(250);
  }
}

const eventsIn = (all: string[]) => all.map((b) => (JSON.parse(b) as { event: string }).event);
const count = (all: string[], event: string, id: string) => all.filter((b) => b.includes(id) && (JSON.parse(b) as { event: string }).event === event).length;
const found = (texts: readonly string[], secrets: readonly string[]) => secrets.filter((s) => texts.some((t) => t.includes(s)));
const keysIn = (texts: readonly string[], keys: readonly string[]) => keys.filter((k) => texts.some((t) => t.includes(`"${k}":`)));
const instantsIn = (text: string) => new Set([...text.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/g)].map((m) => Date.parse(m[0])));

async function subscribed<T>(events: string[], fn: (hooks: { open: string; hidden: string }) => Promise<T>): Promise<T> {
  const open = `sight-open-${tag()}`;
  const hidden = `sight-hidden-${tag()}`;
  const mine = ok<{ id: string }>(await owner().call('webhooks.subscriptions.create', { events, url: h.fakes.hooks.url(open) }), 'the Owner subscribing');
  const kims = ok<{ id: string }>(await kim().call('webhooks.subscriptions.create', { events, url: h.fakes.hooks.url(hidden) }), 'Kim subscribing under her Role');
  try {
    return await fn({ open, hidden });
  } finally {
    await kim().call('webhooks.subscriptions.delete', { id: kims.id });
    await owner().call('webhooks.subscriptions.delete', { id: mine.id });
  }
}

async function kimsNotifications(word: string): Promise<string[]> {
  const until = Date.now() + 30_000;
  for (;;) {
    await h.dispatch?.settle();
    const listed = ok<{ notifications: { title: string; body: string; recordId: string | null }[] }>(await kim().call('notifications.list', { limit: 200 }), "Kim's Notifications");
    const texts = listed.notifications.map((n) => JSON.stringify(n));
    if (texts.some((t) => t.includes(word)) || Date.now() > until) return texts;
    await sleep(300);
  }
}

async function logOf(d: Driver, recordId: string): Promise<string> {
  return JSON.stringify(ok(await d.call('activity-log.list', { recordId, limit: 200 }), `the Activity log of ${recordId}`));
}

interface ContactCase {
  id: string;
  otherId: string;
  secrets: string[];
  renamed: string;
  open: string[];
  hidden: string[];
  kimLog: string;
  ownerLog: string;
  notices: string[];
}

let contactCase: Promise<ContactCase> | null = null;
function contactSeries(): Promise<ContactCase> {
  contactCase ??= (async () => {
    const t = tag();
    const policy = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: `Insurance policy ${t}`, type: 'text' }), 'adding the Insurance policy field');
    const n = String(Math.floor(Math.random() * 9000) + 1000);
    const v = {
      email: `marguerite.okonkwo.${t}@okonkwo-family.example`,
      email2: `m.okonkwo.${t}@harbourside-dental.example`,
      email3: `mokonkwo.${t}@riverside-mail.example`,
      phone: `+1415555${n}`,
      phone2: `+1628555${n}`,
      phone3: `+1510555${n}`,
      city: 'Tobermory',
      city2: 'Lerwick',
      policy: `POL-58${n}907`,
    };
    const secrets = [v.email, v.email2, v.email3, v.phone.slice(2), v.phone2.slice(2), v.phone3.slice(2), v.city, v.city2, v.policy];
    return asRole(h, 'Kim', { rights: RIGHTS, hiddenFields: ['email', 'phone', 'city', policy.key] }, () =>
      subscribed(['contact.created', 'contact.updated', 'contact.deleted'], async ({ open, hidden }) => {
        const made = ok<{ id: string }>(
          await owner().call('contacts.create', {
            firstName: 'Marguerite',
            lastName: 'Okonkwo',
            email: v.email,
            phone: v.phone,
            city: v.city,
            address: { lines: ['14 Main Street'], city: v.city, region: 'Argyll', postalCode: 'PA75 6NR', country: 'GB' },
            fields: { [policy.key]: v.policy },
          }),
          'the Owner adding the Contact',
        );
        ok(await owner().call('records.followers.add', { recordId: made.id, userIds: [kimId()] }), 'Kim following the Contact');
        const renamed = `Margo ${t}`;
        ok(
          await owner().call('contacts.update', {
            id: made.id,
            firstName: renamed,
            email: v.email2,
            phone: v.phone2,
            city: v.city2,
            address: { lines: ['3 Commercial Street'], city: v.city2, region: 'Shetland', postalCode: 'ZE1 0AA', country: 'GB' },
          }),
          "the Owner changing the Contact's name, email, phone and city",
        );
        const notices = await kimsNotifications(renamed);
        const other = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Marguerite', lastName: 'Okonkwo', email: v.email3, phone: v.phone3 }), 'the Owner adding a second record of her');
        const preview = ok<{ id: string; blockers: string[] }>(await owner().call('contacts.merge.preview', { keepId: made.id, mergeId: other.id }), 'previewing the merge');
        ok(await owner().call('contacts.merge.apply', { previewId: preview.id }), 'merging the second into the first');
        ok(await owner().call('contacts.delete', { id: made.id }), 'deleting the Contact');
        const enough = (all: string[]) => count(all, 'contact.deleted', made.id) >= 1 && count(all, 'contact.updated', made.id) >= 1 && count(all, 'contact.created', made.id) >= 1;
        const openBodies = await bodies(open, enough);
        const hiddenBodies = await bodies(hidden, enough);
        return { id: made.id, otherId: other.id, secrets, renamed, open: openBodies, hidden: hiddenBodies, kimLog: (await logOf(kim(), made.id)) + (await logOf(kim(), other.id)), ownerLog: (await logOf(owner(), made.id)) + (await logOf(owner(), other.id)), notices };
      }),
    );
  })();
  return contactCase;
}

describe('a Contact', () => {
  it('regression: the Owner, who sees every field, is told each Contact event with the email, phone, city and custom field (the control)', async () => {
    const c = await contactSeries();
    const mine = c.open.filter((b) => b.includes(c.id));
    expect({ created: count(c.open, 'contact.created', c.id), updated: count(c.open, 'contact.updated', c.id) > 0, deleted: count(c.open, 'contact.deleted', c.id) }, eventsIn(c.open).join(',')).toEqual({ created: 1, updated: true, deleted: 1 });
    const shown = [c.secrets[0] ?? '', c.secrets[3] ?? '', c.secrets[6] ?? '', c.secrets[8] ?? ''];
    expect(found(mine, shown), mine.join('\n').slice(0, 2000)).toEqual(shown);
    expect(found([c.ownerLog], [c.secrets[0] ?? '', c.secrets[6] ?? '']).length, 'the Owner reads the values in the Activity log').toBe(2);
  }, 300_000);

  it("regression: a subscriber whose Role hides the email, phone, city and a custom field is told every Contact event with none of their values, old or new, under any name or depth", async () => {
    const c = await contactSeries();
    const mine = c.hidden.filter((b) => b.includes(c.id) || b.includes(c.otherId));
    expect({ created: count(c.hidden, 'contact.created', c.id), updated: count(c.hidden, 'contact.updated', c.id) > 0, deleted: count(c.hidden, 'contact.deleted', c.id) }, eventsIn(c.hidden).join(',')).toEqual({ created: 1, updated: true, deleted: 1 });
    expect({ values: found(c.hidden, c.secrets), keys: keysIn(mine, ['email', 'emails', 'phone', 'phones', 'city', 'emailStatus', 'emailCheckedAt']) }, mine.join('\n').slice(0, 3000)).toEqual({ values: [], keys: [] });
    expect(mine.some((b) => b.includes('"address":')), 'the address itself still goes, without its city').toBe(true);
  }, 300_000);

  it("regression: the Activity log's list, read by Kim, holds none of the hidden values, the merge's lines and address.city among them", async () => {
    const c = await contactSeries();
    expect({ change: c.kimLog.includes(c.renamed), merge: c.kimLog.includes('contacts.merge.apply'), ownerMerged: c.ownerLog.includes(c.secrets[2] ?? '') }, "guard: Kim reads the change and the merge, and the Owner the merged Contact's email").toEqual({ change: true, merge: true, ownerMerged: true });
    expect(found([c.kimLog], c.secrets), c.kimLog.slice(0, 3000)).toEqual([]);
  }, 300_000);

  it("regression: Kim, following the Contact, hears of the name's change and of none of the hidden values", async () => {
    const c = await contactSeries();
    expect(c.notices.some((n) => n.includes(c.renamed)), `guard: Kim's Notification of the change: ${c.notices.slice(0, 5).join('\n')}`).toBe(true);
    expect(found(c.notices, c.secrets), c.notices.join('\n').slice(0, 2000)).toEqual([]);
  }, 300_000);
});

interface OpportunityCase {
  id: string;
  renamed: string;
  secrets: string[];
  movedAt: number;
  open: string[];
  hidden: string[];
  kimLog: string;
  ownerLog: string;
  notices: string[];
}

let opportunityCase: Promise<OpportunityCase> | null = null;
function opportunitySeries(): Promise<OpportunityCase> {
  opportunityCase ??= (async () => {
    const t = tag();
    const pipe = ok<{ id: string; stages: { id: string; name: string }[] }>(await owner().call('pipelines.create', { name: `Dental refits ${t}`, stages: [{ name: 'Enquiry' }, { name: 'Quote sent' }, { name: 'Booked' }] }), 'adding the pipeline');
    const person = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Tobias', lastName: 'Lindqvist', email: `tobias.lindqvist.${t}@lindqvist.example` }), 'adding the Contact');
    const renamed = `Lindqvist surgery refit ${t}`;
    return asRole(h, 'Kim', { rights: RIGHTS, hiddenFields: ['value', 'stageEnteredAt', 'expectedCloseDate'] }, () =>
      subscribed(['opportunity.created', 'opportunity.stage.changed'], async ({ open, hidden }) => {
        const made = ok<{ id: string }>(
          await owner().call('opportunities.create', {
            name: `Lindqvist refit ${t}`,
            pipelineId: pipe.id,
            stageId: pipe.stages[0]?.id,
            contactId: person.id,
            value: { amountMicros: 8_417_250_000 },
            expectedCloseDate: '2031-07-23',
          }),
          'the Owner adding the Opportunity',
        );
        ok(await owner().call('records.followers.add', { recordId: made.id, userIds: [kimId()] }), 'Kim following the Opportunity');
        ok(await owner().call('opportunities.update', { id: made.id, name: renamed, value: { amountMicros: 9_062_400_000 }, expectedCloseDate: '2031-08-14' }), 'renaming and revaluing it');
        ok(await owner().call('opportunities.move', { id: made.id, stageId: pipe.stages[1]?.id }), 'moving it to Quote sent');
        const read = ok<{ stageEnteredAt: string }>(await owner().call('opportunities.get', { id: made.id }), 'the Owner reading it');
        const enough = (all: string[]) => count(all, 'opportunity.created', made.id) >= 1 && count(all, 'opportunity.stage.changed', made.id) >= 1;
        const openBodies = await bodies(open, enough);
        const hiddenBodies = await bodies(hidden, enough);
        const notices = await kimsNotifications(renamed);
        return {
          id: made.id,
          renamed,
          secrets: ['8417250000', '8417.25', '8,417.25', '9062400000', '9062.4', '9,062.4', '2031-07-23', '2031-08-14'],
          movedAt: Date.parse(read.stageEnteredAt),
          open: openBodies,
          hidden: hiddenBodies,
          kimLog: await logOf(kim(), made.id),
          ownerLog: await logOf(owner(), made.id),
          notices,
        };
      }),
    );
  })();
  return opportunityCase;
}

describe('an Opportunity', () => {
  it('regression: the Owner is told opportunity.created and opportunity.stage.changed with the value in micros, the stage history and the close date (the control)', async () => {
    const o = await opportunitySeries();
    const mine = o.open.filter((b) => b.includes(o.id));
    expect({ created: count(o.open, 'opportunity.created', o.id), moved: count(o.open, 'opportunity.stage.changed', o.id) }, eventsIn(o.open).join(',')).toEqual({ created: 1, moved: 1 });
    expect({ value: found(mine, ['8417250000']).length > 0 || found(mine, ['9062400000']).length > 0, history: keysIn(mine, ['stageHistory']).length, moved: mine.some((b) => instantsIn(b).has(o.movedAt)) }, mine.join('\n').slice(0, 2000)).toEqual({ value: true, history: 1, moved: true });
    expect(found([o.ownerLog], ['9062400000', '2031-08-14']).length, 'the Owner reads them in the Activity log').toBe(2);
  }, 300_000);

  it('regression: a subscriber whose Role hides the value, the stage time and the close date is told both events with none of them: no amountMicros, no stageHistory, no closeDateLast', async () => {
    const o = await opportunitySeries();
    const mine = o.hidden.filter((b) => b.includes(o.id));
    expect({ created: count(o.hidden, 'opportunity.created', o.id), moved: count(o.hidden, 'opportunity.stage.changed', o.id) }, eventsIn(o.hidden).join(',')).toEqual({ created: 1, moved: 1 });
    expect(
      {
        values: found(mine, o.secrets),
        keys: keysIn(mine, ['value', 'amountMicros', 'stageEnteredAt', 'stageHistory', 'enteredAt', 'expectedCloseDate', 'closeDateLast', 'closeDateSlips', 'closeDateSlipDays', 'weightedValue']),
        stageTime: mine.filter((b) => instantsIn(b).has(o.movedAt)).length,
      },
      mine.join('\n').slice(0, 3000),
    ).toEqual({ values: [], keys: [], stageTime: 0 });
  }, 300_000);

  it("regression: the Activity log's list, read by Kim, holds neither the value in micros, the stage history nor the close dates", async () => {
    const o = await opportunitySeries();
    expect(o.kimLog.includes(o.renamed), 'guard: Kim reads the change').toBe(true);
    expect({ values: found([o.kimLog], o.secrets), keys: keysIn([o.kimLog], ['amountMicros', 'stageHistory', 'stageEnteredAt', 'closeDateLast']), stageTime: instantsIn(o.kimLog).has(o.movedAt) }, o.kimLog.slice(0, 3000)).toEqual({ values: [], keys: [], stageTime: false });
  }, 300_000);

  it("regression: Kim, following the Opportunity, hears of its new name and not its value, stage time or close date", async () => {
    const o = await opportunitySeries();
    expect(o.notices.some((n) => n.includes(o.renamed)), `guard: Kim's Notification of the change: ${o.notices.slice(0, 5).join('\n')}`).toBe(true);
    const about = o.notices.filter((n) => n.includes(o.id) || n.includes(o.renamed));
    expect({ values: found(about, o.secrets), words: about.filter((n) => /amount micros|stage history|stage entered|close date/i.test(n)).length }, about.join('\n')).toEqual({ values: [], words: 0 });
  }, 300_000);
});

describe('a booking', () => {
  it("regression: a subscriber whose Role hides the booking's title is told of the appointment without it, and Kim's Activity log list leaves it out", async () => {
    const t = tag();
    const { cal } = await roomCalendar(h, { name: `Harbor Physio knees ${t}`, timeZone: 'UTC', durationMinutes: 60, slotIntervalMinutes: 60, assignment: { mode: 'one', userIds: [h.world.user('Sam').id] } }, 'UTC');
    const person = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Hana', lastName: 'Mori', email: `hana.mori.${t}@mori.example` }), 'adding the Contact');
    const title = `Knee assessment with Dr Okafor ${t}`;
    const start = new Date(Math.ceil(Date.now() / 86_400_000) * 86_400_000 + (150 + Math.floor(Math.random() * 300)) * 86_400_000 + 10 * 3_600_000).toISOString();
    await asRole(h, 'Kim', { rights: RIGHTS, hiddenFields: ['title'] }, () =>
      subscribed(['appointment.booked', 'appointment.rescheduled'], async ({ open, hidden }) => {
        const b = ok<{ id: string }>(await rest(h, 'Acme Admin').call('calendars.bookings.create', { calendarId: cal.id, contactId: person.id, start, durationMinutes: 60, title }), 'booking with a title');
        ok(await rest(h, 'Acme Admin').call('calendars.bookings.reschedule', { id: b.id, start: new Date(Date.parse(start) + 2 * 3_600_000).toISOString() }), 'moving it');
        const enough = (all: string[]) => count(all, 'appointment.booked', b.id) >= 1 && count(all, 'appointment.rescheduled', b.id) >= 1;
        const openBodies = (await bodies(open, enough)).filter((x) => x.includes(b.id));
        const hiddenBodies = (await bodies(hidden, enough)).filter((x) => x.includes(b.id));
        const kimLog = await logOf(kim(), b.id);
        expect({ open: found(openBodies, [title]).length > 0, events: hiddenBodies.length }, 'guard: the Owner reads the title, and Kim is told both events').toEqual({ open: true, events: 2 });
        expect({ webhook: found(hiddenBodies, [title]), log: found([kimLog], [title]) }, hiddenBodies.join('\n').slice(0, 2000)).toEqual({ webhook: [], log: [] });
      }),
    );
  }, 300_000);
});
