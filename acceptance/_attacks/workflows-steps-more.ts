// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks, AttackContext } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, poll, rest } from '../_support/steps.ts';
import { USER, addTag, chain, draft, enrolled, enrollment, key, live, note, trigger } from '../_support/workflows.ts';
import { marketingReady, mailTo, recipient, sent, unsubscribeToken, E } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { triggerText } from '../workflows/helpers-triggers.ts';
import { WAIT, openCanvas } from '../workflows/canvas-support.ts';

let h: Harness;
let ex: Expect;
const run =
  (fn: () => Promise<void>) =>
  async (ctx: AttackContext): Promise<void> => {
    h = ctx.h;
    ex = ctx.expect;
    await fn();
  };

async function act<T = Record<string, unknown>>(tool: string, input: Record<string, unknown>, what: string, who = USER): Promise<T> {
  const out = await rest(h, who).call(tool, input);
  if (!out.ok) throw new Error(`${what}: ${JSON.stringify(out.error)}`);
  return out.data as T;
}

async function person(firstName: string, lastName: string): Promise<{ id: string; email: string }> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  const made = await act<{ id: string }>('contacts.create', { firstName, lastName, email }, `adding ${firstName} ${lastName}`);
  return { id: made.id, email };
}

async function held(enrollmentId: string, who = USER): Promise<string> {
  await h.engine?.settle();
  const entry = await triggerText(h, ex, enrollmentId, 'the trigger entry');
  const read = JSON.stringify(await enrollment(h, ex, enrollmentId, who));
  const { rows } = await h.pools.admin.query<{ row: string }>('SELECT row_to_json(e)::text AS row FROM workflow_enrollments e WHERE id = $1', [enrollmentId]);
  return `${entry} ${read} ${rows[0]?.row ?? ''}`.toLowerCase();
}

async function filterFields(page: BrowserPage, triggerId: string, waitFor: string): Promise<string[]> {
  await page.getByTestId(`trigger-${triggerId}`).click({ timeout: WAIT });
  const filters = page.getByTestId('trigger-filters');
  await filters.waitFor({ state: 'visible', timeout: WAIT });
  await filters.getByTestId('add-segment').click({ timeout: WAIT });
  const row = filters.getByTestId('condition-row').first();
  const texts = async (): Promise<string[]> => {
    await row.locator('[data-slot="combobox-trigger"]').first().click({ timeout: WAIT });
    const all = await page.getByRole('option').allInnerTexts();
    await page.keyboard.press('Escape');
    return all.map((t) => t.replace(/\s+/g, ' ').trim());
  };
  return poll(async () => {
    const all = await texts();
    return all.some((t) => t.includes(waitFor)) ? all : null;
  }, `the filter's fields to list ${waitFor}`, WAIT).catch(async () => texts());
}

export default {
  ['an email opened or clicked hands the workflow its ids and the link, never the address: {{trigger.to}} reads nothing']: run(async () => {
    const opened = await live(h, ex, `Opened the recall reminder ${key('w')}`, chain([trigger('email.opened')], [note('Opened by [{{trigger.to}}] message {{trigger.messageId}}'), addTag(`opened ${key('m')}`)]));
    const clicked = await live(h, ex, `Clicked the booking link ${key('w')}`, chain([trigger('email.clicked')], [note('Clicked by [{{trigger.to}}] at {{trigger.url}}'), addTag(`clicked ${key('m')}`)]));
    const rosa = await person('Rosa', 'Delgado');
    const mail = await sent(h, ex, rosa.id, rosa.email);
    const provider = fake(h, 'email');
    await provider.report(mail.providerId, 'delivered');
    await h.clock.advance(60_000);
    await provider.report(mail.providerId, 'opened');
    await provider.report(mail.providerId, 'clicked', { url: 'https://baysidedental.example/book-a-cleaning' });
    const o = await enrolled(h, ex, opened.id, rosa.id, 'Rosa enrolled by her open');
    const c = await enrolled(h, ex, clicked.id, rosa.id, 'Rosa enrolled by her click');
    const openText = await held(o.id);
    const clickText = await held(c.id);
    ex.ok(openText.includes(mail.id.toLowerCase()), `guard: the open hands the email's id: ${openText.slice(0, 600)}`);
    ex.ok(clickText.includes('book-a-cleaning'), `guard: the click hands the link: ${clickText.slice(0, 600)}`);
    ex.equal({ open: openText.includes(rosa.email), click: clickText.includes(rosa.email) }, { open: false, click: false }, `the address reaches neither workflow: ${openText.slice(0, 900)} || ${clickText.slice(0, 900)}`);
  }),

  ['an unsubscribe hands the workflow its ids, never the address: {{trigger.address}} reads nothing']: run(async () => {
    await marketingReady(h, ex);
    const wf = await live(h, ex, `Unsubscribed from newsletters ${key('w')}`, chain([trigger('email.unsubscribed')], [note('Unsubscribed: [{{trigger.address}}] [{{trigger.to}}]'), addTag(`unsubscribed ${key('m')}`)]));
    const rosa = await person('Rosa', 'Delgado');
    const mark = fake(h, 'email').sent.length;
    await sent(h, ex, rosa.id, rosa.email, ADMIN, { purpose: 'marketing', subject: 'Your spring whitening offer' });
    const mail = await poll(async () => mailTo(h, mark, rosa.email).at(-1) ?? null, 'the email at the provider');
    ex.done(await recipient(h).call(E.Unsubscribe.name, { token: unsubscribeToken(ex, mail) }), 'Rosa unsubscribes');
    const e = await enrolled(h, ex, wf.id, rosa.id, 'Rosa enrolled by her unsubscribe');
    const text = await held(e.id);
    ex.ok(text.includes(e.id.toLowerCase()), `guard: the Enrollment was read: ${text.slice(0, 300)}`);
    ex.equal(text.includes(rosa.email), false, `the address never reaches the workflow: ${text.slice(0, 900)}`);
  }),

  ["a completed Task's title reaches a workflow that may read it, as the catalogue says"]: run(async () => {
    const title = `Send Marcus his whitening quote ${key('t')}`;
    const marcus = await person('Marcus', 'Whitfield');
    const wf = await live(h, ex, `Task done follow-up ${key('w')}`, chain([trigger('task.completed')], [note('Done: [{{trigger.title}}] {{trigger.taskId}}'), addTag(`task done ${key('m')}`)]));
    const listed = await act<{ triggers: { kind: string; facts?: { name: string }[] }[] }>('workflows.triggers.list', { kinds: ['task.completed'] }, 'the catalogue of task.completed');
    ex.ok((listed.triggers[0]?.facts ?? []).some((f) => f.name === 'title'), `guard: the catalogue says task.completed hands its title: ${JSON.stringify(listed)}`);
    const task = await act<{ id: string }>('tasks.create', { title, recordIds: [marcus.id] }, 'a Task about Marcus');
    await act('tasks.complete', { id: task.id }, 'Sam completes it');
    const e = await enrolled(h, ex, wf.id, marcus.id, 'Marcus enrolled by the completed Task');
    const text = await held(e.id);
    ex.ok(text.includes(task.id.toLowerCase()), `guard: the Task's id is handed: ${text.slice(0, 600)}`);
    ex.ok(text.includes('whitening quote'), `the title is handed as {{trigger.title}}: ${text.slice(0, 900)}`);
  }),

  ["the trigger filter of an Opportunity trigger and of a Company trigger lists that Record's fields, not the Contact's"]: run(async () => {
    const stamp = key('f').slice(-5);
    const theirs = { opportunity: `Treatment plan value ${stamp}`, company: `Practice size ${stamp}`, contact: `Insurance provider ${stamp}` };
    for (const [kind, name] of Object.entries(theirs)) await act('custom-fields.create', { kind, name, type: 'text' }, `the ${kind} field ${name}`, ADMIN);
    const won = trigger('opportunity.status-changed', { status: 'won' });
    const company = trigger('record.created', { kind: 'company' });
    const contact = trigger('tag.added', { tag: `new patient ${stamp}` });
    const deals = await draft(h, ex, `Won treatment plans ${stamp}`, chain([won], [addTag(`won ${stamp}`)]));
    const firms = await draft(h, ex, `New referring practices ${stamp}`, chain([company], [addTag(`practice ${stamp}`)]));
    const people = await draft(h, ex, `New patients ${stamp}`, chain([contact], [addTag(`patient ${stamp}`)]));
    const seen: Record<string, string[]> = {};
    for (const [label, wf, t, mark] of [
      ['opportunity', deals, won, theirs.opportunity],
      ['company', firms, company, theirs.company],
      ['contact', people, contact, theirs.contact],
    ] as const) {
      const page = await openCanvas(h, wf.id);
      try {
        seen[label] = await filterFields(page, t.id, mark);
      } finally {
        await page.context().close().catch(() => undefined);
      }
    }
    const has = (label: string, text: string) => (seen[label] ?? []).some((t) => t.includes(text));
    ex.ok(has('contact', theirs.contact), `guard: a Contact trigger's filter lists the Contact's own field: ${JSON.stringify(seen['contact'])}`);
    ex.equal(
      { opportunity: [has('opportunity', theirs.opportunity), has('opportunity', theirs.contact)], company: [has('company', theirs.company), has('company', theirs.contact)] },
      { opportunity: [true, false], company: [true, false] },
      `each trigger's filter lists its own Record's field and not the Contact's: ${JSON.stringify(seen)}`,
    );
  }),
} satisfies AttackChecks;
